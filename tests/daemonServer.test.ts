import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PathContext } from '../src/common/paths.js';
import { getDaemonEndpoint } from '../src/common/paths.js';
import type {
  ClientRequest,
  DaemonWireMessage,
} from '../src/common/protocol.js';
import type { CreateSessionParams, ProxyEndpoints } from '../src/common/types.js';
import { IpcProxyManager } from '../src/daemon/ipcProxy.js';
import type { IPty, IPtyForkOptions, IWindowsPtyForkOptions, PtyModule } from '../src/daemon/ptyLoader.js';
import { DaemonServer } from '../src/daemon/server.js';
import { DaemonClient, DaemonRequestError } from '../src/extension/daemonClient.js';

interface FakePtyHarness {
  module: PtyModule;
  spawnCalls: number;
}

function createFakePty(): FakePtyHarness {
  const state = { spawnCalls: 0 };
  const pty: IPty = {
    pid: 5555,
    cols: 80,
    rows: 24,
    process: 'fake',
    handleFlowControl: false,
    onData: () => ({ dispose: () => undefined }),
    onExit: () => ({ dispose: () => undefined }),
    resize: vi.fn(),
    clear: vi.fn(),
    write: vi.fn(),
    kill: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
  };
  const module: PtyModule = {
    spawn: (_file: string, _args: string[] | string, _options: IPtyForkOptions | IWindowsPtyForkOptions) => {
      state.spawnCalls += 1;
      return pty;
    },
  };
  return {
    module,
    get spawnCalls() {
      return state.spawnCalls;
    },
  };
}

interface TestEnv {
  tempRoot: string;
  pathCtx: PathContext;
  endpoint: string;
}

