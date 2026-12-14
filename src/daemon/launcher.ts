import cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { probeEndpoint } from '../common/ipc.js';
import {
  ensureRuntimeDir,
  getDaemonEndpoint,
  getDaemonLogPath,
  resolveInstanceId,
  type PathContext,
} from '../common/paths.js';
import type { PlatformSpawnStrategy } from '../common/types.js';
import { VSCODE_APP_ROOT_ENV_KEY } from './ptyLoader.js';

const INSTANCE_ENV_KEY = 'PERSISTENT_TERMINALS_INSTANCE_ID';
const DEFAULT_ENSURE_TIMEOUT_MS = 6000;
const DEFAULT_LOG_TAIL_BYTES = 8192;

export interface LaunchDaemonOptions {
  daemonScriptPath: string;
  pathCtx?: PathContext;
  vscodeAppRoot?: string;
  linuxSpawnStrategy?: PlatformSpawnStrategy;
  timeoutMs?: number;
  onNeedLinger?: () => Promise<boolean>;
  nodeExecPath?: string;
  logger?: (msg: string) => void;
}

export interface ResolvedNodeExecutable {
  command: string;
  extraEnv: Record<string, string>;
}

export interface ResolveNodeTestOverrides {
  platform?: NodeJS.Platform;
  execPath?: string;
  findSystemNode?: () => string | null;
}

const inflightLaunches = new Map<string, Promise<string>>();

function isNodeBinary(execPath: string): boolean {
  const base = execPath.includes('\\')
    ? path.win32.basename(execPath).toLowerCase()
    : path.posix.basename(execPath).toLowerCase();
  return base === 'node' || base === 'node.exe';
}

function findWindowsSystemNode(): string | null {
  try {
    const res = cp.spawnSync('where.exe', ['node'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
    });
    if (res.status !== 0 || !res.stdout) {
      return null;
    }
    const lines = res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    for (const candidate of lines) {
      if (isNodeBinary(candidate) && fs.existsSync(candidate)) {
        return candidate;
      }
    }
  } catch {
    // Fall back to Electron binary with ELECTRON_RUN_AS_NODE=1.
  }
  return null;
}

export function resolveNodeExecutable(
  preferred?: string,
  overrides?: ResolveNodeTestOverrides,
): ResolvedNodeExecutable {
  const platform = overrides?.platform ?? process.platform;
  const currentExec = overrides?.execPath ?? process.execPath;
  const trimmedPreferred = preferred?.trim();

  if (platform === 'win32') {
    if (trimmedPreferred) {
      if (isNodeBinary(trimmedPreferred)) {
        return { command: trimmedPreferred, extraEnv: {} };
      }
      return {
        command: trimmedPreferred,
        extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
      };
    }

    if (isNodeBinary(currentExec)) {
      return { command: currentExec, extraEnv: {} };
    }

    const systemNode = (overrides?.findSystemNode ?? findWindowsSystemNode)();
    if (systemNode) {
      return { command: systemNode, extraEnv: {} };
    }

    return {
      command: currentExec,
      extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
    };
  }

  const candidate = trimmedPreferred || currentExec;
  if (isNodeBinary(candidate)) {
    return { command: candidate, extraEnv: {} };
  }
  return {
    command: candidate,
    extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
  };
}

function execCommand(
  command: string,
  args: string[],
  timeoutMs = 3000,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    cp.execFile(
      command,
      args,
      { timeout: timeoutMs, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ status: 0, stdout: stdout ?? '', stderr: stderr ?? '' });
          return;
        }
        const code =
          typeof (err as cp.ExecFileException).code === 'number'
            ? ((err as cp.ExecFileException).code as number)
            : 1;
        resolve({ status: code, stdout: stdout ?? '', stderr: stderr ?? '' });
      },
    );
  });
}

function currentUnixUsername(): string {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USER ?? '';
  }
}

export async function userSystemdAvailable(): Promise<boolean> {
  if (process.platform !== 'linux') {
    return false;
  }
  const res = await execCommand('systemctl', ['--user', 'show-environment'], 2000);
  return res.status === 0;
}

export async function userSystemdLingering(username?: string): Promise<boolean> {
  if (process.platform !== 'linux') {
    return false;
  }
  const user = username?.trim() || currentUnixUsername();
  if (!user) {
    return false;
  }

  const res = await execCommand(
    'loginctl',
    ['show-user', user, '-p', 'Linger', '--value'],
    2000,
  );
  if (res.status === 0) {
    const val = res.stdout.trim().toLowerCase();
    if (val === 'yes') {
      return true;
    }
    if (val === 'no') {
      return false;
    }
  }

  return fs.existsSync(`/var/lib/systemd/linger/${user}`);
}

function parseKillUserProcessesFromConfig(content: string): boolean | null {
  let result: boolean | null = null;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#') || line.startsWith(';')) {
      continue;
    }
    const match = /^KillUserProcesses\s*=\s*(.+)$/i.exec(line);
    if (match?.[1]) {
      const val = match[1].trim().toLowerCase();
      if (val === 'yes' || val === 'true' || val === '1') {
        result = true;
      } else if (val === 'no' || val === 'false' || val === '0') {
        result = false;
      }
    }
  }
  return result;
}

