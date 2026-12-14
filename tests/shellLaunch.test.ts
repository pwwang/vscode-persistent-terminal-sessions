import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_SHELL_ENV_REPORTING,
  buildShellLaunch,
  detectShellType,
  generateNonce,
  resolveDefaultShell,
  stripShellIntegrationEnv,
  stripVolatileEnv,
} from '../src/extension/shellLaunch.js';

const NONCE = '0123456789abcdef0123456789abcdef';

// Script paths in the plan-shape tests are hypothetical (e.g. Windows paths while running
// on Linux), so the existence probe is injected there; degradation tests use real fs paths.
const scriptAlwaysExists = (): boolean => true;

let fixtureRoot = '';
let scriptDir = '';
let emptyDir = '';
let partialDir = '';

beforeAll(() => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pterm-shell-launch-'));
  scriptDir = path.join(fixtureRoot, 'scripts');
  fs.mkdirSync(scriptDir, { recursive: true });
  for (const file of [
    'shellIntegration.ps1',
    'shellIntegration-bash.sh',
    'shellIntegration-rc.zsh',
    'shellIntegration.fish',
  ]) {
    fs.writeFileSync(path.join(scriptDir, file), '# fixture\n', 'utf8');
  }
  emptyDir = path.join(fixtureRoot, 'empty');
  fs.mkdirSync(emptyDir, { recursive: true });
  partialDir = path.join(fixtureRoot, 'partial');
  fs.mkdirSync(partialDir, { recursive: true });
  fs.writeFileSync(path.join(partialDir, 'shellIntegration.ps1'), '# fixture\n', 'utf8');
});

