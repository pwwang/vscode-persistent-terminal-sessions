import cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, type TestContext } from 'vitest';
import { loadNodePty, type IPty, type PtyModule } from '../src/daemon/ptyLoader.js';
import {
  buildShellLaunch,
  generateNonce,
  stripShellIntegrationEnv,
  stripVolatileEnv,
  type ShellType,
} from '../src/extension/shellLaunch.js';

/**
 * LIVE shell integration test: spawns each shell that is available on this host through
 * node-pty using the exact launch plan produced by `buildShellLaunch` and asserts that
 * VS Code's real shell integration scripts emit OSC 633 A/B/C/D sequences.
 *
 * The VS Code scripts directory is discovered from (in order):
 *   1. `PTERM_SHELL_INTEGRATION_SCRIPTS` (explicit override; a Windows drive path is
 *      translated to /mnt/<drive>/ when running under WSL),
 *   2. `code --locate-shell-integration-path bash` (VS Code CLI on PATH / known installs),
 *   3. well-known install layouts (Linux, macOS, Windows incl. `<hash>/resources/app`).
 * When neither a shell nor the scripts can be found the test is skipped with a clear note.
 */

const SCRIPTS_REL = ['out', 'vs', 'workbench', 'contrib', 'terminal', 'common', 'scripts'];
const SCRIPT_MARKERS = ['shellIntegration.ps1', 'shellIntegration-bash.sh', 'shellIntegration-rc.zsh', 'shellIntegration.fish'];

function isScriptsDir(dir: string): boolean {
  try {
    return SCRIPT_MARKERS.every((file) => fs.existsSync(path.join(dir, file)));
  } catch {
    return false;
  }
}

function listInstallDirs(): string[] {
  const dirs: string[] = [];
  const push = (dir: string | undefined): void => {
    if (dir && dir.trim().length > 0 && !dirs.includes(dir)) {
      dirs.push(dir);
    }
  };
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA;
    if (local) {
      push(path.join(local, 'Programs', 'Microsoft VS Code'));
    }
    for (const drive of ['C', 'D', 'E', 'F']) {
      push(`${drive}:/Program Files/Microsoft VS Code`);
      push(`${drive}:/Program Files (x86)/Microsoft VS Code`);
      push(`${drive}:/Programs/Microsoft VS Code`);
    }
  } else if (process.platform === 'darwin') {
    push('/Applications/Visual Studio Code.app/Contents/Resources/app');
  } else {
    push('/usr/share/code/resources/app');
    push('/usr/lib/code');
    push('/opt/visual-studio-code/resources/app');
    // WSL: also look at VS Code installs on mounted Windows drives.
    for (const drive of ['c', 'd', 'e', 'f']) {
      push(`/mnt/${drive}/Programs/Microsoft VS Code`);
      push(`/mnt/${drive}/Program Files/Microsoft VS Code`);
    }
  }
  return dirs;
}

function scriptsDirsUnder(installDir: string): string[] {
  const found: string[] = [];
  found.push(path.join(installDir, ...SCRIPTS_REL));
  try {
    for (const entry of fs.readdirSync(installDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        found.push(path.join(installDir, entry.name, 'resources', 'app', ...SCRIPTS_REL));
      }
    }
  } catch {
    // Not a readable directory.
  }
  return found;
}

function translateDrivePath(candidate: string): string {
  if (process.platform !== 'win32' && /^[A-Za-z]:[\\/]/.test(candidate) && !fs.existsSync(candidate)) {
    return `/mnt/${candidate[0]?.toLowerCase() ?? 'c'}${candidate.slice(2).replace(/\\/g, '/')}`;
  }
  return candidate;
}

