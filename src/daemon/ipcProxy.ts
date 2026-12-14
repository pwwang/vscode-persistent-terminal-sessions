import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { cleanupStaleUnixSocket, isWindowsPipe } from '../common/ipc.js';
import { getProxyEndpoint, type PathContext } from '../common/paths.js';
import type { ProxyEndpoints, ProxyKind, ProxyTargets } from '../common/types.js';

export const PROXY_KINDS: readonly ProxyKind[] = ['cli', 'git', 'ssh'];

export const PROXY_ENV_VARS: Readonly<Record<ProxyKind, string>> = {
  cli: 'VSCODE_IPC_HOOK_CLI',
  git: 'VSCODE_GIT_IPC_HANDLE',
  ssh: 'SSH_AUTH_SOCK',
};

export function buildProxyEnv(endpoints: ProxyEndpoints): Record<string, string> {
  const env: Record<string, string> = {};
  for (const kind of PROXY_KINDS) {
    const endpoint = endpoints[kind];
    if (endpoint && endpoint.length > 0) {
      env[PROXY_ENV_VARS[kind]] = endpoint;
    }
  }
  return env;
}

export interface IpcProxyManagerOptions {
  pathCtx?: PathContext;
  logger?: (msg: string) => void;
}

interface ProxySlot {
  kind: ProxyKind;
  endpoint: string;
  targetPath: string | null;
  server: net.Server;
  activeSockets: Set<net.Socket>;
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

export class IpcProxyManager {
  private readonly pathCtx?: PathContext;
  private readonly logger?: (msg: string) => void;
  private readonly slots = new Map<string, Map<ProxyKind, ProxySlot>>();
  private updateQueue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(options?: IpcProxyManagerOptions) {
    this.pathCtx = options?.pathCtx;
    this.logger = options?.logger;
  }

  public updateTargets(
    workspaceId: string,
    targets: ProxyTargets,
  ): Promise<ProxyEndpoints> {
    const run = async (): Promise<ProxyEndpoints> => {
      if (this.closed) {
        return {};
      }
      for (const kind of PROXY_KINDS) {
        if (!(kind in targets)) {
          continue;
        }
        const nextTarget = targets[kind];
        if (nextTarget === undefined) {
          continue;
        }
        await this.applyTarget(workspaceId, kind, nextTarget);
      }
      return this.getEndpoints(workspaceId);
    };

    const result = this.updateQueue.then(run, run);
    this.updateQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  public getEndpoints(workspaceId: string): ProxyEndpoints {
    const wsSlots = this.slots.get(workspaceId);
    if (!wsSlots) {
      return {};
    }
    const endpoints: ProxyEndpoints = {};
    for (const kind of PROXY_KINDS) {
      const slot = wsSlots.get(kind);
      if (slot && slot.targetPath !== null) {
        endpoints[kind] = slot.endpoint;
      }
    }
    return endpoints;
  }

  public async closeAll(): Promise<void> {
    this.closed = true;
    await this.updateQueue;

    const closePromises: Promise<void>[] = [];
    for (const wsSlots of this.slots.values()) {
      for (const slot of wsSlots.values()) {
        closePromises.push(this.closeSlot(slot));
      }
    }
    this.slots.clear();
    await Promise.all(closePromises);
  }

  private async applyTarget(
    workspaceId: string,
    kind: ProxyKind,
    target: string | null,
  ): Promise<void> {
    let wsSlots = this.slots.get(workspaceId);
    const existing = wsSlots?.get(kind);

    if (target === null || target.trim().length === 0) {
      if (existing) {
        existing.targetPath = null;
      }
      return;
    }

    const cleanedTarget = target.trim();
    if (existing) {
      existing.targetPath = cleanedTarget;
      return;
    }

    const endpoint = getProxyEndpoint(workspaceId, kind, this.pathCtx);
    const slot = await this.createSlot(kind, endpoint, cleanedTarget);

    if (!wsSlots) {
      wsSlots = new Map<ProxyKind, ProxySlot>();
      this.slots.set(workspaceId, wsSlots);
    }
    wsSlots.set(kind, slot);
  }

  private async createSlot(
    kind: ProxyKind,
    endpoint: string,
    targetPath: string,
  ): Promise<ProxySlot> {
    const unixSocket = !isWindowsPipe(endpoint);
    if (unixSocket) {
      const parentDir = path.dirname(endpoint);
      fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
      try {
        fs.chmodSync(parentDir, 0o700);
      } catch {
        // Best-effort permission tightening.
      }
      await cleanupStaleUnixSocket(endpoint);
    }

    const activeSockets = new Set<net.Socket>();
    const slot: ProxySlot = {
      kind,
      endpoint,
      targetPath,
      server: net.createServer(),
      activeSockets,
    };

    slot.server.on('connection', (inSock) => {
      this.handleIncomingConnection(slot, inSock);
    });

    slot.server.on('error', (err) => {
      this.logger?.(
        `IpcProxyManager[${kind}] server error on ${endpoint}: ${err.message}`,
      );
    });

    await listenServer(slot.server, endpoint);

    if (unixSocket) {
      try {
        fs.chmodSync(endpoint, 0o600);
      } catch {
        // Best-effort permission tightening.
      }
    }

    return slot;
  }

  private handleIncomingConnection(slot: ProxySlot, inSock: net.Socket): void {
    const target = slot.targetPath;
    if (!target) {
      inSock.on('error', () => {});
      inSock.destroy();
      return;
    }

    slot.activeSockets.add(inSock);
    const outSock = net.createConnection({ path: target });
    slot.activeSockets.add(outSock);

    let cleaned = false;
    const teardownOnError = (): void => {
      if (cleaned) {
        return;
      }
      cleaned = true;
      slot.activeSockets.delete(inSock);
      slot.activeSockets.delete(outSock);
      if (!inSock.destroyed) {
        inSock.destroy();
      }
      if (!outSock.destroyed) {
        outSock.destroy();
      }
    };

    inSock.on('error', teardownOnError);
    outSock.on('error', teardownOnError);

    inSock.on('close', () => {
      slot.activeSockets.delete(inSock);
      if (!outSock.destroyed) {
        outSock.end();
      }
    });

    outSock.on('close', () => {
      slot.activeSockets.delete(outSock);
      if (!inSock.destroyed) {
        inSock.end();
      }
    });

    inSock.pipe(outSock);
    outSock.pipe(inSock);
  }

  private async closeSlot(slot: ProxySlot): Promise<void> {
    slot.targetPath = null;
    for (const sock of slot.activeSockets) {
      if (!sock.destroyed) {
        sock.destroy();
      }
    }
    slot.activeSockets.clear();
    await closeServer(slot.server);
    if (!isWindowsPipe(slot.endpoint)) {
      try {
        await fs.promises.unlink(slot.endpoint);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.logger?.(
            `IpcProxyManager: failed to unlink ${slot.endpoint}: ${(err as Error).message}`,
          );
        }
      }
    }
  }
}