export async function killUserProcessesEnabled(): Promise<boolean | null> {
  if (process.platform !== 'linux') {
    return null;
  }

  const user = currentUnixUsername();
  if (user) {
    const res = await execCommand(
      'loginctl',
      ['show-user', user, '-p', 'KillUserProcesses', '--value'],
      2000,
    );
    if (res.status === 0) {
      const val = res.stdout.trim().toLowerCase();
      if (val === 'yes') {
        return true;
      }
      if (val === 'no') {
        return false;
      }
    }
  }

  let verdict: boolean | null = null;
  const confFiles: string[] = ['/etc/systemd/logind.conf'];
  try {
    const dropInDir = '/etc/systemd/logind.conf.d';
    if (fs.existsSync(dropInDir)) {
      const entries = fs
        .readdirSync(dropInDir)
        .filter((name) => name.endsWith('.conf'))
        .sort();
      for (const entry of entries) {
        confFiles.push(path.posix.join(dropInDir, entry));
      }
    }
  } catch {
    // Ignore unreadable drop-in directory.
  }

  for (const file of confFiles) {
    try {
      const text = fs.readFileSync(file, 'utf8');
      const parsed = parseKillUserProcessesFromConfig(text);
      if (parsed !== null) {
        verdict = parsed;
      }
    } catch {
      // Ignore missing or unreadable files.
    }
  }

  return verdict;
}

export async function enableLingering(username?: string): Promise<boolean> {
  if (process.platform !== 'linux') {
    return false;
  }
  const user = username?.trim() || currentUnixUsername();
  if (!user) {
    return false;
  }
  const res = await execCommand('loginctl', ['enable-linger', user], 3000);
  return res.status === 0;
}

function buildDaemonEnv(
  options: LaunchDaemonOptions,
  extraEnv: Record<string, string>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(options.pathCtx?.env ?? {}),
    ...extraEnv,
  };

  env[INSTANCE_ENV_KEY] = resolveInstanceId(options.pathCtx);

  if (options.vscodeAppRoot && options.vscodeAppRoot.trim().length > 0) {
    env[VSCODE_APP_ROOT_ENV_KEY] = options.vscodeAppRoot.trim();
  }

  return env;
}

function spawnWindowsDetached(
  command: string,
  daemonScriptPath: string,
  logPath: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const logFd = fs.openSync(logPath, 'a');
    let fdClosed = false;
    const closeFd = (): void => {
      if (!fdClosed) {
        fdClosed = true;
        try {
          fs.closeSync(logFd);
        } catch {
          // Best effort.
        }
      }
    };

    try {
      const child = cp.spawn(command, [daemonScriptPath], {
        detached: true,
        windowsHide: true,
        stdio: ['ignore', logFd, logFd],
        env,
      });

      const onError = (err: Error): void => {
        child.removeListener('spawn', onSpawn);
        closeFd();
        reject(err);
      };
      const onSpawn = (): void => {
        child.removeListener('error', onError);
        child.unref();
        closeFd();
        resolve();
      };

      child.once('error', onError);
      child.once('spawn', onSpawn);
    } catch (err) {
      closeFd();
      reject(err);
    }
  });
}

function spawnDoubleFork(
  command: string,
  daemonScriptPath: string,
  logPath: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const trampoline = [
    'const cp = require("node:child_process");',
    'const fs = require("node:fs");',
    'const [cmd, script, logFile] = process.argv.slice(1);',
    'const fd = fs.openSync(logFile, "a");',
    'try {',
    '  const child = cp.spawn(cmd, [script], { detached: true, stdio: ["ignore", fd, fd], env: process.env });',
    '  child.unref();',
    '} finally {',
    '  fs.closeSync(fd);',
    '}',
  ].join(' ');

  return new Promise<void>((resolve, reject) => {
    const child = cp.spawn(
      command,
      ['-e', trampoline, command, daemonScriptPath, logPath],
      {
        stdio: 'ignore',
        env,
      },
    );

    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(`Double-fork trampoline exited with code ${code ?? 'null'}`),
        );
      }
    });
  });
}

async function spawnViaSystemdRun(
  command: string,
  daemonScriptPath: string,
  inst: string,
  env: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; stderr: string }> {
  const unitName = `pterm-daemon-${inst}`;
  const args: string[] = ['--user', `--unit=${unitName}`, '--collect'];

  const forwardedKeys = [
    INSTANCE_ENV_KEY,
    VSCODE_APP_ROOT_ENV_KEY,
    'ELECTRON_RUN_AS_NODE',
    'XDG_RUNTIME_DIR',
    'HOME',
    'PATH',
  ];
  for (const key of forwardedKeys) {
    const val = env[key];
    if (val !== undefined && val.length > 0) {
      args.push(`--setenv=${key}=${val}`);
    }
  }

  args.push('--', command, daemonScriptPath);

  const res = await execCommand('systemd-run', args, 5000);
  return { ok: res.status === 0, stderr: res.stderr.trim() };
}

