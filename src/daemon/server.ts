import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { cleanupStaleUnixSocket, isWindowsPipe } from '../common/ipc.js';
import {
  ensureRuntimeDir,
  getDaemonEndpoint,
  type PathContext,
} from '../common/paths.js';
import {
  LineDecoder,
  PROTOCOL_VERSION,
  encodeMessage,
  type ClientRequest,
  type DaemonEvent,
  type DaemonResponse,
  type DaemonWireMessage,
} from '../common/protocol.js';
import type { CreateSessionParams, ProxyEndpoints } from '../common/types.js';
import { IpcProxyManager, buildProxyEnv } from './ipcProxy.js';
import { loadNodePty, type PtyModule } from './ptyLoader.js';
import {
  AttachSupersededError,
  ManagedSession,
  type AttachResult,
} from './session.js';
import { MetadataStore } from './store.js';

const DEFAULT_POLL_INTERVAL_MS = 2500;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface DaemonServerOptions {
  pathCtx?: PathContext;
  ptyModule?: PtyModule;
  pollIntervalMs?: number;
  logger?: (msg: string) => void;
  onShutdown?: () => void;
}

interface ClientConnection {
  readonly id: string;
  readonly socket: net.Socket;
  readonly attachedSessionIds: Set<string>;
  closed: boolean;
  send: (msg: DaemonWireMessage) => void;
}

