import os from 'node:os';
import { SerializeAddon } from '@xterm/addon-serialize';
import { Terminal } from '@xterm/headless';
import { describe, expect, it, vi } from 'vitest';
import type { CreateSessionParams } from '../src/common/types.js';
import {
  ManagedSession,
  trimOversizedSnapshot,
  TRUNCATED_SNAPSHOT_NOTICE,
  type ManagedSessionOptions,
} from '../src/daemon/session.js';
import type {
  IPty,
  IPtyForkOptions,
  IWindowsPtyForkOptions,
  PtyModule,
} from '../src/daemon/ptyLoader.js';
import { isBusyForegroundProcess } from '../src/extension/sessionTreeModel.js';

interface SpawnCall {
  file: string;
  args: string[] | string;
  options: IPtyForkOptions | IWindowsPtyForkOptions;
}

interface FakePtyHarness {
  module: PtyModule;
  spawnCalls: SpawnCall[];
  emitData: (data: string) => void;
  emitExit: (exitCode: number, signal?: number) => void;
}

/** Minimal in-memory IPty so ManagedSession can be exercised without a native addon. */
function createFakePty(): FakePtyHarness {
  const dataListeners = new Set<(data: string) => void>();
  const exitListeners = new Set<(event: { exitCode: number; signal?: number }) => void>();
  const spawnCalls: SpawnCall[] = [];
  // Like Windows node-pty, `pty.process` mirrors the `name` option passed to spawn().
  const state = { processName: 'fake-process' };

  const pty: IPty = {
    pid: 4321,
    cols: 80,
    rows: 24,
    get process(): string {
      return state.processName;
    },
    handleFlowControl: false,
    onData: (listener) => {
      dataListeners.add(listener);
      return {
        dispose: () => {
          dataListeners.delete(listener);
        },
      };
    },
    onExit: (listener) => {
      exitListeners.add(listener);
      return {
        dispose: () => {
          exitListeners.delete(listener);
        },
      };
    },
    resize: vi.fn(),
    clear: vi.fn(),
    write: vi.fn(),
    kill: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
  };

  const module: PtyModule = {
    spawn: (file, args, options) => {
      spawnCalls.push({ file, args: Array.isArray(args) ? [...args] : args, options });
      if (typeof options.name === 'string' && options.name.length > 0) {
        state.processName = options.name;
      }
      return pty;
    },
  };

  return {
    module,
    spawnCalls,
    emitData: (data: string): void => {
      for (const listener of [...dataListeners]) {
        listener(data);
      }
    },
    emitExit: (exitCode: number, signal?: number): void => {
      for (const listener of [...exitListeners]) {
        listener(signal === undefined ? { exitCode } : { exitCode, signal });
      }
    },
  };
}

function makeParams(overrides: Partial<CreateSessionParams> = {}): CreateSessionParams {
  return {
    workspaceId: 'ws-test',
    workspaceName: 'test-ws',
    cwd: os.tmpdir(),
    shell: process.platform === 'win32' ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' : '/bin/bash',
    cols: 80,
    rows: 24,
    ...overrides,
  };
}

function createSession(
  harness: FakePtyHarness,
  id: string,
  overrides: Partial<CreateSessionParams> = {},
  extra: Partial<ManagedSessionOptions> = {},
): ManagedSession {
  return new ManagedSession({
    id,
    params: makeParams(overrides),
    ptyModule: harness.module,
    ...extra,
  });
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  expect(predicate()).toBe(true);
}

const WIN_SHELL = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';

describe('ManagedSession shellIntegrationNonce', () => {
  it('echoes the shell integration nonce in getInfo() when provided', () => {
    const harness = createFakePty();
    const nonce = '0123456789abcdef0123456789abcdef';
    const session = createSession(harness, 'session-nonce', { shellIntegrationNonce: nonce });
    try {
      expect(session.getInfo().shellIntegrationNonce).toBe(nonce);
    } finally {
      session.dispose();
    }
  });

  it('omits shellIntegrationNonce from getInfo() when none was supplied', () => {
    const harness = createFakePty();
    const session = createSession(harness, 'session-no-nonce');
    try {
      expect(session.getInfo()).not.toHaveProperty('shellIntegrationNonce');
    } finally {
      session.dispose();
    }
  });

  it('ignores a blank shell integration nonce', () => {
    const harness = createFakePty();
    const session = createSession(harness, 'session-blank-nonce', { shellIntegrationNonce: '   ' });
    try {
      expect(session.getInfo()).not.toHaveProperty('shellIntegrationNonce');
    } finally {
      session.dispose();
    }
  });
});