function makeTestEnv(): TestEnv {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pterm-server-test-'));
  const instanceId = `srv-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const pathCtx: PathContext =
    process.platform === 'win32'
      ? { platform: 'win32', env: { LOCALAPPDATA: tempRoot }, instanceId }
      : { platform: process.platform, env: { XDG_RUNTIME_DIR: tempRoot }, instanceId };
  const endpoint = getDaemonEndpoint(pathCtx);
  return { tempRoot, pathCtx, endpoint };
}

const tempRoots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function validCreateParams(overrides: Partial<CreateSessionParams> = {}): CreateSessionParams {
  return {
    workspaceId: 'ws-test',
    workspaceName: 'test-ws',
    cwd: os.tmpdir(),
    shell: process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
    cols: 80,
    rows: 24,
    ...overrides,
  };
}

interface ServerInternals {
  handleRequest(conn: unknown, req: ClientRequest): Promise<void>;
  sessions: Map<string, unknown>;
}

interface SessionInternals {
  xterm: {
    write(data: string, callback?: () => void): void;
  };
}

interface FakeConn {
  id: string;
  socket: net.Socket;
  attachedSessionIds: Set<string>;
  closed: boolean;
  send: (msg: DaemonWireMessage) => void;
}

function makeFakeConn(sent: DaemonWireMessage[]): FakeConn {
  return {
    id: 'conn-test',
    socket: {} as net.Socket,
    attachedSessionIds: new Set<string>(),
    closed: false,
    send: (msg: DaemonWireMessage): void => {
      sent.push(msg);
    },
  };
}

describe('DaemonServer request validation and shutdown safety', () => {
  it('rapid attaches on the same connection supersede the first with ATTACH_SUPERSEDED without INTERNAL_ERROR logging', async () => {
    const env = makeTestEnv();
    tempRoots.push(env.tempRoot);
    const logs: string[] = [];
    const fakePty = createFakePty();
    const server = new DaemonServer({
      pathCtx: env.pathCtx,
      ptyModule: fakePty.module,
      pollIntervalMs: 0,
      logger: (msg) => logs.push(msg),
    });
    await server.start();

    const client = new DaemonClient({
      daemonScriptPath: 'unused',
      ensureDaemon: async () => env.endpoint,
      requestTimeoutMs: 5000,
      reconnectBaseDelayMs: 60000,
      reconnectMaxDelayMs: 60000,
      logger: () => undefined,
    });

    let releaseFirstFlush: () => void = () => undefined;
    try {
      const created = await client.create(validCreateParams());

      // Hold the first attach's xterm write-flush callback so it is provably still
      // pending when the second attach request arrives, instead of racing the flush.
      const internals = server as unknown as ServerInternals;
      const session = internals.sessions.get(created.id) as SessionInternals | undefined;
      expect(session).toBeDefined();
      const sessionInternals = session as SessionInternals;
      const originalWrite = sessionInternals.xterm.write.bind(sessionInternals.xterm);
      let heldFlush: (() => void) | undefined;
      let released = false;
      releaseFirstFlush = (): void => {
        released = true;
        const flush = heldFlush;
        heldFlush = undefined;
        flush?.();
      };
      vi.spyOn(sessionInternals.xterm, 'write').mockImplementation(
        (data: string, callback?: () => void): void => {
          if (!released && callback !== undefined && heldFlush === undefined) {
            heldFlush = callback;
            return;
          }
          originalWrite(data, callback);
        },
      );

      const first = client.attach(created.id, 'same-client', 80, 24, true);
      await vi.waitFor(() => expect(heldFlush).toBeDefined());
      const second = client.attach(created.id, 'same-client', 80, 24, true);
      const results = await Promise.allSettled([first, second]);
      const rejected = results.filter((result) => result.status === 'rejected');
      const fulfilled = results.filter((result) => result.status === 'fulfilled');
      expect(rejected).toHaveLength(1);
      expect(fulfilled).toHaveLength(1);

      const reason = (rejected[0] as PromiseRejectedResult).reason as unknown;
      expect(reason).toBeInstanceOf(DaemonRequestError);
      expect((reason as DaemonRequestError).code).toBe('ATTACH_SUPERSEDED');
      expect((reason as DaemonRequestError).message).toBe(
        'Daemon error [ATTACH_SUPERSEDED]: superseded by a newer attach',
      );
      expect(logs.some((line) => line.includes('unhandled request error'))).toBe(false);
    } finally {
      releaseFirstFlush();
      client.dispose();
      await server.shutdown({ killSessions: true });
    }
  });

  it('rejects create with DAEMON_SHUTTING_DOWN when shutdown starts while awaiting proxy update, with no orphan PTY', async () => {
    const env = makeTestEnv();
    tempRoots.push(env.tempRoot);
    const logs: string[] = [];
    const fakePty = createFakePty();
    const server = new DaemonServer({
      pathCtx: env.pathCtx,
      ptyModule: fakePty.module,
      pollIntervalMs: 0,
      logger: (msg) => logs.push(msg),
    });
    const internals = server as unknown as ServerInternals;

    let releaseUpdate!: (value: ProxyEndpoints) => void;
    const updateSpy = vi
      .spyOn(IpcProxyManager.prototype, 'updateTargets')
      .mockImplementation(
        () =>
          new Promise<ProxyEndpoints>((resolve) => {
            releaseUpdate = resolve;
          }),
      );

    const sent: DaemonWireMessage[] = [];
    const conn = makeFakeConn(sent);
    const createPromise = internals.handleRequest(conn, {
      type: 'create',
      id: 'req-create',
      params: validCreateParams({ proxyTargets: { cli: path.join(env.tempRoot, 'cli.sock') } }),
    });
    await vi.waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));

    const shutdownPromise = server.shutdown({ killSessions: true });
    releaseUpdate({});
    await createPromise;

    expect(sent).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'error',
          id: 'req-create',
          code: 'DAEMON_SHUTTING_DOWN',
        }),
      ]),
    );
    expect(fakePty.spawnCalls).toBe(0);
    expect(internals.sessions.size).toBe(0);
    expect(logs.some((line) => line.includes('unhandled request error'))).toBe(false);
    await shutdownPromise;
  });

  it('rejects requests other than ping while shutting down', async () => {
    const env = makeTestEnv();
    tempRoots.push(env.tempRoot);
    const logs: string[] = [];
    const fakePty = createFakePty();
    const server = new DaemonServer({
      pathCtx: env.pathCtx,
      ptyModule: fakePty.module,
      pollIntervalMs: 0,
      logger: (msg) => logs.push(msg),
    });
    await server.shutdown({ killSessions: true });
    const internals = server as unknown as ServerInternals;

    const sent: DaemonWireMessage[] = [];
    const conn = makeFakeConn(sent);
    await internals.handleRequest(conn, { type: 'list', id: 'req-list' });
    await internals.handleRequest(conn, { type: 'ping', id: 'req-ping' });

    expect(sent[0]).toMatchObject({
      type: 'error',
      id: 'req-list',
      code: 'DAEMON_SHUTTING_DOWN',
    });
    expect(sent[1]).toMatchObject({ type: 'pong', id: 'req-ping' });
  });

  it('still creates the terminal when optional proxy binding fails', async () => {
    const env = makeTestEnv();
    tempRoots.push(env.tempRoot);
    const logs: string[] = [];
    const fakePty = createFakePty();
    const server = new DaemonServer({
      pathCtx: env.pathCtx,
      ptyModule: fakePty.module,
      pollIntervalMs: 0,
      logger: (msg) => logs.push(msg),
    });
    vi.spyOn(IpcProxyManager.prototype, 'updateTargets').mockRejectedValue(
      new Error('bind EACCES'),
    );

    const sent: DaemonWireMessage[] = [];
    const conn = makeFakeConn(sent);
    const internals = server as unknown as ServerInternals;
    await internals.handleRequest(conn, {
      type: 'create',
      id: 'req-create',
      params: validCreateParams({ proxyTargets: { cli: path.join(env.tempRoot, 'cli.sock') } }),
    });

    expect(sent[0]).toMatchObject({ type: 'created', id: 'req-create' });
    expect(fakePty.spawnCalls).toBe(1);
    expect(logs.some((line) => line.includes('proxy update failed'))).toBe(true);
    await server.shutdown({ killSessions: true });
  });

  it('validates create/input/rename/resize payloads and rejects shutdown killSessions=false', async () => {
    const env = makeTestEnv();
    tempRoots.push(env.tempRoot);
    const fakePty = createFakePty();
    const server = new DaemonServer({
      pathCtx: env.pathCtx,
      ptyModule: fakePty.module,
      pollIntervalMs: 0,
      logger: () => undefined,
    });
    const internals = server as unknown as ServerInternals;
    const sent: DaemonWireMessage[] = [];
    const conn = makeFakeConn(sent);

    await internals.handleRequest(conn, {
      type: 'create',
      id: 'bad-create',
      params: null,
    } as unknown as ClientRequest);
    await internals.handleRequest(conn, {
      type: 'input',
      id: 'bad-input',
      sessionId: 'nope',
      data: 42,
    } as unknown as ClientRequest);
    await internals.handleRequest(conn, {
      type: 'rename',
      id: 'bad-rename',
      sessionId: 'nope',
      name: '',
    } as unknown as ClientRequest);
    await internals.handleRequest(conn, {
      type: 'resize',
      id: 'bad-resize',
      sessionId: 'nope',
      cols: '80',
      rows: 24,
    } as unknown as ClientRequest);
    await internals.handleRequest(conn, {
      type: 'shutdown',
      id: 'bad-shutdown',
      killSessions: false,
    });

    for (const id of ['bad-create', 'bad-input', 'bad-rename', 'bad-resize', 'bad-shutdown']) {
      expect(sent).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'error', id, code: 'INVALID_REQUEST' }),
        ]),
      );
    }
    expect(fakePty.spawnCalls).toBe(0);
    expect((server as unknown as { shutdownPromise?: Promise<void> }).shutdownPromise).toBeUndefined();
    await server.shutdown({ killSessions: true });
  });
});