function listenServer(server: net.Server, endpoint: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(endpoint);
  });
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise<void>((resolve) => {
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

export class DaemonServer {
  public readonly endpoint: string;

  private readonly pathCtx?: PathContext;
  private readonly pollIntervalMs: number;
  private readonly logger?: (msg: string) => void;
  private readonly onShutdown?: () => void;
  private readonly startedAt = Date.now();

  private ptyModule?: PtyModule;
  private readonly proxyManager: IpcProxyManager;
  private readonly store: MetadataStore;
  private readonly clients = new Map<string, ClientConnection>();
  private readonly sessions = new Map<string, ManagedSession>();

  private server?: net.Server;
  private pollTimer?: ReturnType<typeof setInterval>;
  private pollingInFlight = false;
  private shutdownPromise?: Promise<void>;

  constructor(options?: DaemonServerOptions) {
    this.pathCtx = options?.pathCtx;
    this.ptyModule = options?.ptyModule;
    this.pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.logger = options?.logger;
    this.onShutdown = options?.onShutdown;
    this.endpoint = getDaemonEndpoint(this.pathCtx);

    this.proxyManager = new IpcProxyManager({
      pathCtx: this.pathCtx,
      logger: this.logger,
    });
    this.store = new MetadataStore({
      pathCtx: this.pathCtx,
      logger: this.logger,
    });
  }

  public async start(): Promise<void> {
    if (this.server) {
      return;
    }

    ensureRuntimeDir(this.pathCtx);

    const unixSocket = !isWindowsPipe(this.endpoint);
    if (unixSocket) {
      const parentDir = path.dirname(this.endpoint);
      fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
      try {
        fs.chmodSync(parentDir, 0o700);
      } catch {
        // Best-effort permission tightening.
      }
      await cleanupStaleUnixSocket(this.endpoint);
    }

    const server = net.createServer((socket) => {
      this.handleConnection(socket);
    });

    server.on('error', (err) => {
      this.logger?.(`DaemonServer error on ${this.endpoint}: ${err.message}`);
    });

    await listenServer(server, this.endpoint);
    this.server = server;

    if (unixSocket) {
      try {
        fs.chmodSync(this.endpoint, 0o600);
      } catch {
        // Best-effort permission tightening.
      }
    }

    this.logger?.(`DaemonServer listening on ${this.endpoint} (pid=${process.pid})`);
  }

  public async shutdown(options?: { killSessions?: boolean }): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.shutdownPromise = this.performShutdown(options?.killSessions !== false);
    return this.shutdownPromise;
  }

  private async performShutdown(killSessions: boolean): Promise<void> {
    this.stopPolling();

    if (killSessions) {
      const sessions = Array.from(this.sessions.values());
      this.sessions.clear();
      for (const session of sessions) {
        session.kill();
        session.dispose();
      }
    } else {
      for (const session of this.sessions.values()) {
        session.dispose();
      }
      this.sessions.clear();
    }

    for (const conn of this.clients.values()) {
      conn.closed = true;
      if (!conn.socket.destroyed) {
        conn.socket.end();
      }
    }
    const socketsToClose = Array.from(this.clients.values()).map((c) => c.socket);
    this.clients.clear();

    await this.proxyManager.closeAll();

    for (const socket of socketsToClose) {
      if (!socket.destroyed) {
        socket.destroy();
      }
    }

    if (this.server) {
      const srv = this.server;
      this.server = undefined;
      await closeServer(srv);
    }

    if (!isWindowsPipe(this.endpoint)) {
      try {
        await fs.promises.unlink(this.endpoint);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.logger?.(
            `DaemonServer: failed to unlink ${this.endpoint}: ${(err as Error).message}`,
          );
        }
      }
    }

    this.onShutdown?.();
  }

  private getPtyModule(): PtyModule {
    if (!this.ptyModule) {
      this.ptyModule = loadNodePty();
    }
    return this.ptyModule;
  }

  private handleConnection(socket: net.Socket): void {
    const conn: ClientConnection = {
      id: crypto.randomUUID(),
      socket,
      attachedSessionIds: new Set<string>(),
      closed: false,
      send: (msg: DaemonWireMessage) => {
        if (conn.closed || socket.destroyed || !socket.writable) {
          return;
        }
        try {
          socket.write(encodeMessage(msg));
        } catch {
          // Ignore broken pipe writes; close/error handler will clean up.
        }
      },
    };

    this.clients.set(conn.id, conn);
    this.updatePollingState();

    const decoder = new LineDecoder<ClientRequest>({
      onMessage: (req) => {
        void this.handleRequest(conn, req).catch((err) => {
          const message = err instanceof Error ? err.message : String(err);
          this.logger?.(`DaemonServer: unhandled request error: ${message}`);
          const id =
            typeof (req as { id?: unknown })?.id === 'string'
              ? (req as { id: string }).id
              : undefined;
          this.sendError(conn, 'INTERNAL_ERROR', message, id);
        });
      },
      onError: (err) => {
        this.sendError(conn, 'INVALID_MESSAGE', err.message);
      },
    });

    socket.on('data', (chunk) => {
      decoder.push(chunk);
    });

    const onDisconnect = (): void => {
      this.cleanupConnection(conn);
    };

    socket.on('close', onDisconnect);
    socket.on('error', (err) => {
      this.logger?.(`Client ${conn.id} socket error: ${err.message}`);
      onDisconnect();
    });
  }

  /**
   * Cleans up a disconnected client socket.
   * CRITICAL INVARIANT: ONLY detaches the client — NEVER kills any session!
   */
  private cleanupConnection(conn: ClientConnection): void {
    if (conn.closed) {
      return;
    }
    conn.closed = true;
    this.clients.delete(conn.id);

    const detachedIds = Array.from(conn.attachedSessionIds);
    conn.attachedSessionIds.clear();

    for (const sessionId of detachedIds) {
      const session = this.sessions.get(sessionId);
      if (session) {
        session.detach(conn.id);
        this.broadcast({
          type: 'sessionUpdated',
          session: session.getInfo(),
        });
      }
    }

    this.updatePollingState();
  }

  private async handleRequest(
    conn: ClientConnection,
    req: ClientRequest,
  ): Promise<void> {
    if (typeof req !== 'object' || req === null || typeof req.type !== 'string') {
      this.sendError(conn, 'INVALID_REQUEST', 'Request must be a JSON object with a type field');
      return;
    }

    if (this.shutdownPromise && req.type !== 'ping') {
      const id =
        typeof (req as { id?: unknown }).id === 'string'
          ? (req as { id: string }).id
          : undefined;
      this.sendError(conn, 'DAEMON_SHUTTING_DOWN', 'Daemon is shutting down', id);
      return;
    }

    switch (req.type) {
      case 'ping': {
        this.sendResponse(conn, {
          type: 'pong',
          id: req.id,
          version: PROTOCOL_VERSION,
          pid: process.pid,
          platform: process.platform,
          uptimeMs: Date.now() - this.startedAt,
        });
        return;
      }

      case 'list': {
        const candidates = Array.from(this.sessions.values()).filter(
          (session) =>
            req.workspaceId === undefined ||
            session.workspaceId === req.workspaceId,
        );
        await Promise.allSettled(
          candidates.map((session) => session.refreshProcessInfo()),
        );
        this.sendResponse(conn, {
          type: 'sessions',
          id: req.id,
          sessions: candidates.map((session) => session.getInfo()),
        });
        return;
      }

      case 'create': {
        const rawParams: unknown = (req as { params?: unknown }).params;
        if (!isPlainObject(rawParams)) {
          this.sendError(
            conn,
            'INVALID_REQUEST',
            'create requires an object params field',
            req.id,
          );
          return;
        }
        if (
          typeof rawParams.workspaceId !== 'string' ||
          typeof rawParams.workspaceName !== 'string' ||
          typeof rawParams.cwd !== 'string' ||
          typeof rawParams.cols !== 'number' ||
          !Number.isFinite(rawParams.cols) ||
          typeof rawParams.rows !== 'number' ||
          !Number.isFinite(rawParams.rows)
        ) {
          this.sendError(
            conn,
            'INVALID_REQUEST',
            'create params require string workspaceId/workspaceName/cwd and finite cols/rows',
            req.id,
          );
          return;
        }
        const params = rawParams as unknown as CreateSessionParams;
        if (params.proxyTargets) {
          try {
            await this.proxyManager.updateTargets(
              params.workspaceId,
              params.proxyTargets,
            );
          } catch (err) {
            // Optional IPC proxy binding must never block terminal creation.
            const message = err instanceof Error ? err.message : String(err);
            this.logger?.(
              `DaemonServer: proxy update failed for workspace ${params.workspaceId}: ${message}`,
            );
          }
        }
        if (this.shutdownPromise) {
          this.sendError(
            conn,
            'DAEMON_SHUTTING_DOWN',
            'Daemon is shutting down',
            req.id,
          );
          return;
        }
        let endpoints: ProxyEndpoints = {};
        try {
          endpoints = this.proxyManager.getEndpoints(params.workspaceId);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.logger?.(
            `DaemonServer: getProxyEndpoints failed for workspace ${params.workspaceId}: ${message}`,
          );
          endpoints = {};
        }
        const proxyEnv = buildProxyEnv(endpoints);

        const session = new ManagedSession({
          id: crypto.randomUUID(),
          params,
          ptyModule: this.getPtyModule(),
          proxyEnv,
          logger: this.logger,
          onExit: (endedSession, exitCode, signal) => {
            this.handleSessionExit(endedSession, exitCode, signal);
          },
          onMetadataChange: (updatedSession) => {
            if (this.sessions.has(updatedSession.id)) {
              this.broadcast({
                type: 'sessionUpdated',
                session: updatedSession.getInfo(),
              });
            }
          },
        });

        // Insert synchronously right after construction (no await in between): a concurrent
        // shutdown() iterating this.sessions will always see and kill this session.
        this.sessions.set(session.id, session);
        this.updatePollingState();

        const info = session.getInfo();
        this.sendResponse(conn, {
          type: 'created',
          id: req.id,
          session: info,
        });
        this.broadcast({
          type: 'sessionCreated',
          session: info,
        });
        return;
      }

      case 'attach': {
        const session = this.sessions.get(req.sessionId);
        if (!session || !session.isAlive()) {
          this.sendError(
            conn,
            'SESSION_NOT_FOUND',
            `Session not found: ${req.sessionId}`,
            req.id,
          );
          return;
        }

        let attachResult: AttachResult;
        try {
          attachResult = await session.attach(
            conn.id,
            (data) => {
              conn.send({
                type: 'output',
                sessionId: session.id,
                data,
              });
            },
            {
              cols: req.cols,
              rows: req.rows,
              replay: req.replay,
            },
          );
        } catch (err) {
          if (err instanceof AttachSupersededError) {
            this.sendError(
              conn,
              'ATTACH_SUPERSEDED',
              'superseded by a newer attach',
              req.id,
            );
            return;
          }
          throw err;
        }

        if (conn.closed || conn.socket.destroyed) {
          session.detach(conn.id);
          return;
        }

        conn.attachedSessionIds.add(session.id);

        this.sendResponse(conn, {
          type: 'attached',
          id: req.id,
          session: attachResult.session,
          snapshot: attachResult.snapshot,
          osc633: attachResult.osc633,
        });

        this.broadcast({
          type: 'sessionUpdated',
          session: attachResult.session,
        });
        return;
      }

      case 'detach': {
        conn.attachedSessionIds.delete(req.sessionId);
        const session = this.sessions.get(req.sessionId);
        if (session) {
          session.detach(conn.id);
          this.broadcast({
            type: 'sessionUpdated',
            session: session.getInfo(),
          });
        }
        this.sendResponse(conn, {
          type: 'ok',
          id: req.id,
        });
        return;
      }

      case 'input': {
        if (typeof (req as { data?: unknown }).data !== 'string') {
          this.sendError(
            conn,
            'INVALID_REQUEST',
            'input requires a string data field',
            req.id,
          );
          return;
        }
        const session = this.sessions.get(req.sessionId);
        if (!session || !session.isAlive()) {
          if (req.id) {
            this.sendError(
              conn,
              'SESSION_NOT_FOUND',
              `Session not found: ${req.sessionId}`,
              req.id,
            );
          }
          return;
        }
        session.writeInput(req.data);
        if (req.id) {
          this.sendResponse(conn, { type: 'ok', id: req.id });
        }
        return;
      }

      case 'resize': {
        const cols: unknown = (req as { cols?: unknown }).cols;
        const rows: unknown = (req as { rows?: unknown }).rows;
        if (
          typeof cols !== 'number' ||
          !Number.isFinite(cols) ||
          typeof rows !== 'number' ||
          !Number.isFinite(rows)
        ) {
          this.sendError(
            conn,
            'INVALID_REQUEST',
            'resize requires finite numeric cols and rows',
            req.id,
          );
          return;
        }
        const session = this.sessions.get(req.sessionId);
        if (!session || !session.isAlive()) {
          if (req.id) {
            this.sendError(
              conn,
              'SESSION_NOT_FOUND',
              `Session not found: ${req.sessionId}`,
              req.id,
            );
          }
          return;
        }
        session.resize(req.cols, req.rows);
        if (req.id) {
          this.sendResponse(conn, { type: 'ok', id: req.id });
        }
        return;
      }

      case 'rename': {
        const name: unknown = (req as { name?: unknown }).name;
        if (typeof name !== 'string' || name.trim().length === 0) {
          this.sendError(
            conn,
            'INVALID_REQUEST',
            'rename requires a non-empty string name field',
            req.id,
          );
          return;
        }
        const session = this.sessions.get(req.sessionId);
        if (!session) {
          this.sendError(
            conn,
            'SESSION_NOT_FOUND',
            `Session not found: ${req.sessionId}`,
            req.id,
          );
          return;
        }
        session.rename(name);
        this.broadcast({
          type: 'sessionUpdated',
          session: session.getInfo(),
        });
        this.sendResponse(conn, { type: 'ok', id: req.id });
        return;
      }

      case 'kill': {
        const session = this.sessions.get(req.sessionId);
        if (!session) {
          this.sendError(
            conn,
            'SESSION_NOT_FOUND',
            `Session not found: ${req.sessionId}`,
            req.id,
          );
          return;
        }
        session.kill(req.signal);
        this.sendResponse(conn, { type: 'ok', id: req.id });
        return;
      }

      case 'updateProxies': {
        const endpoints = await this.proxyManager.updateTargets(
          req.workspaceId,
          req.targets,
        );
        this.sendResponse(conn, {
          type: 'proxyEndpoints',
          id: req.id,
          workspaceId: req.workspaceId,
          endpoints,
        });
        return;
      }

      case 'getProxyEndpoints': {
        const endpoints = this.proxyManager.getEndpoints(req.workspaceId);
        this.sendResponse(conn, {
          type: 'proxyEndpoints',
          id: req.id,
          workspaceId: req.workspaceId,
          endpoints,
        });
        return;
      }

      case 'getClientState': {
        const state = this.store.getClientState(req.clientId, req.workspaceId);
        this.sendResponse(conn, {
          type: 'clientState',
          id: req.id,
          state,
        });
        return;
      }

      case 'setClientState': {
        this.store.setClientState(req.state);
        this.sendResponse(conn, {
          type: 'ok',
          id: req.id,
        });
        return;
      }

      case 'shutdown': {
        // `killSessions: false` is rejected: there is no supported "stopped daemon with
        // running sessions" state. Shutdown always ends all sessions.
        if (req.killSessions === false) {
          this.sendError(
            conn,
            'INVALID_REQUEST',
            'shutdown requires killSessions to be true',
            req.id,
          );
          return;
        }
        this.broadcast({
          type: 'daemonShuttingDown',
          reason: 'client_requested',
        });
        const killSessions = true;
        let triggered = false;
        const triggerShutdown = (): void => {
          if (triggered) {
            return;
          }
          triggered = true;
          void this.shutdown({ killSessions });
        };

        const okPayload = encodeMessage({
          type: 'ok',
          id: req.id,
        } satisfies DaemonResponse);

        if (!conn.closed && !conn.socket.destroyed && conn.socket.writable) {
          const fallbackTimer = setTimeout(triggerShutdown, 100);
          fallbackTimer.unref?.();
          try {
            conn.socket.write(okPayload, () => {
              clearTimeout(fallbackTimer);
              setImmediate(triggerShutdown);
            });
          } catch {
            clearTimeout(fallbackTimer);
            setImmediate(triggerShutdown);
          }
        } else {
          setImmediate(triggerShutdown);
        }
        return;
      }

      default: {
        const unknownReq = req as { type: string; id?: string };
        this.sendError(
          conn,
          'UNKNOWN_REQUEST',
          `Unknown request type: ${unknownReq.type}`,
          unknownReq.id,
        );
      }
    }
  }

  private handleSessionExit(
    session: ManagedSession,
    exitCode: number,
    signal?: number,
  ): void {
    const removed = this.sessions.delete(session.id);
    if (!removed) {
      return;
    }

    for (const conn of this.clients.values()) {
      conn.attachedSessionIds.delete(session.id);
    }

    session.dispose();
    this.updatePollingState();

    this.broadcast({
      type: 'sessionEnded',
      sessionId: session.id,
      exitCode,
      ...(signal !== undefined ? { signal } : {}),
    });
    this.broadcast({
      type: 'sessionRemoved',
      sessionId: session.id,
    });
  }

  private sendResponse(conn: ClientConnection, resp: DaemonResponse): void {
    conn.send(resp);
  }

  private sendError(
    conn: ClientConnection,
    code: string,
    message: string,
    id?: string,
  ): void {
    conn.send({
      type: 'error',
      ...(id !== undefined ? { id } : {}),
      code,
      message,
    });
  }

  private broadcast(event: DaemonEvent): void {
    for (const conn of this.clients.values()) {
      conn.send(event);
    }
  }

  private updatePollingState(): void {
    const shouldPoll =
      this.pollIntervalMs > 0 &&
      this.clients.size > 0 &&
      this.sessions.size > 0 &&
      !this.shutdownPromise;

    if (shouldPoll && !this.pollTimer) {
      this.pollTimer = setInterval(() => {
        void this.pollSessions();
      }, this.pollIntervalMs);
      this.pollTimer.unref?.();
    } else if (!shouldPoll && this.pollTimer) {
      this.stopPolling();
    }
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  private async pollSessions(): Promise<void> {
    if (this.pollingInFlight || this.clients.size === 0 || this.sessions.size === 0) {
      return;
    }
    this.pollingInFlight = true;
    try {
      const snapshot = Array.from(this.sessions.values());
      for (const session of snapshot) {
        if (!this.sessions.has(session.id)) {
          continue;
        }
        try {
          const changed = await session.refreshProcessInfo();
          if (changed && this.sessions.has(session.id)) {
            this.broadcast({
              type: 'sessionUpdated',
              session: session.getInfo(),
            });
          }
        } catch {
          // Ignore transient inspection errors.
        }
      }
    } finally {
      this.pollingInFlight = false;
    }
  }
}