describe('ManagedSession spawn options', () => {
  it.runIf(process.platform === 'win32')(
    'passes the shell basename (not xterm-256color) as the node-pty name on Windows',
    () => {
      const harness = createFakePty();
      const session = createSession(harness, 'session-win-name', { shell: WIN_SHELL });
      try {
        expect(harness.spawnCalls).toHaveLength(1);
        const call = harness.spawnCalls[0]!;
        expect(call.file).toBe(WIN_SHELL);
        expect(call.options.name).toBe('pwsh.exe');
        expect((call.options as IWindowsPtyForkOptions).useConpty).toBe(true);
      } finally {
        session.dispose();
      }
    },
  );

  it.runIf(process.platform !== 'win32')(
    'keeps the xterm-256color TERM name on Unix platforms',
    () => {
      const harness = createFakePty();
      const session = createSession(harness, 'session-unix-name', { shell: '/bin/bash' });
      try {
        expect(harness.spawnCalls).toHaveLength(1);
        expect(harness.spawnCalls[0]!.options.name).toBe('xterm-256color');
      } finally {
        session.dispose();
      }
    },
  );
});

describe('ManagedSession OSC 633 nonce verification', () => {
  it('ignores spoofed 633;E command lines and keeps processName on the shell', async () => {
    const harness = createFakePty();
    const session = createSession(harness, 'session-spoofed-nonce', {
      shell: WIN_SHELL,
      shellIntegrationNonce: 'abc',
    });
    try {
      harness.emitData('\x1b]633;E;rm -rf /;deadbeef\x07\x1b]633;C\x07');
      const spoofed = await session.attach('viewer', () => undefined);
      expect(spoofed.osc633.commandLine).toBeUndefined();
      expect(spoofed.osc633.inCommand).toBe(true);
      expect(session.getInfo().processName).toBe('pwsh.exe');

      harness.emitData('\x1b]633;E;python train.py;abc\x07');
      const trusted = await session.attach('viewer', () => undefined);
      expect(trusted.osc633.commandLine).toBe('python train.py');
      if (process.platform === 'win32') {
        expect(session.getInfo().processName).toBe('python');
      }
    } finally {
      session.dispose();
    }
  });
});

describe('ManagedSession resource initialization', () => {
  it('constructs xterm/serialize addon before spawn and disposes them when spawn throws', () => {
    const xtermDispose = vi.spyOn(Terminal.prototype, 'dispose');
    const addonDispose = vi.spyOn(SerializeAddon.prototype, 'dispose');
    const failingModule: PtyModule = {
      spawn: () => {
        throw new Error('spawn failed');
      },
    };
    try {
      expect(
        () =>
          new ManagedSession({
            id: 'session-spawn-fails',
            params: makeParams(),
            ptyModule: failingModule,
          }),
      ).toThrow('spawn failed');
      expect(xtermDispose).toHaveBeenCalledTimes(1);
      expect(addonDispose).toHaveBeenCalledTimes(1);
    } finally {
      xtermDispose.mockRestore();
      addonDispose.mockRestore();
    }
  });
});

describe('trimOversizedSnapshot', () => {
  it('returns the snapshot unchanged when within the byte budget', () => {
    const snapshot = 'short output\r\n';
    expect(trimOversizedSnapshot(snapshot, 1024)).toBe(snapshot);
  });

  it('trims from the front on a newline boundary and prepends the truncation notice', () => {
    const lines = Array.from(
      { length: 200 },
      (_value, index) => `line-${index}-${'x'.repeat(20)}\r\n`,
    );
    const snapshot = lines.join('');
    const trimmed = trimOversizedSnapshot(snapshot, 512);
    expect(Buffer.byteLength(trimmed, 'utf8')).toBeLessThanOrEqual(512);
    expect(trimmed.startsWith(TRUNCATED_SNAPSHOT_NOTICE)).toBe(true);
    expect(trimmed).toContain('line-199-');
    expect(trimmed).not.toContain('line-0-');
    const body = trimmed.slice(TRUNCATED_SNAPSHOT_NOTICE.length);
    expect(body.startsWith('line-')).toBe(true);
    expect(body.endsWith('\r\n')).toBe(true);
  });

  it('keeps the tail when there is no newline to cut on', () => {
    const snapshot = 'a'.repeat(500);
    const trimmed = trimOversizedSnapshot(snapshot, 200);
    expect(Buffer.byteLength(trimmed, 'utf8')).toBeLessThanOrEqual(200);
    expect(trimmed.startsWith(TRUNCATED_SNAPSHOT_NOTICE)).toBe(true);
    expect(trimmed.endsWith('a')).toBe(true);
  });
});

