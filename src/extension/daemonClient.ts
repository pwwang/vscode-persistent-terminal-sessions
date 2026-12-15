import net from 'node:net';
import type { Disposable } from 'vscode';
import { connectEndpoint } from '../common/ipc.js';
import type { PathContext } from '../common/paths.js';
import {
  LineDecoder,
  encodeMessage,
  isDaemonEvent,
  type AttachedResponse,
  type ClientRequest,
  type ClientStateResponse,
  type CreatedResponse,
  type DaemonEvent,
  type DaemonResponse,
  type DaemonWireMessage,
  type OkResponse,
  type PongResponse,
  type ProxyEndpointsResponse,
  type SessionsResponse,
} from '../common/protocol.js';
import type {
  ClientLayoutState,
  CreateSessionParams,
  PlatformSpawnStrategy,
  ProxyEndpoints,
  ProxyTargets,
  SessionInfo,
} from '../common/types.js';
import { ensureDaemonRunning, type LaunchDaemonOptions } from '../daemon/launcher.js';
import { VSCODE_APP_ROOT_ENV_KEY } from '../daemon/ptyLoader.js';

/**
 * Env var passed to the daemon so its ptyLoader can find VS Code's bundled `node-pty`
 * when running on Linux remotes (where the universal VSIX only ships Windows/macOS prebuilds).
 */
export const PERSISTENT_TERMINALS_VSCODE_APP_ROOT = VSCODE_APP_ROOT_ENV_KEY;

/** Typed error raised when the daemon replies with `{ type: 'error', code, message }`. */
export class DaemonRequestError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(`Daemon error [${code}]: ${message}`);
    this.name = 'DaemonRequestError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Extracts the daemon error code from a typed error or the legacy message format. */
export function getDaemonErrorCode(err: unknown): string | undefined {
  if (err instanceof DaemonRequestError) {
    return err.code;
  }
  if (err instanceof Error) {
    const match = /Daemon error \[([^\]]+)\]:/.exec(err.message);
    if (match !== null) {
      return match[1];
    }
  }
  return undefined;
}

const CONNECT_TIMEOUT_MS = 5000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const DEFAULT_RECONNECT_BASE_DELAY_MS = 250;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 5000;

export interface DaemonClientOptions {
  /** Absolute path to the bundled `dist/daemon.js`. */
  daemonScriptPath: string;
  /** `vscode.env.appRoot`, forwarded as PERSISTENT_TERMINALS_VSCODE_APP_ROOT for node-pty lookup. */
  vscodeAppRoot?: string;
  linuxSpawnStrategy?: PlatformSpawnStrategy;
  onNeedLinger?: () => Promise<boolean>;
  logger?: (msg: string) => void;
  pathCtx?: PathContext;
  requestTimeoutMs?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  /** Test seam; defaults to `ensureDaemonRunning`. */
  ensureDaemon?: (options: LaunchDaemonOptions) => Promise<string>;
}

interface PendingRequest {
  resolve: (msg: DaemonResponse) => void;
  reject: (err: Error) => void;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * NDJSON RPC client for the background daemon. Pure Node (no `vscode` runtime import):
 * the extension host injects logging, config and the lingers prompt.
 *
 * Lifecycle:
 *  - the daemon is spawned lazily on the first request (`ensureDaemonRunning`);
 *  - each request is correlated by `id` with a timeout and rejected if the socket dies;
 *  - unexpected socket close triggers a backoff reconnect loop while not disposed;
 *  - `shutdown()` / a `daemonShuttingDown` event suppresses the reconnect loop so an
 *    explicit "Stop Background Daemon" stays stopped until the next explicit request.
 */
export class DaemonClient {
  private readonly options: DaemonClientOptions;
  private socket?: net.Socket;
  private connecting?: Promise<net.Socket>;

  private readonly pending = new Map<string, PendingRequest>();
  private readonly listeners = new Set<(event: DaemonEvent) => void>();
  private readonly reconnectListeners = new Set<() => void>();

