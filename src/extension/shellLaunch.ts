import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Pure (no `vscode` import) construction of shell launch plans with VS Code shell
 * integration injected. The injection forms below were verified empirically against
 * the real scripts shipped in `<appRoot>/out/vs/workbench/contrib/terminal/common/scripts`
 * (see tests/shellIntegrationLive.test.ts):
 *
 *   pwsh / powershell : <shell> -NoLogo -NoExit -Command ". '<scripts>/shellIntegration.ps1'"
 *                       env VSCODE_INJECTION=1 VSCODE_NONCE=<32 hex> VSCODE_STABLE=1
 *                           VSCODE_A11Y_MODE=0 VSCODE_SHELL_ENV_REPORTING=VIRTUAL_ENV,HOME,SHELL,PWD
 *   bash              : <shell> --init-file <scripts>/shellIntegration-bash.sh
 *                       env VSCODE_INJECTION=1 (+ VSCODE_SHELL_LOGIN=1 for login shells;
 *                       a literal `-l`/`--login` flag BREAKS --init-file in bash, so the
 *                       script's own "imitate -l" env switch is used instead)
 *   zsh               : env ZDOTDIR=<temp dir with .zshrc that sets VSCODE_INJECTION=1,
 *                       USER_ZDOTDIR=<original> and sources shellIntegration-rc.zsh>,
 *                       USER_ZDOTDIR=<original $ZDOTDIR or $HOME>
 *   fish              : <shell> --init-command "source '<scripts>/shellIntegration.fish'"
 *                       env VSCODE_INJECTION=1 TERM_PROGRAM=vscode (the fish script exits
 *                       unless TERM_PROGRAM=vscode)
 */

export type ShellType = 'pwsh' | 'powershell' | 'bash' | 'zsh' | 'fish' | 'unknown';

export interface ShellLaunchInput {
  shellPath: string;
  shellArgs?: string[];
  platform: NodeJS.Platform;
  scriptDir: string;
  nonce: string;
  loginShell?: boolean;
  userZdotdir?: string;
  tmpDir?: string;
  extraEnv?: Record<string, string>;
  /**
   * Existence probe for the integration script file. Defaults to `fs.existsSync`;
   * injectable so launch plans can be unit-tested on any platform.
   */
  scriptExists?: (scriptPath: string) => boolean;
}

export interface ShellLaunchPlan {
  shellPath: string;
  args: string[];
  env: Record<string, string>;
  cleanupPaths?: string[];
  shellType: ShellType;
}

export interface ResolvedShell {
  shellPath: string;
  shellArgs: string[];
}

export interface ResolveDefaultShellOptions {
  /**
   * Existence probe used for well-known executable paths. Defaults to `fs.existsSync`;
   * injectable so shell resolution can be unit-tested on any platform.
   */
  exists?: (candidatePath: string) => boolean;
}

/** Script file names shipped by VS Code inside its shell integration scripts directory. */
export const SHELL_INTEGRATION_SCRIPTS: Readonly<Record<Exclude<ShellType, 'unknown'>, string>> = {
  pwsh: 'shellIntegration.ps1',
  powershell: 'shellIntegration.ps1',
  bash: 'shellIntegration-bash.sh',
  zsh: 'shellIntegration-rc.zsh',
  fish: 'shellIntegration.fish',
};

/**
 * Default comma-separated env vars reported by VS Code shell integration scripts.
 * Intentionally omits `PATH`: escaping multi-KB Windows `PATH` values through
 * `shellIntegration.ps1`'s `[regex]::Replace` scriptblock callback can trip a
 * PowerShell 7 `ForEach-Object` lookup error inside `Prompt` and degrade it to `PS>`.
 */
export const DEFAULT_SHELL_ENV_REPORTING = 'VIRTUAL_ENV,HOME,SHELL,PWD';

const VOLATILE_ENV_PREFIX = 'PERSISTENT_TERMINALS_';
const VOLATILE_ENV_KEYS: ReadonlySet<string> = new Set(['VSCODE_NONCE']);

/** 32 lowercase hex characters, used as the VS Code shell integration nonce. */
export function generateNonce(): string {
  return crypto.randomBytes(16).toString('hex');
}

/** Detects the shell family from an executable path (handles both `/` and `\` separators). */
export function detectShellType(shellPath: string): ShellType {
  const trimmed = shellPath.trim();
  if (trimmed.length === 0) {
    return 'unknown';
  }
  const segments = trimmed.split(/[\\/]/);
  const base = (segments[segments.length - 1] ?? '').toLowerCase();
  const name = base.replace(/\.(exe|cmd|bat)$/i, '');
  switch (name) {
    case 'pwsh':
    case 'pwsh-preview':
      return 'pwsh';
    case 'powershell':
      return 'powershell';
    case 'bash':
      return 'bash';
    case 'zsh':
      return 'zsh';
    case 'fish':
      return 'fish';
    default:
      return 'unknown';
  }
}

function joinForPlatform(platform: NodeJS.Platform, dir: string, file: string): string {
  return platform === 'win32' ? path.win32.join(dir, file) : path.posix.join(dir, file);
}

/** Quotes a value as a PowerShell single-quoted string literal. */
function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Quotes a value as a POSIX shell single-quoted string literal. */
function shQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * PowerShell switches that consume the rest of the command line (or run a script file),
 * making `-Command ". '<script>'"` injection impossible. When present we degrade instead
 * of mangling the user's arguments.
 */
const PS_CONFLICTING_ARGS: ReadonlySet<string> = new Set([
  '-command',
  '-c',
  '-file',
  '-f',
  '-encodedcommand',
  '-e',
  '-ec',
  '-configurationname',
  '-config',
]);

function hasConflictingPowerShellArgs(args: readonly string[]): boolean {
  return args.some((arg) => PS_CONFLICTING_ARGS.has(arg.trim().toLowerCase()));
}

function defaultBaseEnv(
  platform: NodeJS.Platform,
  extraEnv?: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = { ...(extraEnv ?? {}) };
  // Integration-critical variables win over anything the caller passed in `extraEnv`.
  env.TERM_PROGRAM = 'vscode';
  if (platform !== 'win32') {
    env.TERM = 'xterm-256color';
  }
  env.COLORTERM = 'truecolor';
  return env;
}

function writeZshZdotdir(
  platform: NodeJS.Platform,
  tmpDir: string,
  nonce: string,
  userZdotdir: string,
  rcScriptPath: string,
): string {
  const safeNonce = nonce.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12) || 'nonce';
  const zdotDir = path.join(tmpDir, `pterm-zdotdir-${safeNonce}`);
  fs.mkdirSync(zdotDir, { recursive: true, mode: 0o700 });
  const zshrcPath = joinForPlatform(platform, zdotDir, '.zshrc');
  // shellIntegration-rc.zsh sources `$USER_ZDOTDIR/.zshrc` itself when VSCODE_INJECTION=1,
  // so this generated file only has to set the env contract and source the integration.
  const content =
    [
      '# Generated by Persistent Terminal Sessions: temporary ZDOTDIR for VS Code shell integration.',
      'VSCODE_INJECTION=1',
      'export VSCODE_INJECTION',
      `USER_ZDOTDIR=${shQuote(userZdotdir)}`,
      'export USER_ZDOTDIR',
      `. ${shQuote(rcScriptPath)}`,
      '',
    ].join('\n');
  fs.writeFileSync(zshrcPath, content, { encoding: 'utf8', mode: 0o600 });
  return zdotDir;
}