describe('ManagedSession processName (OSC 633 derived on Windows)', () => {
  it.runIf(process.platform === 'win32')(
    'tracks the idle shell, the running command and reverts to the shell after 633;D',
    async () => {
      const harness = createFakePty();
      const session = createSession(harness, 'session-win-osc', { shell: WIN_SHELL });
      try {
        // 1. Idle prompt: processName is the shell, never a busy foreground process.
        const idle = session.getInfo();
        expect(idle.processName).toBe('pwsh.exe');
        expect(isBusyForegroundProcess(idle.shell, idle.processName)).toBe(false);

        // 2. Background polling must keep reporting the idle shell (not "xterm-256color").
        await session.refreshProcessInfo();
        expect(session.getInfo().processName).toBe('pwsh.exe');

        // 3. Command starts: 633;E;command line + 633;C.
        harness.emitData('\x1b]633;E;python train.py;nonce-123\x07\x1b]633;C\x07');
        await waitUntil(() => session.getInfo().processName === 'python');
        expect(isBusyForegroundProcess(session.getInfo().shell, session.getInfo().processName)).toBe(
          true,
        );

        // 4. Polling while the command runs must NEVER clobber the OSC 633 command name
        //    with "xterm-256color" or the shell name.
        await session.refreshProcessInfo();
        expect(session.getInfo().processName).toBe('python');

        // 5. Command finishes (633;D): revert to the shell so confirmKillBusy is not fooled.
        harness.emitData('\x1b]633;D;0\x07');
        await waitUntil(() => session.getInfo().processName === 'pwsh.exe');
        const finished = session.getInfo();
        expect(finished.processName).toBe('pwsh.exe');
        expect(isBusyForegroundProcess(finished.shell, finished.processName)).toBe(false);
      } finally {
        session.dispose();
      }
    },
    10000,
  );

  it.runIf(process.platform === 'win32')(
    'extracts the executable name from quoted paths and PowerShell call operators',
    async () => {
      const harness = createFakePty();
      const session = createSession(harness, 'session-win-osc-quoted', {
        shell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      });
      try {
        harness.emitData('\x1b]633;E;& "C:\\Program Files\\Python311\\python.exe" train.py\x07\x1b]633;C\x07');
        await waitUntil(() => session.getInfo().processName === 'python.exe');
        expect(session.getInfo().processName).toBe('python.exe');

        harness.emitData('\x1b]633;D;0\x07');
        await waitUntil(() => session.getInfo().processName === 'powershell.exe');
        expect(session.getInfo().processName).toBe('powershell.exe');
      } finally {
        session.dispose();
      }
    },
    10000,
  );

  it.runIf(process.platform === 'win32')(
    'keeps the shell name when 633;C arrives without a command line and never reuses a stale one',
    async () => {
      const harness = createFakePty();
      const session = createSession(harness, 'session-win-osc-stale', { shell: WIN_SHELL });
      try {
        harness.emitData('\x1b]633;E;python train.py\x07\x1b]633;C\x07');
        await waitUntil(() => session.getInfo().processName === 'python');
        harness.emitData('\x1b]633;D;0\x07');
        await waitUntil(() => session.getInfo().processName === 'pwsh.exe');

        // A bare 633;C (no fresh 633;E) must report the shell, not the previous command.
        harness.emitData('\x1b]633;C\x07');
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 100);
        });
        expect(session.getInfo().processName).toBe('pwsh.exe');
      } finally {
        session.dispose();
      }
    },
    10000,
  );
});