  private seq = 0;
  private disposed = false;
  private reconnectEnabled = true;
  private suppressReconnect = false;
  private reconnectAttempts = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;

  constructor(options: DaemonClientOptions) {
    this.options = options;
  }

  public get isConnected(): boolean {
    const socket = this.socket;
    return socket !== undefined && !socket.destroyed && socket.writable;
  }

  /** Registers a daemon push-event listener; dispose the returned handle to unsubscribe. */
  public onEvent(listener: (event: DaemonEvent) => void): Disposable {
    this.listeners.add(listener);
    return {
      dispose: (): void => {
        this.listeners.delete(listener);
      },
    };
  }

  /**
   * Registers a listener fired whenever the auto-reconnect loop successfully establishes
   * a new socket connection after an unexpected drop. Dispose the returned handle to
   * unsubscribe.
   */
  public onReconnect(listener: () => void): Disposable {
    this.reconnectListeners.add(listener);
    return {
      dispose: (): void => {
        this.reconnectListeners.delete(listener);
      },
    };
  }

  // ---- Typed convenience methods ----

  public ping(): Promise<PongResponse> {
    return this.sendRequest<PongResponse>((id) => ({ type: 'ping', id }));
  }

  public async list(workspaceId?: string): Promise<SessionInfo[]> {
    const response = await this.sendRequest<SessionsResponse>((id) =>
      workspaceId === undefined
        ? { type: 'list', id }
        : { type: 'list', id, workspaceId },
    );
    return response.sessions;
  }

  public async create(params: CreateSessionParams): Promise<SessionInfo> {
    const response = await this.sendRequest<CreatedResponse>((id) => ({
      type: 'create',
      id,
      params,
    }));
    return response.session;
  }

  public attach(
    sessionId: string,
    clientId: string,
    cols?: number,
    rows?: number,
    replay?: boolean,
  ): Promise<AttachedResponse> {
    return this.sendRequest<AttachedResponse>((id) => ({
      type: 'attach',
      id,
      sessionId,
      clientId,
      ...(cols === undefined ? {} : { cols }),
      ...(rows === undefined ? {} : { rows }),
      ...(replay === undefined ? {} : { replay }),
    }));
  }

  public async detach(sessionId: string, clientId?: string): Promise<void> {
    await this.sendRequest<OkResponse>((id) => ({
      type: 'detach',
      id,
      sessionId,
      ...(clientId === undefined ? {} : { clientId }),
    }));
  }

  /** Fire-and-forget (no correlation id) to keep keystroke latency at zero round trips. */
  public input(sessionId: string, data: string): void {
    this.sendFireAndForget({ type: 'input', sessionId, data });
  }

  /** Fire-and-forget resize, mirroring the terminal's pixel-driven dimensions. */
  public resize(sessionId: string, cols: number, rows: number): void {
    this.sendFireAndForget({ type: 'resize', sessionId, cols, rows });
  }

  public async rename(sessionId: string, name: string): Promise<void> {
    await this.sendRequest<OkResponse>((id) => ({ type: 'rename', id, sessionId, name }));
  }

  public async kill(sessionId: string): Promise<void> {
    await this.sendRequest<OkResponse>((id) => ({ type: 'kill', id, sessionId }));
  }

  public async updateProxies(workspaceId: string, targets: ProxyTargets): Promise<ProxyEndpoints> {
    const response = await this.sendRequest<ProxyEndpointsResponse>((id) => ({
      type: 'updateProxies',
      id,
      workspaceId,
      targets,
    }));
    return response.endpoints;
  }

  public async getProxyEndpoints(workspaceId: string): Promise<ProxyEndpoints> {
    const response = await this.sendRequest<ProxyEndpointsResponse>((id) => ({
      type: 'getProxyEndpoints',
      id,
      workspaceId,
    }));
    return response.endpoints;
  }

  public async getClientState(
    clientId: string,
    workspaceId: string,
  ): Promise<ClientLayoutState | null> {
    const response = await this.sendRequest<ClientStateResponse>((id) => ({
      type: 'getClientState',
      id,
      clientId,
      workspaceId,
    }));
    return response.state;
  }

