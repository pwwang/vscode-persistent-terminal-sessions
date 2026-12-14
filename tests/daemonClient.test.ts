import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';
import { probeEndpoint } from '../src/common/ipc.js';
import { getDaemonEndpoint, type PathContext } from '../src/common/paths.js';
import {
  LineDecoder,
  encodeMessage,
  type ClientRequest,
  type DaemonEvent,
  type PongResponse,
} from '../src/common/protocol.js';
import { DaemonServer } from '../src/daemon/server.js';
import type { LaunchDaemonOptions } from '../src/daemon/launcher.js';
import { loadNodePty, type PtyModule } from '../src/daemon/ptyLoader.js';
import { DaemonClient, PERSISTENT_TERMINALS_VSCODE_APP_ROOT } from '../src/extension/daemonClient.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
    }
    await delay(25);
  }
}

function fakeError(ctx: TestContext, reason: string): void {
  ctx.skip(`in-process DaemonServer unavailable: ${reason}`);
}

let tempRoot = '';
let pathCtx: PathContext;
let endpoint = '';
let server: DaemonServer | undefined;
let ptyModule: PtyModule | null = null;
let ptyLoadError = '';

beforeAll(async () => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pterm-client-'));
  const instanceId = `client-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  pathCtx =
    process.platform === 'win32'
      ? { platform: 'win32', env: { LOCALAPPDATA: tempRoot }, instanceId }
      : { platform: process.platform, env: { XDG_RUNTIME_DIR: tempRoot }, instanceId };
  endpoint = getDaemonEndpoint(pathCtx);

  try {
    ptyModule = loadNodePty();
  } catch (err) {
    ptyLoadError = err instanceof Error ? err.message : String(err);
  }

  if (ptyModule) {
    server = new DaemonServer({
      pathCtx,
      ptyModule,
      pollIntervalMs: 0,
      logger: () => undefined,
    });
    await server.start();
  }
});

afterAll(async () => {
  if (server) {
    try {
      await server.shutdown({ killSessions: true });
    } catch {
      // Best effort.
    }
    server = undefined;
  }
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      break;
    } catch {
      await delay(100);
    }
  }
});

interface FakeServer {
  endpoint: string;
  connections: () => number;
  sockets: net.Socket[];
  close: () => Promise<void>;
}

async function startFakeServer(
  name: string,
  onSocket: (socket: net.Socket) => void,
): Promise<FakeServer> {
  const ep =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\pterm-test-${process.pid}-${name}-${crypto.randomBytes(4).toString('hex')}`
      : path.join(tempRoot, `${name}.sock`);
  let connectionCount = 0;
  const sockets: net.Socket[] = [];
  const srv = net.createServer((socket) => {
    connectionCount += 1;
    sockets.push(socket);
    socket.on('error', () => undefined);
    onSocket(socket);
  });
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(ep, () => resolve());
  });
  return {
    endpoint: ep,
    connections: () => connectionCount,
    sockets,
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    },
  };
}