export async function spawnDaemonDetached(
  options: LaunchDaemonOptions,
): Promise<void> {
  ensureRuntimeDir(options.pathCtx);
  const logPath = getDaemonLogPath(options.pathCtx);
  const inst = resolveInstanceId(options.pathCtx);
  const { command, extraEnv } = resolveNodeExecutable(options.nodeExecPath);
  const env = buildDaemonEnv(options, extraEnv);

  if (process.platform === 'win32') {
    options.logger?.(
      `Spawning daemon detached on Windows via ${command} (${options.daemonScriptPath})`,
    );
    await spawnWindowsDetached(command, options.daemonScriptPath, logPath, env);
    return;
  }

  if (process.platform === 'linux') {
    const strategy: PlatformSpawnStrategy = options.linuxSpawnStrategy ?? 'auto';
    let useSystemd = false;

    if (strategy === 'systemd-run') {
      if (await userSystemdAvailable()) {
        let lingering = await userSystemdLingering();
        if (!lingering && options.onNeedLinger) {
          const approved = await options.onNeedLinger();
          if (approved) {
            lingering = await enableLingering();
          }
        }
        useSystemd = true;
      }
    } else if (strategy === 'auto') {
      const systemdOk = await userSystemdAvailable();
      const killUserProcs = systemdOk ? await killUserProcessesEnabled() : null;
      if (systemdOk && killUserProcs === true) {
        let lingering = await userSystemdLingering();
        if (!lingering && options.onNeedLinger) {
          const approved = await options.onNeedLinger();
          if (approved) {
            lingering = await enableLingering();
          }
        }
        useSystemd = lingering;
      }
    }

    if (useSystemd) {
      options.logger?.(
        `Spawning daemon on Linux via systemd-run --user (unit=pterm-daemon-${inst})`,
      );
      const res = await spawnViaSystemdRun(
        command,
        options.daemonScriptPath,
        inst,
        env,
      );
      if (res.ok) {
        return;
      }
      options.logger?.(
        `systemd-run failed (${res.stderr}), falling back to double-fork`,
      );
      if (strategy === 'systemd-run') {
        throw new Error(`systemd-run failed: ${res.stderr}`);
      }
    }

    options.logger?.(
      `Spawning daemon on Linux via double-fork (${command} ${options.daemonScriptPath})`,
    );
    await spawnDoubleFork(command, options.daemonScriptPath, logPath, env);
    return;
  }

  options.logger?.(
    `Spawning daemon on ${process.platform} via double-fork (${command} ${options.daemonScriptPath})`,
  );
  await spawnDoubleFork(command, options.daemonScriptPath, logPath, env);
}

export function readDaemonLogTail(
  pathCtx?: PathContext,
  maxBytes = DEFAULT_LOG_TAIL_BYTES,
): string {
  const logPath = getDaemonLogPath(pathCtx);
  let fd: number | undefined;
  try {
    fd = fs.openSync(logPath, 'r');
    const stat = fs.fstatSync(fd);
    if (stat.size <= 0) {
      return '';
    }
    const readSize = Math.min(stat.size, Math.max(1, maxBytes));
    const startOffset = stat.size - readSize;
    const buffer = Buffer.allocUnsafe(readSize);
    const bytesRead = fs.readSync(fd, buffer, 0, readSize, startOffset);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export async function ensureDaemonRunning(
  options: LaunchDaemonOptions,
): Promise<string> {
  const endpoint = getDaemonEndpoint(options.pathCtx);

  if (await probeEndpoint(endpoint, 500)) {
    return endpoint;
  }

  const existing = inflightLaunches.get(endpoint);
  if (existing) {
    return existing;
  }

  const launchPromise = (async (): Promise<string> => {
    if (await probeEndpoint(endpoint, 500)) {
      return endpoint;
    }

    await spawnDaemonDetached(options);

    const timeoutMs = options.timeoutMs ?? DEFAULT_ENSURE_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    let backoffMs = 50;

    while (Date.now() < deadline) {
      if (await probeEndpoint(endpoint, 300)) {
        return endpoint;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        break;
      }
      await delay(Math.min(backoffMs, remaining));
      backoffMs = Math.min(200, backoffMs + 50);
    }

    const tail = readDaemonLogTail(options.pathCtx);
    const tailSection = tail.trim().length > 0 ? `\n--- daemon.log tail ---\n${tail}` : '';
    throw new Error(
      `Timed out after ${timeoutMs}ms waiting for persistent-terminals daemon on ${endpoint}${tailSection}`,
    );
  })();

  inflightLaunches.set(endpoint, launchPromise);
  try {
    return await launchPromise;
  } finally {
    if (inflightLaunches.get(endpoint) === launchPromise) {
      inflightLaunches.delete(endpoint);
    }
  }
}
