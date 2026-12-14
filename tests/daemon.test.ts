import crypto from 'node:crypto';
import cp from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectEndpoint, probeEndpoint } from '../src/common/ipc.js';
import {
  getDaemonEndpoint,
  getDaemonLogPath,
  getMetadataStorePath,
  type PathContext,
} from '../src/common/paths.js';
import {
  LineDecoder,
  PROTOCOL_VERSION,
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
} from '../src/common/protocol.js';
import {
  ensureDaemonRunning,
  resolveNodeExecutable,
} from '../src/daemon/launcher.js';
import { loadNodePty } from '../src/daemon/ptyLoader.js';
import { MetadataStore } from '../src/daemon/store.js';

const REPO_ROOT = path.resolve(process.cwd());
const DAEMON_SCRIPT_PATH = path.join(REPO_ROOT, 'dist', 'daemon.js');

// Strip ANSI CSI / OSC / single-char ESC sequences so assertions are resilient to ConPTY formatting.
function stripAnsi(input: string): string {
  return input
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '');
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

class TestRpcClient {
  public readonly socket: net.Socket;
  public readonly events: DaemonEvent[] = [];

  private readonly pending = new Map<
    string,
    { resolve: (resp: DaemonResponse) => void; reject: (err: Error) => void }
  >();
  private readonly eventWaiters: Array<{
    predicate: (ev: DaemonEvent) => boolean;
    resolve: (ev: DaemonEvent) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private outputBySession = new Map<string, string>();
  private outputWaiters: Array<{
    sessionId: string;
    substring: string;
    resolve: (fullOutput: string) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private seq = 0;

  constructor(socket: net.Socket) {
    this.socket = socket;
    const decoder = new LineDecoder<DaemonWireMessage>({
      onMessage: (msg) => this.handleMessage(msg),
    });
    socket.on('data', (chunk) => decoder.push(chunk));
    socket.on('close', () => {
      const err = new Error('TestRpcClient socket closed');
      for (const entry of this.pending.values()) {
        entry.reject(err);
      }
      this.pending.clear();
      for (const waiter of this.eventWaiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(err);
      }
      for (const waiter of this.outputWaiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(err);
      }
    });
    socket.on('error', () => {});
  }

  public static async connect(endpoint: string): Promise<TestRpcClient> {
    const socket = await connectEndpoint(endpoint, 3000);
    return new TestRpcClient(socket);
  }

  public nextId(prefix = 'req'): string {
    this.seq += 1;
    return `${prefix}-${this.seq}`;
  }

  public request<T extends DaemonResponse>(
    req: ClientRequest & { id: string },
    timeoutMs = 5000,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(req.id);
        reject(new Error(`Timed out waiting for response to ${req.type} (${req.id})`));
      }, timeoutMs);

      this.pending.set(req.id, {
        resolve: (resp) => {
          clearTimeout(timer);
          if (resp.type === 'error') {
            reject(new Error(`Daemon error [${resp.code}]: ${resp.message}`));
          } else {
            resolve(resp as T);
          }
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      this.socket.write(encodeMessage(req));
    });
  }

  public sendFireAndForget(req: ClientRequest): void {
    this.socket.write(encodeMessage(req));
  }

  public waitForEvent(
    predicate: (ev: DaemonEvent) => boolean,
    timeoutMs = 5000,
  ): Promise<DaemonEvent> {
    const existing = this.events.find(predicate);
    if (existing) {
      return Promise.resolve(existing);
    }

    return new Promise<DaemonEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.eventWaiters.findIndex((w) => w.resolve === resolve);
        if (idx !== -1) {
          this.eventWaiters.splice(idx, 1);
        }
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for daemon event`));
      }, timeoutMs);

      this.eventWaiters.push({ predicate, resolve, reject, timer });
    });
  }

  public waitForOutput(
    sessionId: string,
    substring: string,
    timeoutMs = 8000,
  ): Promise<string> {
    const current = stripAnsi(this.outputBySession.get(sessionId) ?? '');
    if (current.includes(substring)) {
      return Promise.resolve(current);
    }

    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.outputWaiters.findIndex((w) => w.resolve === resolve);
        if (idx !== -1) {
          this.outputWaiters.splice(idx, 1);
        }
        const captured = stripAnsi(this.outputBySession.get(sessionId) ?? '');
        reject(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for "${substring}" in session ${sessionId}. Captured:\n${captured}`,
          ),
        );
      }, timeoutMs);

      this.outputWaiters.push({ sessionId, substring, resolve, reject, timer });
    });
  }

  public destroy(): void {
    this.socket.destroy();
  }

  private handleMessage(msg: DaemonWireMessage): void {
    if (isDaemonEvent(msg)) {
      this.events.push(msg);

      if (msg.type === 'output') {
        const next = (this.outputBySession.get(msg.sessionId) ?? '') + msg.data;
        this.outputBySession.set(msg.sessionId, next);
        const stripped = stripAnsi(next);
        for (let i = this.outputWaiters.length - 1; i >= 0; i -= 1) {
          const waiter = this.outputWaiters[i]!;
          if (
            waiter.sessionId === msg.sessionId &&
            stripped.includes(waiter.substring)
          ) {
            clearTimeout(waiter.timer);
            this.outputWaiters.splice(i, 1);
            waiter.resolve(stripped);
          }
        }
      }

      for (let i = this.eventWaiters.length - 1; i >= 0; i -= 1) {
        const waiter = this.eventWaiters[i]!;
        if (waiter.predicate(msg)) {
          clearTimeout(waiter.timer);
          this.eventWaiters.splice(i, 1);
          waiter.resolve(msg);
        }
      }
      return;
    }

    if (msg.id) {
      const entry = this.pending.get(msg.id);
      if (entry) {
        this.pending.delete(msg.id);
        entry.resolve(msg);
      }
    }
  }
}