  public async setClientState(state: ClientLayoutState): Promise<void> {
    await this.sendRequest<OkResponse>((id) => ({ type: 'setClientState', id, state }));
  }

  /**
   * Stops the daemon. `killSessions` must be true: the daemon rejects `false` with
   * `INVALID_REQUEST` because there is no valid detached-but-daemonless state.
   */
  public async shutdown(killSessions = true): Promise<void> {
    // The daemon sends `daemonShuttingDown` and then closes the socket; never reconnect.
    this.suppressReconnect = true;
    this.clearReconnectTimer();
    await this.sendRequest<OkResponse>((id) => ({ type: 'shutdown', id, killSessions }));
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.reconnectEnabled = false;
    this.clearReconnectTimer();
    const socket = this.socket;
    this.socket = undefined;
    if (socket && !socket.destroyed) {
      socket.destroy();
    }
    this.rejectAllPending(new Error('DaemonClient disposed'));
    this.listeners.clear();
    this.reconnectListeners.clear();
  }

  // ---- Internals ----

  private log(msg: string): void {
    this.options.logger?.(msg);
  }

  private sendRequest<T extends DaemonResponse>(
    makeRequest: (id: string) => ClientRequest,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.disposed) {
        reject(new Error('DaemonClient has been disposed'));
        return;
      }
      const id = `pterm-${++this.seq}`;
      const request = makeRequest(id);
      const timeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

      let timer: ReturnType<typeof setTimeout> | undefined;
      const entry: PendingRequest = {
        resolve: (msg: DaemonResponse): void => {
          if (!this.settle(id, timer)) {
            return;
          }
          if (msg.type === 'error') {
            reject(new DaemonRequestError(msg.code, msg.message));
          } else {
            resolve(msg as T);
          }
        },
        reject: (err: Error): void => {
          if (!this.settle(id, timer)) {
            return;
          }
          reject(err);
        },
      };

      this.pending.set(id, entry);
      timer = setTimeout(() => {
        entry.reject(
          new Error(`Daemon request "${request.type}" timed out after ${timeoutMs}ms`),
        );
      }, timeoutMs);
      timer.unref?.();