describe('DaemonClient RPC against the real in-process daemon', () => {
  it('ensures the daemon lazily with launch options (vscodeAppRoot for node-pty lookup)', async (ctx) => {
    if (!ptyModule || !server) {
      fakeError(ctx, ptyLoadError || 'node-pty missing');
      return;
    }

    const launchCalls: LaunchDaemonOptions[] = [];
    const client = new DaemonClient({
      daemonScriptPath: '/fake/dist/daemon.js',
      vscodeAppRoot: '/fake/resources/app',
      linuxSpawnStrategy: 'double-fork',
      pathCtx,
      logger: () => undefined,
      ensureDaemon: async (options) => {
        launchCalls.push(options);
        return endpoint;
      },
    });

    try {
      // Lazy: nothing is spawned before the first request.
      expect(launchCalls).toHaveLength(0);

      const pong = await client.ping();
      expect(pong.type).toBe('pong');
      expect(pong.version).toBe(1);
      expect(pong.platform).toBe(process.platform);
      expect(launchCalls).toHaveLength(1);
      expect(launchCalls[0]).toMatchObject({
        daemonScriptPath: '/fake/dist/daemon.js',
        vscodeAppRoot: '/fake/resources/app',
        linuxSpawnStrategy: 'double-fork',
        pathCtx,
      });

      // Subsequent requests reuse the live socket.
      expect(await client.list()).toEqual([]);
      expect(launchCalls).toHaveLength(1);
      expect(PERSISTENT_TERMINALS_VSCODE_APP_ROOT).toBe('PERSISTENT_TERMINALS_VSCODE_APP_ROOT');
    } finally {
      client.dispose();
    }
  });

  it('round-trips create/attach/input/detach/rename/state/proxies/kill with push events', async (ctx) => {
    if (!ptyModule || !server) {
      fakeError(ctx, ptyLoadError || 'node-pty missing');
      return;
    }

    const client = new DaemonClient({
      daemonScriptPath: path.join(tempRoot, 'unused-daemon.js'),
      pathCtx,
      logger: () => undefined,
      requestTimeoutMs: 8000,
    });

    const events: DaemonEvent[] = [];
    let output = '';
    let sessionId = '';
    const subscription = client.onEvent((event) => {
      events.push(event);
      if (event.type === 'output' && event.sessionId === sessionId) {
        output += event.data;
      }
    });

    try {
      expect(await client.list()).toEqual([]);

      const shell =
        process.platform === 'win32' ? process.env.ComSpec ?? 'cmd.exe' : '/bin/sh';
      const created = await client.create({
        name: 'client-test',
        workspaceId: 'ws-client',
        workspaceName: 'client-ws',
        cwd: tempRoot,
        shell,
        cols: 90,
        rows: 25,
        scrollbackLines: 500,
      });
      sessionId = created.id;
      expect(created.alive).toBe(true);
      expect(created.name).toBe('client-test');
      expect(created.pid).toBeGreaterThan(0);
      // The sessionCreated push event may arrive in a separate chunk after the response.
      await waitFor(
        () => events.some((event) => event.type === 'sessionCreated' && event.session.id === sessionId),
        2000,
        'sessionCreated event',
      );

      const attached = await client.attach(sessionId, 'client-1', 90, 25, true);
      expect(attached.session.attachedClients).toBe(1);
      expect(typeof attached.snapshot).toBe('string');
      expect(typeof attached.osc633).toBe('object');

      // Fire-and-forget input reaches the real PTY and output is pushed back as events.
      client.input(sessionId, process.platform === 'win32' ? 'echo PTERM_CLIENT_MARKER\r\n' : 'echo PTERM_CLIENT_MARKER\n');
      await waitFor(() => output.includes('PTERM_CLIENT_MARKER'), 8000, 'shell output event');

      // Fire-and-forget resize is accepted.
      client.resize(sessionId, 100, 30);
      await waitFor(async () => {
        const sessions = await client.list('ws-client');
        return sessions[0]?.cols === 100 && sessions[0]?.rows === 30;
      }, 4000, 'resize to be reflected in list');

      // detach keeps the session alive with zero attached clients.
      await client.detach(sessionId, 'client-1');
      const afterDetach = await client.list('ws-client');
      expect(afterDetach).toHaveLength(1);
      expect(afterDetach[0]?.alive).toBe(true);
      expect(afterDetach[0]?.attachedClients).toBe(0);

      await client.rename(sessionId, 'renamed-session');
      expect((await client.list())[0]?.name).toBe('renamed-session');
      expect(
        events.some((event) => event.type === 'sessionUpdated' && event.session.name === 'renamed-session'),
      ).toBe(true);

      // Client layout state round-trip.
      expect(await client.getClientState('client-1', 'ws-client')).toBeNull();
      const state = {
        clientId: 'client-1',
        workspaceId: 'ws-client',
        attachedSessionIds: [sessionId],
        activeSessionId: sessionId,
        updatedAt: 123456,
      };
      await client.setClientState(state);
      expect(await client.getClientState('client-1', 'ws-client')).toEqual(state);

      // Proxy targets -> endpoints round-trip.
      const dummyTarget = path.join(tempRoot, process.platform === 'win32' ? 'dummy-git.sock' : 'dummy-git.sock');
      const proxied = await client.updateProxies('ws-client', { git: dummyTarget });
      expect(proxied.git).toBeTruthy();
      expect(await client.getProxyEndpoints('ws-client')).toEqual(proxied);

      // Kill ends the session and emits sessionEnded/sessionRemoved.
      await client.kill(sessionId);
      await waitFor(async () => (await client.list()).length === 0, 5000, 'session to end');
      expect(events.some((event) => event.type === 'sessionEnded' && event.sessionId === sessionId)).toBe(true);
      expect(events.some((event) => event.type === 'sessionRemoved' && event.sessionId === sessionId)).toBe(true);
    } finally {
      subscription.dispose();
      client.dispose();
    }
  });
});