describe('daemon unit helpers', () => {
  it('MetadataStore tolerates missing/corrupt files and persists state atomically', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pterm-store-'));
    try {
      const filePath = path.join(tmpDir, 'metadata.json');
      fs.writeFileSync(filePath, '{corrupted json!!!', 'utf8');

      const warnings: string[] = [];
      const store = new MetadataStore({
        filePath,
        logger: (m) => warnings.push(m),
      });
      expect(warnings.length).toBeGreaterThan(0);
      expect(store.getClientState('client-1', 'ws-1')).toBeNull();

      store.setClientState({
        clientId: 'client-1',
        workspaceId: 'ws-1',
        attachedSessionIds: ['s1', 's2'],
        activeSessionId: 's2',
        updatedAt: 123456,
      });

      const reloaded = new MetadataStore({ filePath });
      expect(reloaded.getClientState('client-1', 'ws-1')).toEqual({
        clientId: 'client-1',
        workspaceId: 'ws-1',
        attachedSessionIds: ['s1', 's2'],
        activeSessionId: 's2',
        updatedAt: 123456,
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('loadNodePty falls back to VS Code appRoot paths and reports tried locations on failure', () => {
    const tried: string[] = [];
    const fakeModule = { spawn: () => { throw new Error('stub'); } };
    const loaded = loadNodePty({
      appRoot: '/opt/vscode/resources/app',
      requireFn: (id) => {
        tried.push(id);
        if (id.includes('node_modules.asar.unpacked')) {
          return fakeModule;
        }
        throw new Error('MODULE_NOT_FOUND');
      },
    });
    expect(loaded).toBe(fakeModule);
    expect(tried).toHaveLength(3);
    expect(tried[0]).toBe('node-pty');
    expect(tried[1]).toContain('node_modules');
    expect(tried[2]).toContain('node_modules.asar.unpacked');

    expect(() =>
      loadNodePty({
        appRoot: '/fake/vscode',
        requireFn: () => {
          throw new Error('cannot load');
        },
      }),
    ).toThrow(/Tried locations:/);
  });

  it('resolveNodeExecutable prefers system node on Windows when running under Electron', () => {
    const winSystemNode = resolveNodeExecutable(undefined, {
      platform: 'win32',
      execPath: 'C:\\Program Files\\Microsoft VS Code\\Code.exe',
      findSystemNode: () => 'C:\\Program Files\\nodejs\\node.exe',
    });
    expect(winSystemNode).toEqual({
      command: 'C:\\Program Files\\nodejs\\node.exe',
      extraEnv: {},
    });

    const winElectronFallback = resolveNodeExecutable(undefined, {
      platform: 'win32',
      execPath: 'C:\\Program Files\\Microsoft VS Code\\Code.exe',
      findSystemNode: () => null,
    });
    expect(winElectronFallback).toEqual({
      command: 'C:\\Program Files\\Microsoft VS Code\\Code.exe',
      extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
    });

    const unixNode = resolveNodeExecutable(undefined, {
      platform: 'linux',
      execPath: '/usr/bin/node',
    });
    expect(unixNode).toEqual({ command: '/usr/bin/node', extraEnv: {} });

    const unixElectron = resolveNodeExecutable(undefined, {
      platform: 'darwin',
      execPath: '/Applications/Visual Studio Code.app/Contents/MacOS/Electron',
    });
    expect(unixElectron).toEqual({
      command: '/Applications/Visual Studio Code.app/Contents/MacOS/Electron',
      extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
    });
  });
});

describe('detached daemon real-PTY persistence E2E', () => {
  let tempRoot = '';
  let pathCtx: PathContext;
  let endpoint = '';
  let daemonPid: number | null = null;

  beforeAll(() => {
    if (!fs.existsSync(DAEMON_SCRIPT_PATH)) {
      const build = cp.spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, 'esbuild.mjs'), '--daemon-only'],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      if (build.status !== 0) {
        throw new Error(
          `Failed to build dist/daemon.js before tests: ${build.stderr || build.stdout}`,
        );
      }
    }
    expect(fs.existsSync(DAEMON_SCRIPT_PATH)).toBe(true);
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pterm-e2e-'));
    const instanceId = `e2e-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    pathCtx =
      process.platform === 'win32'
        ? {
            platform: 'win32',
            env: { LOCALAPPDATA: tempRoot },
            instanceId,
          }
        : {
            platform: process.platform,
            env: { XDG_RUNTIME_DIR: tempRoot },
            instanceId,
          };
    endpoint = getDaemonEndpoint(pathCtx);
  });

  afterAll(async () => {
    // Safety net: ensure detached daemon is stopped so zero stray processes remain.
    if (endpoint && (await probeEndpoint(endpoint, 300))) {
      try {
        const client = await TestRpcClient.connect(endpoint);
        await client.request<OkResponse>({
          type: 'shutdown',
          id: client.nextId('cleanup'),
          killSessions: true,
        });
        client.destroy();
      } catch {
        // Fallback to direct process kill below if still alive.
      }
    }

    if (daemonPid !== null) {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && isPidAlive(daemonPid)) {
        await delay(50);
      }
      if (isPidAlive(daemonPid)) {
        try {
          process.kill(daemonPid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
    }

    if (tempRoot) {
      // Allow Windows a brief moment to release log file handles after daemon exit.
      for (let attempt = 0; attempt < 10; attempt += 1) {
        try {
          fs.rmSync(tempRoot, { recursive: true, force: true });
          break;
        } catch {
          await delay(100);
        }
      }
    }
  });

  it(
    'preserves a real live shell process and scrollback across abrupt client disconnect and full reconnection',
    async () => {
      // 1. Launch real detached bundled dist/daemon.js (concurrent calls deduplicated)
      const [epA, epB] = await Promise.all([
        ensureDaemonRunning({
          daemonScriptPath: DAEMON_SCRIPT_PATH,
          pathCtx,
          linuxSpawnStrategy: 'double-fork',
          timeoutMs: 8000,
        }),
        ensureDaemonRunning({
          daemonScriptPath: DAEMON_SCRIPT_PATH,
          pathCtx,
          linuxSpawnStrategy: 'double-fork',
          timeoutMs: 8000,
        }),
      ]);
      expect(epA).toBe(endpoint);
      expect(epB).toBe(endpoint);
      expect(fs.existsSync(getDaemonLogPath(pathCtx))).toBe(true);

      // 2. Connect Client #1 and ping the detached daemon
      const client1 = await TestRpcClient.connect(endpoint);
      const pong = await client1.request<PongResponse>({
        type: 'ping',
        id: client1.nextId('ping'),
      });
      expect(pong.type).toBe('pong');
      expect(pong.version).toBe(PROTOCOL_VERSION);
      expect(pong.pid).not.toBe(process.pid);
      expect(pong.platform).toBe(process.platform);
      daemonPid = pong.pid;

      // 3. Create a real PTY shell session
      const shell =
        process.platform === 'win32'
          ? process.env.COMSPEC || 'cmd.exe'
          : '/bin/sh';

      const created = await client1.request<CreatedResponse>({
        type: 'create',
        id: client1.nextId('create'),
        params: {
          name: 'persist-test',
          workspaceId: 'ws-e2e',
          workspaceName: 'e2e-workspace',
          cwd: tempRoot,
          shell,
          cols: 100,
          rows: 30,
          scrollbackLines: 2000,
        },
      });
      const sessionId = created.session.id;
      expect(created.session.alive).toBe(true);
      expect(created.session.name).toBe('persist-test');
      expect(created.session.pid).toBeGreaterThan(0);

      // 4. Attach Client #1 and set a session-local variable + emit unique marker
      const attached1 = await client1.request<AttachedResponse>({
        type: 'attach',
        id: client1.nextId('attach1'),
        sessionId,
        clientId: 'vscode-window-1',
        cols: 100,
        rows: 30,
        replay: true,
      });
      expect(attached1.session.attachedClients).toBe(1);

      if (process.platform === 'win32') {
        client1.sendFireAndForget({
          type: 'input',
          sessionId,
          data: 'set PTERM_PERSIST_TEST=alive_42\r\nset M=BEFORE_DISCONNECT\r\necho %M%_MARKER_99\r\n',
        });
      } else {
        client1.sendFireAndForget({
          type: 'input',
          sessionId,
          data: 'PTERM_PERSIST_TEST=alive_42; M=BEFORE_DISCONNECT; echo "${M}_MARKER_99"\n',
        });
      }

      await client1.waitForOutput(sessionId, 'BEFORE_DISCONNECT_MARKER_99', 8000);

      // 5. Abruptly destroy Client #1 socket (simulating VS Code crash / quit / tab close)
      client1.destroy();

      // 6. Connect brand-new Client #2 and confirm session survived with 0 attached clients
      const client2 = await TestRpcClient.connect(endpoint);
      try {
        let listed: SessionsResponse | null = null;
        const detachDeadline = Date.now() + 3000;
        while (Date.now() < detachDeadline) {
          listed = await client2.request<SessionsResponse>({
            type: 'list',
            id: client2.nextId('list'),
            workspaceId: 'ws-e2e',
          });
          if (
            listed.sessions.length === 1 &&
            listed.sessions[0]!.alive &&
            listed.sessions[0]!.attachedClients === 0
          ) {
            break;
          }
          await delay(50);
        }
        expect(listed).not.toBeNull();
        expect(listed!.sessions).toHaveLength(1);
        expect(listed!.sessions[0]!.id).toBe(sessionId);
        expect(listed!.sessions[0]!.alive).toBe(true);
        expect(listed!.sessions[0]!.attachedClients).toBe(0);

        // 7. Reattach Client #2 and confirm scrollback snapshot contains earlier marker
        const attached2 = await client2.request<AttachedResponse>({
          type: 'attach',
          id: client2.nextId('attach2'),
          sessionId,
          clientId: 'vscode-window-2',
          cols: 100,
          rows: 30,
          replay: true,
        });
        expect(attached2.session.attachedClients).toBe(1);
        expect(stripAnsi(attached2.snapshot)).toContain(
          'BEFORE_DISCONNECT_MARKER_99',
        );

        // 8. Echo the session-local variable to prove it is the EXACT SAME live shell process
        if (process.platform === 'win32') {
          client2.sendFireAndForget({
            type: 'input',
            sessionId,
            data: 'echo VAR=%PTERM_PERSIST_TEST%\r\n',
          });
        } else {
          client2.sendFireAndForget({
            type: 'input',
            sessionId,
            data: 'echo VAR=$PTERM_PERSIST_TEST\n',
          });
        }

        await client2.waitForOutput(sessionId, 'VAR=alive_42', 8000);

        // 9. Verify rename updates session metadata
        const renamed = await client2.request<OkResponse>({
          type: 'rename',
          id: client2.nextId('rename'),
          sessionId,
          name: 'backend-shell',
        });
        expect(renamed.type).toBe('ok');

        const afterRename = await client2.request<SessionsResponse>({
          type: 'list',
          id: client2.nextId('list-rename'),
        });
        expect(afterRename.sessions[0]!.name).toBe('backend-shell');

        // 10. Verify detach reduces attachedClients to 0 while keeping session alive
        const detached = await client2.request<OkResponse>({
          type: 'detach',
          id: client2.nextId('detach'),
          sessionId,
          clientId: 'vscode-window-2',
        });
        expect(detached.type).toBe('ok');

        const afterDetach = await client2.request<SessionsResponse>({
          type: 'list',
          id: client2.nextId('list-detach'),
        });
        expect(afterDetach.sessions).toHaveLength(1);
        expect(afterDetach.sessions[0]!.alive).toBe(true);
        expect(afterDetach.sessions[0]!.attachedClients).toBe(0);

        // 11. Verify client layout state persistence via daemon RPC
        const emptyState = await client2.request<ClientStateResponse>({
          type: 'getClientState',
          id: client2.nextId('getState0'),
          clientId: 'win-client-A',
          workspaceId: 'ws-e2e',
        });
        expect(emptyState.state).toBeNull();

        await client2.request<OkResponse>({
          type: 'setClientState',
          id: client2.nextId('setState'),
          state: {
            clientId: 'win-client-A',
            workspaceId: 'ws-e2e',
            attachedSessionIds: [sessionId],
            activeSessionId: sessionId,
            updatedAt: 99999,
          },
        });

        const savedState = await client2.request<ClientStateResponse>({
          type: 'getClientState',
          id: client2.nextId('getState1'),
          clientId: 'win-client-A',
          workspaceId: 'ws-e2e',
        });
        expect(savedState.state).toEqual({
          clientId: 'win-client-A',
          workspaceId: 'ws-e2e',
          attachedSessionIds: [sessionId],
          activeSessionId: sessionId,
          updatedAt: 99999,
        });
        expect(fs.existsSync(getMetadataStorePath(pathCtx))).toBe(true);

        // 12. Verify proxy RPC round-trip (bind, query, then clear)
        const emptyProxies = await client2.request<ProxyEndpointsResponse>({
          type: 'getProxyEndpoints',
          id: client2.nextId('getProxies'),
          workspaceId: 'ws-e2e',
        });
        expect(emptyProxies.endpoints).toEqual({});

        const dummyTarget = path.join(tempRoot, 'dummy-git-target.sock');
        const updatedProxies = await client2.request<ProxyEndpointsResponse>({
          type: 'updateProxies',
          id: client2.nextId('updateProxies'),
          workspaceId: 'ws-e2e',
          targets: { git: dummyTarget },
        });
        expect(updatedProxies.endpoints.git).toBeTruthy();
        expect(await probeEndpoint(updatedProxies.endpoints.git!, 1000)).toBe(true);

        const queriedProxies = await client2.request<ProxyEndpointsResponse>({
          type: 'getProxyEndpoints',
          id: client2.nextId('getProxies2'),
          workspaceId: 'ws-e2e',
        });
        expect(queriedProxies.endpoints).toEqual(updatedProxies.endpoints);

        const clearedProxies = await client2.request<ProxyEndpointsResponse>({
          type: 'updateProxies',
          id: client2.nextId('clearProxies'),
          workspaceId: 'ws-e2e',
          targets: { git: null },
        });
        expect(clearedProxies.endpoints).toEqual({});

        // 13. Kill session explicitly and verify sessionEnded + sessionRemoved + empty list
        const endedPromise = client2.waitForEvent(
          (ev) => ev.type === 'sessionEnded' && ev.sessionId === sessionId,
          5000,
        );
        const removedPromise = client2.waitForEvent(
          (ev) => ev.type === 'sessionRemoved' && ev.sessionId === sessionId,
          5000,
        );

        await client2.request<OkResponse>({
          type: 'kill',
          id: client2.nextId('kill'),
          sessionId,
        });

        await Promise.all([endedPromise, removedPromise]);

        const afterKill = await client2.request<SessionsResponse>({
          type: 'list',
          id: client2.nextId('list-kill'),
        });
        expect(afterKill.sessions).toHaveLength(0);

        // 14. Clean daemon shutdown leaving zero stray processes
        const shuttingDownPromise = client2.waitForEvent(
          (ev) => ev.type === 'daemonShuttingDown',
          3000,
        );
        const shutdownResp = await client2.request<OkResponse>({
          type: 'shutdown',
          id: client2.nextId('shutdown'),
          killSessions: true,
        });
        expect(shutdownResp.type).toBe('ok');
        await shuttingDownPromise;
      } finally {
        client2.destroy();
      }

      // Confirm daemon stops listening and process actually exits
      const deadline = Date.now() + 5000;
      while (
        Date.now() < deadline &&
        ((await probeEndpoint(endpoint, 200)) ||
          (daemonPid !== null && isPidAlive(daemonPid)))
      ) {
        await delay(50);
      }

      expect(await probeEndpoint(endpoint, 300)).toBe(false);
      expect(daemonPid !== null && isPidAlive(daemonPid)).toBe(false);
    },
    30000,
  );
});