      this.ensureConnected().then(
        (socket) => {
          if (!this.pending.has(id)) {
            // Timed out while connecting.
            return;
          }
          try {
            socket.write(encodeMessage(request));
          } catch (err) {
            entry.reject(err instanceof Error ? err : new Error(String(err)));
          }
        },
        (err: unknown) => {
          entry.reject(err instanceof Error ? err : new Error(String(err)));
        },
      );
    });
  }

  private settle(id: string, timer: ReturnType<typeof setTimeout> | undefined): boolean {
    const entry = this.pending.get(id);
    if (!entry) {
      return false;
    }
    this.pending.delete(id);
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    return true;
  }

  private sendFireAndForget(request: ClientRequest): void {
    if (this.disposed) {
      return;
    }
    this.ensureConnected().then(
      (socket) => {
        try {
          socket.write(encodeMessage(request));
        } catch (err) {
          this.log(`DaemonClient: failed to send ${request.type}: ${errorMessage(err)}`);
        }
      },
      (err: unknown) => {
        this.log(`DaemonClient: failed to send ${request.type}: ${errorMessage(err)}`);
      },
    );
  }

  private ensureConnected(): Promise<net.Socket> {
    if (this.disposed) {
      return Promise.reject(new Error('DaemonClient has been disposed'));
    }
    const current = this.socket;
    if (current && !current.destroyed && current.writable) {
      return Promise.resolve(current);
    }
    if (this.connecting) {
      return this.connecting;
    }
    const attempt: Promise<net.Socket> = this.connect().finally(() => {
      if (this.connecting === attempt) {
        this.connecting = undefined;
      }
    });
    this.connecting = attempt;
    return attempt;
  }

  private async connect(): Promise<net.Socket> {
    const ensureDaemon = this.options.ensureDaemon ?? ensureDaemonRunning;
    const endpoint = await ensureDaemon({
      daemonScriptPath: this.options.daemonScriptPath,
      ...(this.options.vscodeAppRoot === undefined ? {} : { vscodeAppRoot: this.options.vscodeAppRoot }),
      ...(this.options.linuxSpawnStrategy === undefined
        ? {}
        : { linuxSpawnStrategy: this.options.linuxSpawnStrategy }),
      ...(this.options.onNeedLinger === undefined ? {} : { onNeedLinger: this.options.onNeedLinger }),
      ...(this.options.logger === undefined ? {} : { logger: this.options.logger }),
      ...(this.options.pathCtx === undefined ? {} : { pathCtx: this.options.pathCtx }),
    });

    const socket = await connectEndpoint(endpoint, CONNECT_TIMEOUT_MS);
    if (this.disposed || !this.reconnectEnabled) {
      socket.destroy();
      throw new Error('DaemonClient has been disposed');
    }

    this.attachSocket(socket);
    return socket;
  }

  private attachSocket(socket: net.Socket): void {
    this.socket = socket;
    this.reconnectAttempts = 0;
    this.suppressReconnect = false;

    const decoder = new LineDecoder<DaemonWireMessage>({
      onMessage: (message) => {
        this.handleMessage(message);
      },
      onError: (err) => {
        this.log(`DaemonClient: dropped malformed message: ${err.message}`);
      },
    });

    socket.on('data', (chunk: Buffer) => {
      decoder.push(chunk);
    });
    socket.on('error', (err: Error) => {
      this.log(`DaemonClient: socket error: ${err.message}`);
    });
    socket.on('close', () => {
      this.handleSocketClosed(socket);
    });
  }

  private handleMessage(message: DaemonWireMessage): void {
    if (isDaemonEvent(message)) {
      if (message.type === 'daemonShuttingDown') {
        // Intentional daemon shutdown (stopDaemon command or external shutdown): do not
        // respawn it behind the user's back.
        this.suppressReconnect = true;
      }
      for (const listener of [...this.listeners]) {
        try {
          listener(message);
        } catch (err) {
          this.log(`DaemonClient: event listener failed: ${errorMessage(err)}`);
        }
      }
      return;
    }

    if (message.id !== undefined) {
      const entry = this.pending.get(message.id);
      entry?.resolve(message);
    }
  }

  private handleSocketClosed(socket: net.Socket): void {
    if (this.socket !== socket) {
      return;
    }
    this.socket = undefined;
    this.rejectAllPending(new Error('Daemon connection closed'));

    if (this.disposed || !this.reconnectEnabled || this.suppressReconnect) {
      return;
    }
    this.scheduleReconnect();
  }

  private rejectAllPending(err: Error): void {
    // Iterate a copy: entry.reject() removes itself from the map via settle().
    for (const entry of [...this.pending.values()]) {
      entry.reject(err);
    }
    this.pending.clear();
  }

  private scheduleReconnect(): void {
    if (this.disposed || !this.reconnectEnabled || this.suppressReconnect || this.reconnectTimer) {
      return;
    }
    const base = this.options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS;
    const max = this.options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS;
    const delayMs = Math.min(max, base * 2 ** Math.min(this.reconnectAttempts, 6));
    this.reconnectAttempts += 1;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.disposed || !this.reconnectEnabled || this.suppressReconnect) {
        return;
      }
      this.ensureConnected().then(
        () => {
          this.log('DaemonClient: reconnected to daemon');
          this.emitReconnect();
        },
        (err: unknown) => {
          this.log(`DaemonClient: reconnect attempt failed: ${errorMessage(err)}`);
          this.scheduleReconnect();
        },
      );
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private emitReconnect(): void {
    for (const listener of [...this.reconnectListeners]) {
      try {
        listener();
      } catch (err) {
        this.log(`DaemonClient: reconnect listener failed: ${errorMessage(err)}`);
      }
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }
}