/**
 * Builds the shell path / args / env for a new persistent session.
 * Degrades to the user's plain args + base env whenever shell integration cannot be
 * injected (empty/missing script dir, missing script file, unknown shell family or
 * user args that conflict with the injection flags).
 */
export function buildShellLaunch(input: ShellLaunchInput): ShellLaunchPlan {
  const shellType = detectShellType(input.shellPath);
  const userArgs = [...(input.shellArgs ?? [])];
  const baseEnv = defaultBaseEnv(input.platform, input.extraEnv);

  const degraded: ShellLaunchPlan = {
    shellPath: input.shellPath,
    args: userArgs,
    env: baseEnv,
    shellType,
  };

  if (shellType === 'unknown') {
    return degraded;
  }

  const scriptDir = input.scriptDir.trim();
  if (scriptDir.length === 0) {
    return degraded;
  }

  const scriptPath = joinForPlatform(input.platform, scriptDir, SHELL_INTEGRATION_SCRIPTS[shellType]);
  const scriptExists = input.scriptExists ?? ((candidate: string): boolean => fs.existsSync(candidate));
  if (!scriptExists(scriptPath)) {
    return degraded;
  }

  const env: Record<string, string> = {
    ...baseEnv,
    VSCODE_INJECTION: '1',
    VSCODE_NONCE: input.nonce,
    VSCODE_STABLE: '1',
    VSCODE_A11Y_MODE: '0',
    VSCODE_SHELL_ENV_REPORTING: DEFAULT_SHELL_ENV_REPORTING,
  };

  switch (shellType) {
    case 'pwsh':
    case 'powershell': {
      if (hasConflictingPowerShellArgs(userArgs)) {
        return degraded;
      }
      return {
        shellPath: input.shellPath,
        args: [...userArgs, '-NoLogo', '-NoExit', '-Command', `. ${psQuote(scriptPath)}`],
        env,
        shellType,
      };
    }

    case 'bash': {
      // NOTE: empirically a `-l`/`--login` flag makes bash ignore `--init-file`; the
      // script's documented `VSCODE_SHELL_LOGIN=1` switch is used to imitate a login shell.
      if (input.loginShell) {
        env.VSCODE_SHELL_LOGIN = '1';
      }
      return {
        shellPath: input.shellPath,
        args: ['--init-file', scriptPath, ...userArgs],
        env,
        shellType,
      };
    }

    case 'zsh': {
      const tmpDir = input.tmpDir?.trim() || os.tmpdir();
      const userZdotdir = input.userZdotdir?.trim() || os.homedir();
      const zdotDir = writeZshZdotdir(input.platform, tmpDir, input.nonce, userZdotdir, scriptPath);
      env.ZDOTDIR = zdotDir;
      env.USER_ZDOTDIR = userZdotdir;
      const args = [...userArgs];
      if (input.loginShell && !args.includes('-l')) {
        args.unshift('-l');
      }
      return {
        shellPath: input.shellPath,
        args,
        env,
        cleanupPaths: [zdotDir],
        shellType,
      };
    }

    case 'fish': {
      return {
        shellPath: input.shellPath,
        args: ['--init-command', `source ${shQuote(scriptPath)}`, ...userArgs],
        env,
        shellType,
      };
    }

    default:
      return degraded;
  }
}

