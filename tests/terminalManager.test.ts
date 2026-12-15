import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import type { AttachedResponse, DaemonEvent } from '../src/common/protocol.js';
import type {
  ClientLayoutState,
  CreateSessionParams,
  ProxyEndpoints,
  ProxyTargets,
  SessionInfo,
} from '../src/common/types.js';
import { DaemonRequestError, type DaemonClient } from '../src/extension/daemonClient.js';
import type { BootstrapPayload } from '../src/extension/envCapture.js';
import {
  fireDidCloseTerminal,
  resetVscodeMock,
  state as vscodeState,
  type MockTerminal,
} from './helpers/vscodeMock.js';

type EnvCaptureMock = {
  env: Record<string, string>;
  argv: string[];
} | null;

const envCaptureMock = vi.hoisted(() => ({
  captureBootstrapEnv: vi.fn(
    (_context: unknown, _options: unknown): Promise<EnvCaptureMock> => Promise.resolve(null),
  ),
}));

vi.mock('vscode', async () => await import('./helpers/vscodeMock.js'));

vi.mock('../src/extension/envCapture.js', () => ({
  BOOTSTRAP_TERMINAL_NAME: 'Persistent Terminal Sessions Bootstrap',
  captureBootstrapEnv: envCaptureMock.captureBootstrapEnv,
  parseBootstrapPayload: vi.fn(() => null),
}));

import { TerminalManager, SHUTDOWN_TIMEOUT_MS } from '../src/extension/terminalManager.js';

const CLIENT_ID = 'client-test';
const WORKSPACE_ID = 'ws-test';
const WORK_ROOT = process.platform === 'win32' ? 'C:\\work' : '/work';
const SUB_ROOT = process.platform === 'win32' ? 'C:\\work\\sub' : '/work/sub';
const PLATFORM_SHELL =
  process.platform === 'win32'
    ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
    : '/bin/bash';

type EventListener = (event: DaemonEvent) => void;
type ReconnectListener = () => void;

function createSessionInfo(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 'session-fixed',
    name: 'pwsh.exe',
    workspaceId: WORKSPACE_ID,
    workspaceName: 'test-workspace',
    cwd: WORK_ROOT,
    initialCwd: WORK_ROOT,
    shell: PLATFORM_SHELL,
    pid: 4242,
    processName: 'pwsh.exe',
    title: '',
    cols: 80,
    rows: 24,
    createdAt: 1000,
    lastActivityAt: 1000,
    attachedClients: 0,
    alive: true,
    ...overrides,
  };
}

function attachedResponse(session: SessionInfo, snapshot = ''): AttachedResponse {
  return { type: 'attached', id: 'attach-response', session, snapshot };
}

/** Typed in-memory stand-in for DaemonClient covering the surface TerminalManager uses. */
class FakeDaemonClient {
  private readonly eventListeners = new Set<EventListener>();
  private readonly reconnectListeners = new Set<ReconnectListener>();
  private nextSessionId = 0;

  public readonly onEvent = vi.fn((listener: EventListener): { dispose: () => void } => {
    this.eventListeners.add(listener);
    return {
      dispose: (): void => {
        this.eventListeners.delete(listener);
      },
    };
  });

  public readonly onReconnect = vi.fn((listener: ReconnectListener): { dispose: () => void } => {
    this.reconnectListeners.add(listener);
    return {
      dispose: (): void => {
        this.reconnectListeners.delete(listener);
      },
    };
  });

  public readonly attach = vi.fn(
    async (
      sessionId: string,
      _clientId: string,
      _cols?: number,
      _rows?: number,
      _replay?: boolean,
    ): Promise<AttachedResponse> =>
      attachedResponse(createSessionInfo({ id: sessionId, attachedClients: 1 })),
  );

  public readonly detach = vi.fn(async (_sessionId: string, _clientId?: string): Promise<void> => undefined);

  public readonly input = vi.fn((_sessionId: string, _data: string): void => undefined);