afterAll(() => {
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

describe('detectShellType', () => {
  it('detects shells from Windows and POSIX paths, with or without .exe', () => {
    expect(detectShellType('C:\\Program Files\\PowerShell\\7\\pwsh.exe')).toBe('pwsh');
    expect(detectShellType('/usr/local/bin/pwsh')).toBe('pwsh');
    expect(detectShellType('pwsh-preview.exe')).toBe('pwsh');
    expect(detectShellType('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')).toBe(
      'powershell',
    );
    expect(detectShellType('/bin/bash')).toBe('bash');
    expect(detectShellType('C:\\Program Files\\Git\\bin\\bash.exe')).toBe('bash');
    expect(detectShellType('/usr/bin/zsh')).toBe('zsh');
    expect(detectShellType('/usr/bin/fish')).toBe('fish');
    expect(detectShellType('C:\\Windows\\System32\\cmd.exe')).toBe('unknown');
    expect(detectShellType('/usr/bin/sh')).toBe('unknown');
    expect(detectShellType('')).toBe('unknown');
    expect(detectShellType('   ')).toBe('unknown');
  });
});

describe('generateNonce', () => {
  it('returns 32 lowercase hex characters and is unique per call', () => {
    const a = generateNonce();
    const b = generateNonce();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(b).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
  });
});

describe('buildShellLaunch — PowerShell (verified form)', () => {
  it('pwsh: -NoLogo -NoExit -Command ". \'<script>\'" with VS Code env contract', () => {
    const winScriptDir = 'C:\\Users\\dev\\vscode\\scripts';
    const plan = buildShellLaunch({
      shellPath: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      platform: 'win32',
      scriptDir: winScriptDir,
      nonce: NONCE,
      extraEnv: { VSCODE_IPC_HOOK_CLI: 'pipe-endpoint' },
      scriptExists: scriptAlwaysExists,
    });

    expect(plan.shellType).toBe('pwsh');
    expect(plan.shellPath).toBe('C:\\Program Files\\PowerShell\\7\\pwsh.exe');
    expect(plan.args).toEqual([
      '-NoLogo',
      '-NoExit',
      '-Command',
      `. '${winScriptDir}\\shellIntegration.ps1'`,
    ]);
    expect(plan.cleanupPaths).toBeUndefined();
    expect(plan.env).toMatchObject({
      VSCODE_INJECTION: '1',
      VSCODE_NONCE: NONCE,
      VSCODE_STABLE: '1',
      VSCODE_A11Y_MODE: '0',
      VSCODE_SHELL_ENV_REPORTING: DEFAULT_SHELL_ENV_REPORTING,
      TERM_PROGRAM: 'vscode',
      COLORTERM: 'truecolor',
      VSCODE_IPC_HOOK_CLI: 'pipe-endpoint',
    });
    // TERM is Unix-only.
    expect(plan.env.TERM).toBeUndefined();
  });

  it('powershell: same injection shape; user args are kept before the integration flags', () => {
    const plan = buildShellLaunch({
      shellPath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      shellArgs: ['-NoProfile'],
      platform: 'win32',
      scriptDir: 'C:\\scripts',
      nonce: NONCE,
      scriptExists: scriptAlwaysExists,
    });

    expect(plan.shellType).toBe('powershell');
    expect(plan.args).toEqual([
      '-NoProfile',
      '-NoLogo',
      '-NoExit',
      '-Command',
      ". 'C:\\scripts\\shellIntegration.ps1'",
    ]);
    expect(plan.env.VSCODE_INJECTION).toBe('1');
  });

  it('degrades when the user already passes a conflicting PowerShell command switch', () => {
    const plan = buildShellLaunch({
      shellPath: 'pwsh.exe',
      shellArgs: ['-Command', 'Write-Host hi'],
      platform: 'win32',
      scriptDir: 'C:\\scripts',
      nonce: NONCE,
      scriptExists: scriptAlwaysExists,
    });
    expect(plan.args).toEqual(['-Command', 'Write-Host hi']);
    expect(plan.env.VSCODE_INJECTION).toBeUndefined();
    expect(plan.env.VSCODE_NONCE).toBeUndefined();
    expect(plan.env.TERM_PROGRAM).toBe('vscode');
  });
});

describe('buildShellLaunch — bash (verified form)', () => {
  it('bash: --init-file <shellIntegration-bash.sh> with VSCODE_INJECTION=1 (no -l)', () => {
    const dir = '/opt/vscode/scripts';
    const plan = buildShellLaunch({
      shellPath: '/bin/bash',
      platform: 'linux',
      scriptDir: dir,
      nonce: NONCE,
      extraEnv: { VSCODE_IPC_HOOK_CLI: '/tmp/cli.sock' },
      scriptExists: scriptAlwaysExists,
    });

    expect(plan.shellType).toBe('bash');
    expect(plan.args).toEqual(['--init-file', `${dir}/shellIntegration-bash.sh`]);
    expect(plan.env).toMatchObject({
      VSCODE_INJECTION: '1',
      VSCODE_NONCE: NONCE,
      VSCODE_STABLE: '1',
      VSCODE_A11Y_MODE: '0',
      VSCODE_SHELL_ENV_REPORTING: DEFAULT_SHELL_ENV_REPORTING,
      TERM_PROGRAM: 'vscode',
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      VSCODE_IPC_HOOK_CLI: '/tmp/cli.sock',
    });
    expect(plan.env.VSCODE_SHELL_LOGIN).toBeUndefined();
    expect(plan.cleanupPaths).toBeUndefined();
  });

  it('bash login shells use VSCODE_SHELL_LOGIN=1 (a literal -l breaks --init-file)', () => {
    const plan = buildShellLaunch({
      shellPath: '/bin/bash',
      shellArgs: ['--noprofile'],
      loginShell: true,
      platform: 'linux',
      scriptDir: '/opt/vscode/scripts',
      nonce: NONCE,
      scriptExists: scriptAlwaysExists,
    });
    expect(plan.args).toEqual([
      '--init-file',
      '/opt/vscode/scripts/shellIntegration-bash.sh',
      '--noprofile',
    ]);
    expect(plan.args).not.toContain('-l');
    expect(plan.args).not.toContain('--login');
    expect(plan.env.VSCODE_SHELL_LOGIN).toBe('1');
  });
});

describe('buildShellLaunch — zsh (verified form)', () => {
  it('writes a temp ZDOTDIR/.zshrc that sets VSCODE_INJECTION, USER_ZDOTDIR and sources rc.zsh', () => {
    const tmpDir = fs.mkdtempSync(path.join(fixtureRoot, 'zsh-tmp-'));
    const plan = buildShellLaunch({
      shellPath: '/usr/bin/zsh',
      platform: 'linux',
      scriptDir,
      nonce: NONCE,
      tmpDir,
      userZdotdir: '/home/alice',
      scriptExists: scriptAlwaysExists,
    });

    expect(plan.shellType).toBe('zsh');
    expect(plan.args).toEqual([]);
    expect(plan.cleanupPaths).toHaveLength(1);
    const zdotDir = plan.cleanupPaths?.[0] ?? '';
    expect(zdotDir).toBe(path.join(tmpDir, `pterm-zdotdir-${NONCE.slice(0, 12)}`));
    expect(plan.env.ZDOTDIR).toBe(zdotDir);
    expect(plan.env.USER_ZDOTDIR).toBe('/home/alice');
    expect(plan.env.VSCODE_INJECTION).toBe('1');
    expect(plan.env.VSCODE_NONCE).toBe(NONCE);

    const zshrc = fs.readFileSync(path.join(zdotDir, '.zshrc'), 'utf8');
    expect(zshrc).toContain('VSCODE_INJECTION=1');
    expect(zshrc).toContain("USER_ZDOTDIR='/home/alice'");
    // platform 'linux' uses posix path joining for the sourced script.
    expect(zshrc).toContain(`. '${path.posix.join(scriptDir, 'shellIntegration-rc.zsh')}'`);
    expect(fs.existsSync(path.join(zdotDir, '.zshrc'))).toBe(true);
  });

  it('shell-quotes the user zdotdir and adds -l for login shells', () => {
    const tmpDir = fs.mkdtempSync(path.join(fixtureRoot, 'zsh-tmp-'));
    const plan = buildShellLaunch({
      shellPath: '/bin/zsh',
      platform: 'darwin',
      scriptDir,
      nonce: NONCE,
      tmpDir,
      userZdotdir: "/Users/o'brien/My Config",
      loginShell: true,
      scriptExists: scriptAlwaysExists,
    });
    expect(plan.args).toEqual(['-l']);
    const zdotDir = plan.cleanupPaths?.[0] ?? '';
    const zshrc = fs.readFileSync(path.join(zdotDir, '.zshrc'), 'utf8');
    expect(zshrc).toContain(`USER_ZDOTDIR='/Users/o'\\''brien/My Config'`);
  });
});

describe('buildShellLaunch — fish (verified form)', () => {
  it('fish: --init-command "source \'<shellIntegration.fish>\'" with TERM_PROGRAM=vscode', () => {
    const plan = buildShellLaunch({
      shellPath: '/usr/bin/fish',
      platform: 'linux',
      scriptDir: '/opt/vscode/scripts',
      nonce: NONCE,
      extraEnv: { TERM_PROGRAM: 'xterm' },
      scriptExists: scriptAlwaysExists,
    });

    expect(plan.shellType).toBe('fish');
    expect(plan.args).toEqual([
      '--init-command',
      "source '/opt/vscode/scripts/shellIntegration.fish'",
    ]);
    expect(plan.env.VSCODE_INJECTION).toBe('1');
    // The fish script hard-requires TERM_PROGRAM=vscode (it exits otherwise), so the
    // integration value must win over extraEnv.
    expect(plan.env.TERM_PROGRAM).toBe('vscode');
    expect(plan.env.TERM).toBe('xterm-256color');
  });
});

describe('buildShellLaunch — degradation', () => {
  const baseInput = {
    shellPath: '/bin/bash',
    shellArgs: ['--norc'],
    platform: 'linux' as const,
    nonce: NONCE,
    extraEnv: { FOO: 'bar' },
  };

  it('unknown shells pass through with the base env only', () => {
    const plan = buildShellLaunch({ ...baseInput, shellPath: 'C:\\Windows\\System32\\cmd.exe', platform: 'win32', scriptDir });
    expect(plan.shellType).toBe('unknown');
    expect(plan.args).toEqual(['--norc']);
    expect(plan.env.VSCODE_INJECTION).toBeUndefined();
    expect(plan.env.VSCODE_NONCE).toBeUndefined();
    expect(plan.env.TERM_PROGRAM).toBe('vscode');
    expect(plan.env.COLORTERM).toBe('truecolor');
    expect(plan.env.FOO).toBe('bar');
    expect(plan.env.TERM).toBeUndefined();
  });

  it('empty scriptDir degrades to the user args and base env', () => {
    const plan = buildShellLaunch({ ...baseInput, scriptDir: '' });
    expect(plan.args).toEqual(['--norc']);
    expect(plan.env).toEqual({
      FOO: 'bar',
      TERM_PROGRAM: 'vscode',
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
    });
    expect(plan.cleanupPaths).toBeUndefined();
  });

  it('missing script dir degrades gracefully', () => {
    const plan = buildShellLaunch({ ...baseInput, scriptDir: path.join(fixtureRoot, 'does-not-exist') });
    expect(plan.args).toEqual(['--norc']);
    expect(plan.env.VSCODE_INJECTION).toBeUndefined();
  });

  it('a script dir lacking the shell-specific script degrades gracefully', () => {
    const bashPlan = buildShellLaunch({ ...baseInput, scriptDir: partialDir });
    expect(bashPlan.args).toEqual(['--norc']);
    expect(bashPlan.env.VSCODE_INJECTION).toBeUndefined();

    const emptyPlan = buildShellLaunch({ ...baseInput, scriptDir: emptyDir });
    expect(emptyPlan.args).toEqual(['--norc']);

    // The probe is per-shell-script: a dir with only shellIntegration.ps1 still injects pwsh.
    const pwshPlan = buildShellLaunch({
      shellPath: 'pwsh.exe',
      shellArgs: [],
      platform: 'win32',
      scriptDir: partialDir,
      tmpDir: emptyDir,
      nonce: NONCE,
      scriptExists: (candidate) => candidate.endsWith('shellIntegration.ps1'),
    });
    expect(pwshPlan.args).toEqual([
      '-NoLogo',
      '-NoExit',
      '-Command',
      `. '${path.win32.join(partialDir, 'shellIntegration.ps1')}'`,
    ]);
  });
});

describe('resolveDefaultShell', () => {
  const always = (): boolean => true;
  const never = (): boolean => false;

  it('honors an explicit configured shell on every platform', () => {
    expect(
      resolveDefaultShell('linux', { SHELL: '/bin/zsh' }, '/usr/local/bin/fish', { exists: always }),
    ).toEqual({ shellPath: '/usr/local/bin/fish', shellArgs: [] });
    expect(resolveDefaultShell('win32', {}, '  D:\\bin\\pwsh.exe  ', { exists: never })).toEqual({
      shellPath: 'D:\\bin\\pwsh.exe',
      shellArgs: [],
    });
  });

  it('win32 prefers pwsh.exe in Program Files/PowerShell/7', () => {
    const env = { ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\System32\\cmd.exe' };
    const result = resolveDefaultShell('win32', env, undefined, { exists: always });
    expect(result).toEqual({
      shellPath: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      shellArgs: [],
    });
  });

  it('win32 falls back to powershell.exe when pwsh is not installed', () => {
    const env = { ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\System32\\cmd.exe' };
    const exists = (candidate: string): boolean => candidate.toLowerCase().endsWith('powershell.exe');
    expect(resolveDefaultShell('win32', env, undefined, { exists })).toEqual({
      shellPath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      shellArgs: [],
    });
  });

  it('win32 falls back to ComSpec, then cmd.exe', () => {
    const env = { ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\System32\\cmd.exe' };
    expect(resolveDefaultShell('win32', env, undefined, { exists: never })).toEqual({
      shellPath: 'C:\\Windows\\System32\\cmd.exe',
      shellArgs: [],
    });
    expect(resolveDefaultShell('win32', {}, undefined, { exists: never })).toEqual({
      shellPath: 'cmd.exe',
      shellArgs: [],
    });
  });

  it('unix uses $SHELL when set', () => {
    expect(resolveDefaultShell('darwin', { SHELL: '/bin/zsh' }, undefined, { exists: never })).toEqual({
      shellPath: '/bin/zsh',
      shellArgs: [],
    });
    expect(resolveDefaultShell('linux', { SHELL: '/usr/bin/fish' }, undefined, { exists: never })).toEqual({
      shellPath: '/usr/bin/fish',
      shellArgs: [],
    });
  });

  it('unix falls back to /bin/bash, then /bin/sh', () => {
    expect(resolveDefaultShell('linux', {}, undefined, { exists: (c) => c === '/bin/bash' })).toEqual({
      shellPath: '/bin/bash',
      shellArgs: [],
    });
    expect(resolveDefaultShell('linux', { SHELL: '   ' }, undefined, { exists: never })).toEqual({
      shellPath: '/bin/sh',
      shellArgs: [],
    });
  });
});

describe('stripVolatileEnv', () => {
  it('drops PERSISTENT_TERMINALS_*, VSCODE_NONCE and undefined values but keeps everything else', () => {
    const result = stripVolatileEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/home/alice',
      PERSISTENT_TERMINALS_SESSION_ID: 'abc',
      PERSISTENT_TERMINALS_INSTANCE_ID: 'default',
      persistent_terminals_lowercase: 'x',
      VSCODE_NONCE: 'deadbeef',
      VSCODE_INJECTION: '1',
      TERM_PROGRAM: 'vscode',
      SSH_AUTH_SOCK: undefined,
      EMPTY: '',
    });

    expect(result).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/home/alice',
      VSCODE_INJECTION: '1',
      TERM_PROGRAM: 'vscode',
      EMPTY: '',
    });
    expect('VSCODE_NONCE' in result).toBe(false);
    expect('PERSISTENT_TERMINALS_SESSION_ID' in result).toBe(false);
    expect('SSH_AUTH_SOCK' in result).toBe(false);
  });
});

describe('stripShellIntegrationEnv', () => {
  it('removes leaked shell integration control variables only', () => {
    const result = stripShellIntegrationEnv({
      PATH: '/usr/bin',
      VSCODE_INJECTION: '1',
      VSCODE_NONCE: 'n',
      VSCODE_STABLE: '1',
      VSCODE_A11Y_MODE: '0',
      VSCODE_SHELL_ENV_REPORTING: 'PATH',
      VSCODE_SHELL_LOGIN: '1',
      VSCODE_SHELL_INTEGRATION: '1',
      VSCODE_IPC_HOOK_CLI: '/tmp/cli.sock',
      TERM_PROGRAM: 'vscode',
    });
    expect(result).toEqual({
      PATH: '/usr/bin',
      VSCODE_IPC_HOOK_CLI: '/tmp/cli.sock',
      TERM_PROGRAM: 'vscode',
    });
  });
});