describe('DaemonClient failure handling', () => {
  it('rejects a request that times out', async () => {
    const fake = await startFakeServer('timeout', () => {
      // Accept and never respond.
    });
    const client = new DaemonClient({
      daemonScriptPath: 'unused',
      ensureDaemon: async () => fake.endpoint,
      requestTimeoutMs: 150,
      reconnectBaseDelayMs: 60000,
      reconnectMaxDelayMs: 60000,
      logger: () => undefined,
    });
    try {
      await expect(client.ping()).rejects.toThrow(/timed out after 150ms/);
    } finally {
      client.dispose();
      await fake.close();
    }
  });

  it('rejects pending requests when the socket ends unexpectedly', async () => {
    const fake = await startFakeServer('drop', (socket) => {
      socket.once('data', () => {
        socket.destroy();
      });
    });
    const client = new DaemonClient({
      daemonScriptPath: 'unused',
      ensureDaemon: async () => fake.endpoint,
      requestTimeoutMs: 5000,
      reconnectBaseDelayMs: 60000,
      reconnectMaxDelayMs: 60000,
      logger: () => undefined,
    });
    try {
      await expect(client.ping()).rejects.toThrow(/connection closed/i);
    } finally {
      client.dispose();
      await fake.close();
    }
  });

  it('auto-reconnects with backoff after an unexpected close and serves requests again', async () => {
    const sockets: net.Socket[] = [];
    const fake = await startFakeServer('reconnect', (socket) => {
      sockets.push(socket);
      const decoder = new LineDecoder<ClientRequest>({
        onMessage: (request) => {
          if (request.type === 'ping') {
            const pong: PongResponse = {
              type: 'pong',
              id: request.id,
              version: 1,
              pid: process.pid,
              platform: process.platform,
              uptimeMs: 0,
            };
            socket.write(encodeMessage(pong));
          }
        },
      });
      socket.on('data', (chunk: Buffer) => decoder.push(chunk));
    });

    const client = new DaemonClient({
      daemonScriptPath: 'unused',
      ensureDaemon: async () => fake.endpoint,
      reconnectBaseDelayMs: 15,
      reconnectMaxDelayMs: 60,
      requestTimeoutMs: 2000,
      logger: () => undefined,
    });

    const reconnectEvents: number[] = [];
    const reconnectSub = client.onReconnect(() => {
      reconnectEvents.push(Date.now());
    });

    try {
      await client.ping();
      expect(fake.connections()).toBe(1);
      expect(reconnectEvents).toHaveLength(0);

      // Simulate the daemon crashing: the client socket closes unexpectedly.
      sockets[0]?.destroy();

      await waitFor(() => fake.connections() >= 2, 5000, 'reconnect attempt');
      await waitFor(() => client.isConnected, 2000, 'reconnected client');
      const pong = await client.ping();
      expect(pong.type).toBe('pong');
      expect(fake.connections()).toBeGreaterThanOrEqual(2);
      await waitFor(() => reconnectEvents.length >= 1, 2000, 'onReconnect listener');
      expect(reconnectEvents.length).toBeGreaterThanOrEqual(1);
    } finally {
      reconnectSub.dispose();
      client.dispose();
      await fake.close();
    }
  });

  it('does not reconnect after shutdown() (daemonShuttingDown suppresses the loop)', async (ctx) => {
    if (!ptyModule || !server) {
      fakeError(ctx, ptyLoadError || 'node-pty missing');
      return;
    }

    let ensureCalls = 0;
    const client = new DaemonClient({
      daemonScriptPath: 'unused',
      pathCtx,
      ensureDaemon: async () => {
        ensureCalls += 1;
        return endpoint;
      },
      reconnectBaseDelayMs: 15,
      reconnectMaxDelayMs: 40,
      logger: () => undefined,
    });
    const events: DaemonEvent[] = [];
    client.onEvent((event) => events.push(event));

    try {
      await client.ping();
      expect(ensureCalls).toBe(1);

      await client.shutdown(true);
      await delay(400);

      // No reconnect / respawn after an intentional shutdown.
      expect(ensureCalls).toBe(1);
      expect(events.some((event) => event.type === 'daemonShuttingDown')).toBe(true);
      await waitFor(async () => !(await probeEndpoint(endpoint, 200)), 4000, 'daemon socket to close');
    } finally {
      client.dispose();
      server = undefined;
    }
  });
});