  public readonly resize = vi.fn((_sessionId: string, _cols: number, _rows: number): void => undefined);

  public readonly list = vi.fn(async (_workspaceId?: string): Promise<SessionInfo[]> => []);

  public readonly create = vi.fn(async (params: CreateSessionParams): Promise<SessionInfo> => {
    this.nextSessionId += 1;
    return createSessionInfo({
      id: `session-${this.nextSessionId}`,
      name: params.name ?? 'pwsh.exe',
      workspaceId: params.workspaceId,
      workspaceName: params.workspaceName,
      cwd: params.cwd,
      initialCwd: params.cwd,
      shell: params.shell ?? PLATFORM_SHELL,
      ...(params.shellIntegrationNonce === undefined
        ? {}
        : { shellIntegrationNonce: params.shellIntegrationNonce }),
    });
  });

  public readonly rename = vi.fn(async (_sessionId: string, _name: string): Promise<void> => undefined);

  public readonly kill = vi.fn(async (_sessionId: string): Promise<void> => undefined);

  public readonly updateProxies = vi.fn(
    async (_workspaceId: string, _targets: ProxyTargets): Promise<ProxyEndpoints> => ({}),
  );

  public readonly getProxyEndpoints = vi.fn(
    async (_workspaceId: string): Promise<ProxyEndpoints> => ({}),
  );

  public readonly getClientState = vi.fn(
    async (_clientId: string, _workspaceId: string): Promise<ClientLayoutState | null> =>
      Promise.resolve(null),
  );

  public readonly setClientState = vi.fn(async (_state: ClientLayoutState): Promise<void> => undefined);

  public readonly shutdown = vi.fn(async (_killSessions?: boolean): Promise<void> => undefined);

  public emitReconnect(): void {
    for (const listener of [...this.reconnectListeners]) {
      listener();
    }
  }

  public emitEvent(event: DaemonEvent): void {
    for (const listener of [...this.eventListeners]) {
      listener(event);
    }
  }
}

function createManager(client: FakeDaemonClient): TerminalManager {
  const fakeContext = {
    extensionPath: path.join(os.tmpdir(), 'pterm-no-such-extension-root'),
  } as unknown as vscode.ExtensionContext;
  return new TerminalManager({
    context: fakeContext,
    client: client as unknown as DaemonClient,
    clientId: CLIENT_ID,
    workspaceId: WORKSPACE_ID,
    workspaceName: 'test-workspace',
    workspaceRoot: WORK_ROOT,
    logger: () => undefined,
  });
}

function lastCreatedTerminal(): MockTerminal {
  const calls = vscodeState.createTerminalCalls;
  const last = calls[calls.length - 1];
  if (!last) {
    throw new Error('No terminal has been created');
  }
  return last.terminal;
}

interface PtySubscription {
  writes: string[];
  isClosed: () => boolean;
  dispose: () => void;
}

function subscribePty(terminal: MockTerminal): PtySubscription {
  const pty = terminal.pty as {
    onDidWrite: (listener: (data: string) => void) => { dispose: () => void };
    onDidClose: (listener: (code: number | void) => void) => { dispose: () => void };
  };
  const writes: string[] = [];
  let closed = false;
  const writeSub = pty.onDidWrite((data) => writes.push(data));
  const closeSub = pty.onDidClose(() => {
    closed = true;
  });
  return {
    writes,
    isClosed: () => closed,
    dispose: () => {
      writeSub.dispose();
      closeSub.dispose();
    },
  };
}

/** Temp `<appRoot>` containing fake VS Code shell integration scripts so injection activates. */
function createScriptsAppRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pterm-approot-'));
  const scriptsDir = path.join(
    root,
    'out',
    'vs',
    'workbench',
    'contrib',
    'terminal',
    'common',
    'scripts',
  );
  fs.mkdirSync(scriptsDir, { recursive: true });
  for (const file of [
    'shellIntegration.ps1',
    'shellIntegration-bash.sh',
    'shellIntegration-rc.zsh',
    'shellIntegration.fish',
  ]) {
    fs.writeFileSync(path.join(scriptsDir, file), '# stub script for tests\n', 'utf8');
  }
  return root;
}