function joinWindows(parts: string[]): string {
  return path.win32.join(...parts);
}

/**
 * Resolves the default shell for new sessions:
 *   - explicit `configured` path (persistentTerminals.shell) wins;
 *   - Windows: pwsh.exe (Program Files\PowerShell\7) -> powershell.exe -> ComSpec -> cmd.exe;
 *   - Unix: `$SHELL` -> /bin/bash -> /bin/sh.
 */
export function resolveDefaultShell(
  platform: NodeJS.Platform,
  env: Record<string, string | undefined>,
  configured?: string,
  options?: ResolveDefaultShellOptions,
): ResolvedShell {
  const explicit = configured?.trim();
  if (explicit) {
    return { shellPath: explicit, shellArgs: [] };
  }

  const exists = options?.exists ?? ((candidate: string): boolean => fs.existsSync(candidate));

  if (platform === 'win32') {
    const programFiles = env.ProgramFiles ?? env.PROGRAMFILES ?? env.ProgramW6432;
    if (programFiles && programFiles.trim().length > 0) {
      const pwshPath = joinWindows([programFiles.trim(), 'PowerShell', '7', 'pwsh.exe']);
      if (exists(pwshPath)) {
        return { shellPath: pwshPath, shellArgs: [] };
      }
    }

    const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir;
    if (systemRoot && systemRoot.trim().length > 0) {
      const powershellPath = joinWindows([
        systemRoot.trim(),
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      ]);
      if (exists(powershellPath)) {
        return { shellPath: powershellPath, shellArgs: [] };
      }
    }

    const comspec = env.ComSpec ?? env.COMSPEC;
    if (comspec && comspec.trim().length > 0) {
      return { shellPath: comspec.trim(), shellArgs: [] };
    }

    return { shellPath: 'cmd.exe', shellArgs: [] };
  }

  const fromEnv = env.SHELL?.trim();
  if (fromEnv && fromEnv.length > 0) {
    return { shellPath: fromEnv, shellArgs: [] };
  }

  if (exists('/bin/bash')) {
    return { shellPath: '/bin/bash', shellArgs: [] };
  }

  return { shellPath: '/bin/sh', shellArgs: [] };
}

/**
 * Removes variables that must not leak from one session's environment into the next:
 * everything prefixed `PERSISTENT_TERMINALS_`, `VSCODE_NONCE` and undefined values.
 */
export function stripVolatileEnv(env: Record<string, string | undefined>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      continue;
    }
    const upper = key.toUpperCase();
    if (upper.startsWith(VOLATILE_ENV_PREFIX) || VOLATILE_ENV_KEYS.has(upper)) {
      continue;
    }
    result[key] = value;
  }
  return result;
}

const SHELL_INTEGRATION_ENV_KEYS: ReadonlySet<string> = new Set([
  'VSCODE_INJECTION',
  'VSCODE_NONCE',
  'VSCODE_STABLE',
  'VSCODE_A11Y_MODE',
  'VSCODE_SHELL_ENV_REPORTING',
  'VSCODE_SHELL_LOGIN',
  'VSCODE_SHELL_INTEGRATION',
]);

/**
 * Removes shell-integration control variables that leaked in from an outer terminal's
 * environment (the bootstrap capture, or an extension host started from a VS Code
 * terminal), so the values produced by `buildShellLaunch` are the only ones a new shell
 * sees. `VSCODE_INJECTION=1`/`VSCODE_SHELL_LOGIN=1` leftovers would otherwise change
 * script behavior (e.g. make bash behave as a login shell).
 */
export function stripShellIntegrationEnv(env: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (SHELL_INTEGRATION_ENV_KEYS.has(key.toUpperCase())) {
      continue;
    }
    result[key] = value;
  }
  return result;
}