function findScriptsDir(): string | null {
  const override = process.env.PTERM_SHELL_INTEGRATION_SCRIPTS?.trim();
  if (override) {
    const dir = translateDrivePath(override);
    if (isScriptsDir(dir)) {
      return dir;
    }
  }

  const installDirs = listInstallDirs();
  const cliCandidates: string[] =
    process.platform === 'win32'
      ? ['code', ...installDirs.map((dir) => path.join(dir, 'bin', 'code.cmd'))]
      : ['code'];

  for (const cli of cliCandidates) {
    try {
      const locateArgs = ['--locate-shell-integration-path', 'bash'];
      // On Windows the CLI shim is a .cmd batch file, which needs a shell; pass one command
      // string (args array + shell:true is deprecated).
      const res =
        process.platform === 'win32'
          ? cp.spawnSync(`"${cli}" ${locateArgs.join(' ')}`, {
              encoding: 'utf8',
              timeout: 10000,
              windowsHide: true,
              shell: true,
            })
          : cp.spawnSync(cli, locateArgs, { encoding: 'utf8', timeout: 10000 });
      if (res.status === 0 && typeof res.stdout === 'string') {
        const lines = res.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
        const located = lines[lines.length - 1];
        if (located) {
          const dir = path.dirname(translateDrivePath(located));
          if (isScriptsDir(dir)) {
            return dir;
          }
        }
      }
    } catch {
      // CLI not available; try the next candidate.
    }
  }

  for (const installDir of installDirs) {
    for (const candidate of scriptsDirsUnder(installDir)) {
      if (isScriptsDir(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

interface ShellTarget {
  kind: ShellType;
  label: string;
  candidates: string[];
}

function shellTargets(): ShellTarget[] {
  if (process.platform === 'win32') {
    return [
      {
        kind: 'pwsh',
        label: 'pwsh',
        candidates: ['C:/Program Files/PowerShell/7/pwsh.exe', 'C:/Program Files/PowerShell/7-preview/pwsh.exe'],
      },
      {
        kind: 'powershell',
        label: 'Windows PowerShell',
        candidates: ['C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'],
      },
    ];
  }
  return [
    { kind: 'bash', label: 'bash', candidates: ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash'] },
    {
      kind: 'fish',
      label: 'fish',
      candidates: ['/usr/bin/fish', '/usr/local/bin/fish', '/opt/homebrew/bin/fish'],
    },
    {
      kind: 'zsh',
      label: 'zsh',
      candidates: [
        process.env.PTERM_ZSH_BIN ?? '',
        '/usr/bin/zsh',
        '/bin/zsh',
        '/usr/local/bin/zsh',
        '/opt/homebrew/bin/zsh',
      ].filter((candidate) => candidate.length > 0),
    },
  ];
}

const SCRIPTS_DIR = findScriptsDir();

let ptyModule: PtyModule | null = null;
let ptyLoadError = '';
try {
  ptyModule = loadNodePty();
} catch (err) {
  ptyLoadError = err instanceof Error ? err.message : String(err);
}

const activeProcs = new Set<IPty>();

afterAll(() => {
  // Safety net: never leak a shell process.
  for (const proc of activeProcs) {
    try {
      proc.kill();
    } catch {
      // Already gone.
    }
  }
  activeProcs.clear();
});

function escapedTail(text: string, max = 1800): string {
  const escaped = text.replace(/\x1b/g, '\\e').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
  return escaped.length <= max ? escaped : `...${escaped.slice(-max)}`;
}

interface LiveProbeResult {
  output: string;
  exitCode: number | undefined;
}

const OSC = '\u001b]633;';

function runLiveProbe(
  pty: PtyModule,
  shellPath: string,
  args: string[],
  env: Record<string, string>,
  eol: string,
  timeoutMs: number,
): Promise<LiveProbeResult> {
  return new Promise<LiveProbeResult>((resolve, reject) => {
    const proc = pty.spawn(shellPath, args, {
      name: 'xterm-256color',
      cols: 120,
      rows: 30,
      cwd: os.homedir(),
      env,
      ...(process.platform === 'win32' ? { useConpty: true } : {}),
    });
    activeProcs.add(proc);

    let output = '';
    let phase: 'waiting-for-prompt' | 'waiting-for-command' | 'exiting' = 'waiting-for-prompt';
    let settled = false;
    let exitKillTimer: ReturnType<typeof setTimeout> | undefined;

    const dataDisposable = proc.onData((data) => {
      output += data;
      if (phase === 'waiting-for-prompt' && output.includes(`${OSC}B`)) {
        // First prompt is ready (633;A + 633;B seen): run a trivial command to get 633;C/633;D.
        phase = 'waiting-for-command';
        try {
          proc.write(`echo PTERM_LIVE_PROBE${eol}`);
        } catch {
          // onExit/timeout below reports the failure.
        }
      } else if (phase === 'waiting-for-command' && output.includes(`${OSC}D`)) {
        phase = 'exiting';
        try {
          proc.write(`exit${eol}`);
        } catch {
          // Fall through to the kill timer.
        }
        exitKillTimer = setTimeout(() => {
          try {
            proc.kill();
          } catch {
            // Already gone.
          }
        }, 3000);
        exitKillTimer.unref?.();
      }
    });

    const timeout = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      activeProcs.delete(proc);
      try {
        proc.kill();
      } catch {
        // Already gone.
      }
      dataDisposable.dispose();
      reject(
        new Error(
          `Timed out after ${timeoutMs}ms waiting for shell integration (phase=${phase}). Captured output: ${escapedTail(output)}`,
        ),
      );
    }, timeoutMs);

    proc.onExit(({ exitCode }) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      if (exitKillTimer) {
        clearTimeout(exitKillTimer);
      }
      activeProcs.delete(proc);
      dataDisposable.dispose();
      resolve({ output, exitCode });
    });
  });
}

function hostEnv(): Record<string, string> {
  const collected: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') {
      collected[key] = value;
    }
  }
  // A fresh terminal must not inherit leaked shell-integration switches or daemon-only vars.
  return stripShellIntegrationEnv(stripVolatileEnv(collected));
}

async function runScenario(ctx: TestContext, target: ShellTarget): Promise<void> {
  if (!ptyModule) {
    ctx.skip(`native node-pty is unavailable on this host: ${ptyLoadError}`);
    return;
  }
  if (!SCRIPTS_DIR) {
    ctx.skip(
      'VS Code shell integration scripts not found (set PTERM_SHELL_INTEGRATION_SCRIPTS to <appRoot>/out/vs/workbench/contrib/terminal/common/scripts)',
    );
    return;
  }
  const shellPath = target.candidates.find((candidate) => fs.existsSync(candidate));
  if (!shellPath) {
    ctx.skip(
      `${target.label} is not installed (looked for: ${target.candidates.join(', ')})`,
    );
    return;
  }
  if (target.kind === 'zsh') {
    const rc = fs.readFileSync(path.join(SCRIPTS_DIR, 'shellIntegration-rc.zsh'), 'utf8');
    if (rc.includes('\r\n')) {
      ctx.skip(
        'shellIntegration-rc.zsh has CRLF line endings (Windows VS Code install read from WSL); zsh cannot source it',
      );
      return;
    }
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pterm-live-'));
  const nonce = generateNonce();
  const plan = buildShellLaunch({
    shellPath,
    platform: process.platform,
    scriptDir: SCRIPTS_DIR,
    nonce,
    tmpDir,
    userZdotdir: os.homedir(),
  });

  try {
    // The plan must have injected the integration (not silently degraded).
    expect(plan.shellType).toBe(target.kind);
    expect(plan.env.VSCODE_INJECTION).toBe('1');
    expect(plan.env.VSCODE_NONCE).toBe(nonce);
    expect(plan.env.TERM_PROGRAM).toBe('vscode');

    const env: Record<string, string> = { ...hostEnv(), ...plan.env };
    const eol = process.platform === 'win32' ? '\r' : '\n';
    const result = await runLiveProbe(ptyModule, plan.shellPath, plan.args, env, eol, 20000);
    const output = result.output;

    expect(output, `OSC 633;A (prompt start) missing.\nCaptured: ${escapedTail(output)}`).toContain(`${OSC}A`);
    expect(output, `OSC 633;B (prompt end) missing.\nCaptured: ${escapedTail(output)}`).toContain(`${OSC}B`);
    expect(output, `OSC 633;C (command executed) missing.\nCaptured: ${escapedTail(output)}`).toContain(`${OSC}C`);
    expect(output, `OSC 633;D (command finished) missing.\nCaptured: ${escapedTail(output)}`).toContain(`${OSC}D`);
    // The nonce carried in the 633;E sequence proves the script received VSCODE_NONCE.
    // fish's script keeps the nonce in a `set -l` local that goes out of scope when the
    // script is sourced from --init-command (VS Code's own fish injection does the same),
    // so fish reports the command line without a nonce.
    if (target.kind === 'fish') {
      expect(
        output,
        `OSC 633;E (command line) missing.\nCaptured: ${escapedTail(output)}`,
      ).toContain(`${OSC}E;`);
    } else {
      expect(output, `633;E nonce (${nonce}) missing.\nCaptured: ${escapedTail(output)}`).toContain(nonce);
    }
    expect(output).toContain('PTERM_LIVE_PROBE');
  } finally {
    for (const cleanupPath of plan.cleanupPaths ?? []) {
      fs.rmSync(cleanupPath, { recursive: true, force: true });
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

describe('live shell integration (real shells, real VS Code scripts)', () => {
  const targets = shellTargets();
  for (const target of targets) {
    it(
      `${target.label}: buildShellLaunch emits real OSC 633 A/B/C/D sequences`,
      async (ctx) => {
        await runScenario(ctx, target);
      },
      40000,
    );
  }
});