beforeEach(() => {
  resetVscodeMock({ shell: PLATFORM_SHELL });
  envCaptureMock.captureBootstrapEnv.mockReset();
  envCaptureMock.captureBootstrapEnv.mockResolvedValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('TerminalManager detach-only invariant', () => {
  it('detaches (never kills) when a persistent terminal tab is closed', async () => {
    const client = new FakeDaemonClient();
    const manager = createManager(client);
    const session = await manager.newSession({ cwd: WORK_ROOT });
    expect(session).toBeDefined();
    const terminal = lastCreatedTerminal();
    // No shell integration scripts in appRoot -> degraded plan, so no nonce option.
    expect('shellIntegrationNonce' in vscodeState.createTerminalCalls[0]!.options).toBe(false);

    await vi.waitFor(() => expect(client.attach).toHaveBeenCalledTimes(1));
    fireDidCloseTerminal(terminal);
    await vi.waitFor(() => expect(client.detach).toHaveBeenCalledTimes(1));

    expect(client.detach).toHaveBeenCalledWith(session!.id, CLIENT_ID);
    expect(client.kill).not.toHaveBeenCalled();
    expect(manager.hasSession(session!.id)).toBe(false);

    await manager.shutdown();
    expect(client.kill).not.toHaveBeenCalled();
  });

  it('shutdown() persists client state then detaches every open terminal without killing', async () => {
    const client = new FakeDaemonClient();
    const manager = createManager(client);
    const first = await manager.newSession({ cwd: WORK_ROOT });
    const second = await manager.newSession({ cwd: SUB_ROOT });
    await vi.waitFor(() => expect(client.attach).toHaveBeenCalledTimes(2));

    client.setClientState.mockClear();
    client.detach.mockClear();
    await manager.shutdown();

    expect(client.kill).not.toHaveBeenCalled();
    expect(client.setClientState).toHaveBeenCalledTimes(1);
    const savedState = client.setClientState.mock.calls[0]![0];
    expect(savedState.attachedSessionIds).toEqual([first!.id, second!.id]);
    // Layout is persisted BEFORE the detaches are sent.
    expect(client.setClientState.mock.invocationCallOrder[0]!).toBeLessThan(
      client.detach.mock.invocationCallOrder[0]!,
    );
    expect(client.detach).toHaveBeenCalledTimes(2);
    expect(client.detach).toHaveBeenCalledWith(first!.id, CLIENT_ID);
    expect(client.detach).toHaveBeenCalledWith(second!.id, CLIENT_ID);
  });
});

describe('TerminalManager autoReattach', () => {
  it('opens every live saved session with preserveFocus and restores the saved activeSessionId', async () => {
    const client = new FakeDaemonClient();
    client.getClientState.mockResolvedValue({
      clientId: CLIENT_ID,
      workspaceId: WORKSPACE_ID,
      attachedSessionIds: ['s-a', 's-b', 's-c'],
      activeSessionId: 's-b',
      updatedAt: 123,
    });
    client.list.mockResolvedValue([
      createSessionInfo({ id: 's-a', name: 'name-s-a', createdAt: 1 }),
      createSessionInfo({ id: 's-b', name: 'name-s-b', createdAt: 2 }),
      createSessionInfo({ id: 's-c', name: 'name-s-c', createdAt: 3 }),
    ]);

    const manager = createManager(client);
    await manager.autoReattach();

    const calls = vscodeState.createTerminalCalls;
    expect(calls).toHaveLength(3);
    expect(calls.map((call) => call.options['name'])).toEqual(['name-s-a', 'name-s-b', 'name-s-c']);

    const [terminalA, terminalB, terminalC] = calls.map((call) => call.terminal) as [
      MockTerminal,
      MockTerminal,
      MockTerminal,
    ];

    // Every restored tab is shown (instantiating its pseudoterminal via open()) WITHOUT
    // stealing focus: preserveFocus is true everywhere.
    for (const terminal of [terminalA, terminalB, terminalC]) {
      expect(terminal.showCalls.length).toBeGreaterThanOrEqual(1);
      expect(terminal.showCalls.every((preserveFocus) => preserveFocus === true)).toBe(true);
    }
    // ...and the saved active tab (s-b) is shown LAST so it ends up as the active tab.
    expect(terminalA.showCalls).toEqual([true]);
    expect(terminalB.showCalls).toEqual([true, true]);
    expect(terminalC.showCalls).toEqual([true]);
    const lastShow = vscodeState.showCalls[vscodeState.showCalls.length - 1]!;
    expect(lastShow.terminal).toBe(terminalB);
    expect(lastShow.preserveFocus).toBe(true);

    // Showing each tab triggered Pseudoterminal.open() -> daemon attach with scrollback replay.
    await vi.waitFor(() => expect(client.attach).toHaveBeenCalledTimes(3));
    expect(client.attach.mock.calls.map((call) => call[0])).toEqual(['s-a', 's-b', 's-c']);
    for (const call of client.attach.mock.calls) {
      expect(call[1]).toBe(CLIENT_ID);
      expect(call[4]).toBe(true);
    }

    // The saved activeSessionId is preserved (not wiped) in the layout flushed to the daemon.
    await vi.waitFor(() => expect(client.setClientState).toHaveBeenCalled());
    const lastState = client.setClientState.mock.calls[client.setClientState.mock.calls.length - 1]![0];
    expect(lastState.clientId).toBe(CLIENT_ID);
    expect(lastState.workspaceId).toBe(WORKSPACE_ID);
    expect(lastState.attachedSessionIds).toEqual(['s-a', 's-b', 's-c']);
    expect(lastState.activeSessionId).toBe('s-b');

    await manager.shutdown();
  });

  it('falls back to the last restored session when the saved activeSessionId is gone', async () => {
    const client = new FakeDaemonClient();
    client.getClientState.mockResolvedValue({
      clientId: CLIENT_ID,
      workspaceId: WORKSPACE_ID,
      attachedSessionIds: ['s-a', 's-gone', 's-b'],
      activeSessionId: 's-gone',
      updatedAt: 1,
    });
    client.list.mockResolvedValue([
      createSessionInfo({ id: 's-a', name: 'alpha', createdAt: 1 }),
      createSessionInfo({ id: 's-gone', name: 'gone', alive: false, createdAt: 2 }),
      createSessionInfo({ id: 's-b', name: 'beta', createdAt: 3 }),
    ]);

    const manager = createManager(client);
    await manager.autoReattach();

    const calls = vscodeState.createTerminalCalls;
    expect(calls).toHaveLength(2);
    const lastShow = vscodeState.showCalls[vscodeState.showCalls.length - 1]!;
    expect(lastShow.terminal).toBe(calls[1]!.terminal);

    const lastState = client.setClientState.mock.calls[client.setClientState.mock.calls.length - 1]![0];
    expect(lastState.attachedSessionIds).toEqual(['s-a', 's-b']);
    expect(lastState.activeSessionId).toBe('s-b');

    await manager.shutdown();
  });

  it('uses the last restored session as active when the saved layout has no activeSessionId', async () => {
    const client = new FakeDaemonClient();
    client.getClientState.mockResolvedValue({
      clientId: CLIENT_ID,
      workspaceId: WORKSPACE_ID,
      attachedSessionIds: ['s-a', 's-b'],
      updatedAt: 1,
    });
    client.list.mockResolvedValue([
      createSessionInfo({ id: 's-a', name: 'alpha', createdAt: 1 }),
      createSessionInfo({ id: 's-b', name: 'beta', createdAt: 2 }),
    ]);

    const manager = createManager(client);
    await manager.autoReattach();

    const calls = vscodeState.createTerminalCalls;
    expect(calls).toHaveLength(2);
    const lastShow = vscodeState.showCalls[vscodeState.showCalls.length - 1]!;
    expect(lastShow.terminal).toBe(calls[1]!.terminal);
    const lastState = client.setClientState.mock.calls[client.setClientState.mock.calls.length - 1]![0];
    expect(lastState.activeSessionId).toBe('s-b');

    await manager.shutdown();
  });

  it('does nothing when autoReattachOnStartup is disabled', async () => {
    resetVscodeMock({ shell: PLATFORM_SHELL, settings: { autoReattachOnStartup: false } });
    const client = new FakeDaemonClient();
    client.getClientState.mockResolvedValue({
      clientId: CLIENT_ID,
      workspaceId: WORKSPACE_ID,
      attachedSessionIds: ['s-a'],
      updatedAt: 1,
    });
    const manager = createManager(client);
    await manager.autoReattach();

    expect(client.getClientState).not.toHaveBeenCalled();
    expect(vscodeState.createTerminalCalls).toHaveLength(0);
    await manager.shutdown();
  });
});

describe('TerminalManager shellIntegrationNonce persistence', () => {
  let scriptsRoot = '';

  afterEach(() => {
    if (scriptsRoot) {
      fs.rmSync(scriptsRoot, { recursive: true, force: true });
      scriptsRoot = '';
    }
  });

  it('sends the nonce on create and reuses SessionInfo.shellIntegrationNonce on a fresh manager after restart', async () => {
    scriptsRoot = createScriptsAppRoot();
    resetVscodeMock({ appRoot: scriptsRoot, shell: PLATFORM_SHELL });

    const client = new FakeDaemonClient();
    const manager = createManager(client);
    const created = await manager.newSession({ cwd: WORK_ROOT });
    expect(created).toBeDefined();

    const createParams = client.create.mock.calls[0]![0];
    expect(createParams.env?.['VSCODE_INJECTION']).toBe('1');
    const nonce = createParams.shellIntegrationNonce;
    expect(nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(createParams.env?.['VSCODE_NONCE']).toBe(nonce);
    // The same nonce is handed to VS Code so it trusts OSC 633 sequences from our shell.
    expect(vscodeState.createTerminalCalls[0]!.options['shellIntegrationNonce']).toBe(nonce);
    const daemonSession = created!;
    expect(daemonSession.shellIntegrationNonce).toBe(nonce);

    await manager.shutdown();

    // Simulate a full restart: fresh VS Code window state + fresh TerminalManager instance
    // (its in-memory sessionNonces map is empty; only daemon SessionInfo carries the nonce).
    resetVscodeMock({ appRoot: scriptsRoot, shell: PLATFORM_SHELL });
    const clientAfterRestart = new FakeDaemonClient();
    clientAfterRestart.list.mockResolvedValue([
      { ...daemonSession, attachedClients: 0, alive: true },
    ]);
    clientAfterRestart.getClientState.mockResolvedValue({
      clientId: CLIENT_ID,
      workspaceId: WORKSPACE_ID,
      attachedSessionIds: [daemonSession.id],
      activeSessionId: daemonSession.id,
      updatedAt: 1,
    });

    const freshManager = createManager(clientAfterRestart);
    await freshManager.autoReattach();

    expect(vscodeState.createTerminalCalls).toHaveLength(1);
    expect(vscodeState.createTerminalCalls[0]!.options['shellIntegrationNonce']).toBe(nonce);

    await freshManager.shutdown();
  });
});

describe('TerminalManager createSessionOnDaemon environment', () => {
  it('unconditionally pushes fresh bootstrap proxy targets even when endpoints already exist', async () => {
    resetVscodeMock({ shell: PLATFORM_SHELL });
    envCaptureMock.captureBootstrapEnv.mockResolvedValue({
      env: {
        PATH: '/usr/bin:/bin',
        VSCODE_GIT_IPC_HANDLE: '\\\\.\\pipe\\fresh-git-handle',
        VSCODE_IPC_HOOK_CLI: '/tmp/fresh-cli.sock',
      },
      argv: [],
    });
    const client = new FakeDaemonClient();
    client.getProxyEndpoints.mockResolvedValue({
      cli: '/proxy/existing-cli.sock',
      git: '/proxy/existing-git.sock',
    });
    client.updateProxies.mockResolvedValue({
      cli: '/proxy/new-cli.sock',
      git: '/proxy/new-git.sock',
    });

    const manager = createManager(client);
    await manager.newSession({ cwd: WORK_ROOT });

    // Stale handles are hot-swapped even though both endpoints were already registered.
    expect(client.updateProxies).toHaveBeenCalledTimes(1);
    expect(client.updateProxies).toHaveBeenCalledWith(WORKSPACE_ID, {
      git: '\\\\.\\pipe\\fresh-git-handle',
      cli: '/tmp/fresh-cli.sock',
    });
    const params = client.create.mock.calls[0]![0];
    expect(params.env?.['VSCODE_GIT_IPC_HANDLE']).toBe('/proxy/new-git.sock');
    expect(params.env?.['VSCODE_IPC_HOOK_CLI']).toBe('/proxy/new-cli.sock');
    expect(params.env?.['TERM_PROGRAM']).toBe('vscode');

    await manager.shutdown();
  });

  it('uses vscode.env.shell when persistentTerminals.shell is empty', async () => {
    const envShell =
      process.platform === 'win32'
        ? 'C:\\Custom\\PowerShell\\pwsh.exe'
        : '/opt/custom/bin/bash';
    resetVscodeMock({ shell: envShell, settings: { shell: '' } });

    const client = new FakeDaemonClient();
    const manager = createManager(client);
    await manager.newSession({ cwd: WORK_ROOT });

    const params = client.create.mock.calls[0]![0];
    expect(params.shell).toBe(envShell);

    await manager.shutdown();
  });

  it('prefers persistentTerminals.shell over vscode.env.shell and forwards shellArgs', async () => {
    const configured =
      process.platform === 'win32'
        ? 'C:\\Configured\\pwsh.exe'
        : '/opt/configured/bash';
    resetVscodeMock({
      shell: PLATFORM_SHELL,
      settings: { shell: `  ${configured}  `, shellArgs: ['-i'] },
    });

    const client = new FakeDaemonClient();
    const manager = createManager(client);
    await manager.newSession({ cwd: WORK_ROOT });

    const params = client.create.mock.calls[0]![0];
    expect(params.shell).toBe(configured);
    expect(params.args).toEqual(['-i']);

    await manager.shutdown();
  });

  it('refreshBootstrapEnv re-captures and exposes the BootstrapPayload', async () => {
    const payload: BootstrapPayload = { env: { PATH: '/usr/bin' }, argv: [] };
    envCaptureMock.captureBootstrapEnv.mockResolvedValue(payload);
    const client = new FakeDaemonClient();
    const manager = createManager(client);

    const first = await manager.refreshBootstrapEnv();
    expect(first).toEqual(payload);
    expect(envCaptureMock.captureBootstrapEnv).toHaveBeenCalledTimes(1);

    await manager.refreshBootstrapEnv();
    expect(envCaptureMock.captureBootstrapEnv).toHaveBeenCalledTimes(2);

    await manager.shutdown();
  });
});

describe('TerminalManager detachSession', () => {
  it('shows an informational message and sends no RPC when the session is not attached in this window', async () => {
    const client = new FakeDaemonClient();
    const manager = createManager(client);

    await manager.detachSession('session-in-another-window');

    expect(client.detach).not.toHaveBeenCalled();
    expect(client.kill).not.toHaveBeenCalled();
    expect(client.setClientState).not.toHaveBeenCalled();
    expect(vscodeState.informationMessages).toContain(
      'Persistent Terminal Sessions: session is not attached in this window.',
    );

    await manager.shutdown();
  });

  it('detaches the local terminal, updates hasSession and persists client state', async () => {
    const client = new FakeDaemonClient();
    const manager = createManager(client);
    const session = await manager.newSession({ cwd: WORK_ROOT });
    const terminal = lastCreatedTerminal();
    await vi.waitFor(() => expect(client.attach).toHaveBeenCalledTimes(1));
    expect(manager.hasSession(session!.id)).toBe(true);

    await manager.detachSession(session!.id);

    expect(manager.hasSession(session!.id)).toBe(false);
    expect(client.detach).toHaveBeenCalledWith(session!.id, CLIENT_ID);
    expect(client.kill).not.toHaveBeenCalled();
    expect(terminal.disposed).toBe(true);
    const lastState = client.setClientState.mock.calls[client.setClientState.mock.calls.length - 1]![0];
    expect(lastState.attachedSessionIds).toEqual([]);

    await manager.shutdown();
  });
});

describe('PersistentTerminal attach failure handling', () => {
  it('retries a transient attach failure without closing the tab and writes the replay on recovery', async () => {
    const client = new FakeDaemonClient();
    const session = createSessionInfo({ id: 'session-1', attachedClients: 1 });
    client.attach
      .mockRejectedValueOnce(new Error('socket dropped'))
      .mockResolvedValueOnce(attachedResponse(session, 'REPLAYED_OUTPUT'));

    const manager = createManager(client);
    const created = await manager.newSession({ cwd: WORK_ROOT });
    const terminal = lastCreatedTerminal();
    const ptySub = subscribePty(terminal);

    await vi.waitFor(() => expect(client.attach).toHaveBeenCalledTimes(1));
    expect(ptySub.isClosed()).toBe(false);
    expect(ptySub.writes.join('')).not.toContain('Failed to attach');

    await vi.waitFor(() => expect(client.attach).toHaveBeenCalledTimes(2), { timeout: 3000 });
    await vi.waitFor(() => expect(ptySub.writes.join('')).toContain('REPLAYED_OUTPUT'));
    expect(ptySub.isClosed()).toBe(false);
    expect(client.attach.mock.calls[1]?.[4]).toBe(true);
    expect(manager.hasSession(created!.id)).toBe(true);

    ptySub.dispose();
    await manager.shutdown();
  });

  it('closes the tab with an error when the daemon reports SESSION_NOT_FOUND', async () => {
    const client = new FakeDaemonClient();
    client.attach.mockRejectedValueOnce(
      new DaemonRequestError('SESSION_NOT_FOUND', 'Session not found: session-1'),
    );

    const manager = createManager(client);
    await manager.newSession({ cwd: WORK_ROOT, show: false });
    const terminal = lastCreatedTerminal();
    const ptySub = subscribePty(terminal);
    terminal.show(false);

    await vi.waitFor(() => expect(ptySub.isClosed()).toBe(true));
    const output = ptySub.writes.join('');
    expect(output).toContain('Failed to attach to session');
    expect(output).toContain('SESSION_NOT_FOUND');

    // Terminal failures must not schedule retries.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 450);
    });
    expect(client.attach).toHaveBeenCalledTimes(1);

    ptySub.dispose();
    await manager.shutdown();
  });

  it('ignores a superseded attach attempt rejection (no error text, no close)', async () => {
    const client = new FakeDaemonClient();
    let rejectFirst!: (err: Error) => void;
    const firstAttempt = new Promise<AttachedResponse>((_resolve, reject) => {
      rejectFirst = reject;
    });
    client.attach.mockImplementationOnce(() => firstAttempt);

    const manager = createManager(client);
    await manager.newSession({ cwd: WORK_ROOT });
    const terminal = lastCreatedTerminal();
    const ptySub = subscribePty(terminal);
    await vi.waitFor(() => expect(client.attach).toHaveBeenCalledTimes(1));

    // A reconnect triggers a second attach which supersedes the in-flight first one.
    client.emitReconnect();
    await vi.waitFor(() => expect(client.attach).toHaveBeenCalledTimes(2));
    expect(client.attach.mock.calls[1]?.[4]).toBe(false);

    rejectFirst(new Error('late network failure'));
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
    expect(ptySub.isClosed()).toBe(false);
    expect(ptySub.writes.join('')).not.toContain('Failed to attach');

    // The successful second attempt means no retry should be scheduled either.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 450);
    });
    expect(client.attach).toHaveBeenCalledTimes(2);

    ptySub.dispose();
    await manager.shutdown();
  });

  it('stops retrying when the tab is closed during the retry backoff', async () => {
    const client = new FakeDaemonClient();
    client.attach.mockRejectedValueOnce(new Error('socket dropped'));

    const manager = createManager(client);
    await manager.newSession({ cwd: WORK_ROOT });
    const terminal = lastCreatedTerminal();
    await vi.waitFor(() => expect(client.attach).toHaveBeenCalledTimes(1));

    fireDidCloseTerminal(terminal);
    await vi.waitFor(() => expect(client.detach).toHaveBeenCalledTimes(1));
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 450);
    });
    expect(client.attach).toHaveBeenCalledTimes(1);
    expect(client.kill).not.toHaveBeenCalled();

    await manager.shutdown();
  });
});

describe('TerminalManager shutdown budget', () => {
  it('resolves within the shutdown budget even when setClientState and detach RPCs hang forever', async () => {
    const client = new FakeDaemonClient();
    const manager = createManager(client);
    await manager.newSession({ cwd: WORK_ROOT });
    await vi.waitFor(() => expect(client.attach).toHaveBeenCalledTimes(1));

    client.setClientState.mockImplementation(
      () => new Promise<void>(() => undefined),
    );
    client.detach.mockImplementation(() => new Promise<void>(() => undefined));

    const startedAt = Date.now();
    await manager.shutdown();
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(SHUTDOWN_TIMEOUT_MS - 100);
    expect(elapsed).toBeLessThan(SHUTDOWN_TIMEOUT_MS + 600);
  });
});

describe('TerminalManager daemon reconnect handling', () => {
  it('subscribes to client.onReconnect and re-attaches open terminals with replay=false', async () => {
    const client = new FakeDaemonClient();
    const manager = createManager(client);
    const first = await manager.newSession({ cwd: WORK_ROOT });
    const second = await manager.newSession({ cwd: SUB_ROOT });
    await vi.waitFor(() => expect(client.attach).toHaveBeenCalledTimes(2));

    expect(client.onReconnect).toHaveBeenCalledTimes(1);
    expect(client.attach.mock.calls.map((call) => call[4])).toEqual([true, true]);

    const firstTerminal = vscodeState.createTerminalCalls[0]!.terminal;
    const pty = firstTerminal.pty as {
      onDidWrite: (listener: (data: string) => void) => { dispose: () => void };
    };
    const writes: string[] = [];
    const subscription = pty.onDidWrite((data) => writes.push(data));

    // Even if a snapshot were returned, replay:false must not re-write it into the
    // already-rendered terminal (no duplicated scrollback).
    client.attach.mockResolvedValue(
      attachedResponse(
        createSessionInfo({ id: first!.id, attachedClients: 1 }),
        'SHOULD-NOT-BE-REPLAYED',
      ),
    );

    client.emitReconnect();
    await vi.waitFor(() => expect(client.attach).toHaveBeenCalledTimes(4));

    const reconnectCalls = client.attach.mock.calls.slice(2);
    expect(reconnectCalls.map((call) => call[0])).toEqual([first!.id, second!.id]);
    for (const call of reconnectCalls) {
      expect(call[1]).toBe(CLIENT_ID);
      expect(call[4]).toBe(false);
    }
    expect(writes).toEqual([]);
    subscription.dispose();

    // After shutdown the reconnect listener is unsubscribed: no further re-attach attempts.
    await manager.shutdown();
    client.attach.mockClear();
    client.emitReconnect();
    await Promise.resolve();
    expect(client.attach).not.toHaveBeenCalled();
  });
});
