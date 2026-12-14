import fs from 'node:fs';
import path from 'node:path';

export interface LinuxProcStat {
  comm: string;
  tpgid: number;
}

export interface ProcessInspection {
  processName?: string;
  cwd?: string;
}

/**
 * Parses `/proc/<pid>/stat` text to extract `comm` (field 2, enclosed in parentheses,
 * which may itself contain spaces and parentheses) and `tpgid` (field 8, the
 * foreground process group ID of the controlling terminal).
 */
export function parseLinuxProcStat(statText: string): LinuxProcStat | null {
  const openIdx = statText.indexOf('(');
  const closeIdx = statText.lastIndexOf(')');
  if (openIdx === -1 || closeIdx <= openIdx) {
    return null;
  }

  const comm = statText.slice(openIdx + 1, closeIdx);
  const rest = statText.slice(closeIdx + 1).trim();
  if (rest.length === 0) {
    return null;
  }

  // Fields after `(comm)` start at field 3:
  // [0]=state(3), [1]=ppid(4), [2]=pgrp(5), [3]=session(6), [4]=tty_nr(7), [5]=tpgid(8)
  const fields = rest.split(/\s+/);
  const tpgidRaw = fields[5];
  if (tpgidRaw === undefined) {
    return null;
  }

  const tpgid = Number.parseInt(tpgidRaw, 10);
  if (!Number.isFinite(tpgid) || Number.isNaN(tpgid)) {
    return null;
  }

  return { comm, tpgid };
}

function cleanProcessName(raw?: string): string | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const base = trimmed.includes('\\')
    ? path.win32.basename(trimmed)
    : trimmed.includes('/')
      ? path.posix.basename(trimmed)
      : trimmed;
  const cleaned = base.trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * On Windows `node-pty` exposes `options.name` verbatim as `pty.process`; if a terminal
 * type placeholder (`xterm-256color`, `xterm`) ever reaches it, it must not be reported
 * as the foreground process name.
 */
function isWindowsTermPlaceholder(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return lower === 'xterm-256color' || lower === 'xterm';
}

/** Splits a shell command line into tokens, honouring single/double quotes. */
function tokenizeCommandLine(commandLine: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '"' | "'" | undefined;

  const pushCurrent = (): void => {
    if (inToken) {
      tokens.push(current);
      current = '';
      inToken = false;
    }
  };

  for (let index = 0; index < commandLine.length; index += 1) {
    const ch = commandLine[index] ?? '';
    if (quote !== undefined) {
      if (ch === quote) {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === ';' || /\s/.test(ch)) {
      pushCurrent();
      continue;
    }
    current += ch;
    inToken = true;
  }
  pushCurrent();
  return tokens;
}

/** `FOO=bar` (bash) or `$env:FOO=bar` (PowerShell) leading environment assignments. */
const ENV_ASSIGNMENT_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*|\$env:[A-Za-z_][A-Za-z0-9_]*)=/i;

/** Pure shell control-operator tokens (`&&`, `|`, `||`, `&`, ...) that are not commands. */
const OPERATOR_ONLY_RE = /^[&|]+$/;

function basenameOfCommandToken(token: string): string | undefined {
  const withoutTrailing = token.replace(/[\\/]+$/g, '');
  if (withoutTrailing.length === 0) {
    return undefined;
  }
  const segments = withoutTrailing.split(/[\\/]/);
  const base = (segments[segments.length - 1] ?? '').replace(/^["']+|["']+$/g, '').trim();
  return base.length > 0 ? base : undefined;
}

/**
 * Extracts the executable-looking process name from an OSC 633 command line
 * (e.g. `python train.py` -> `python`, `& "C:\\Program Files\\...\\python.exe" x` ->
 * `python.exe`). Strips leading quotes/`&`, leading `FOO=bar`/`$env:FOO=bar` environment
 * assignments and any directory prefix. Returns undefined when no command token exists.
 */
export function extractCommandProcessName(commandLine: string): string | undefined {
  for (const rawToken of tokenizeCommandLine(commandLine)) {
    // PowerShell call operator (`& "path"`, `&'path'`, `&"path"`), possibly repeated.
    const token = rawToken.replace(/^&+/, '').trim();
    if (token.length === 0 || OPERATOR_ONLY_RE.test(token) || ENV_ASSIGNMENT_RE.test(token)) {
      continue;
    }
    const processName = basenameOfCommandToken(token);
    if (processName !== undefined) {
      return processName;
    }
  }
  return undefined;
}

async function readTrimmedFile(filePath: string): Promise<string | undefined> {
  try {
    const content = await fs.promises.readFile(filePath, 'utf8');
    const trimmed = content.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

async function safeReadlink(linkPath: string): Promise<string | undefined> {
  try {
    const target = await fs.promises.readlink(linkPath);
    return target.length > 0 ? target : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Inspects a live PTY shell process for its foreground process name and working directory.
 * - On Linux: reads `/proc/<pid>/stat` -> `tpgid` -> `/proc/<tpgid>/comm` and `/proc/<tpgid>/cwd`
 *   (falling back to `/proc/<pid>/cwd`) with zero child processes.
 * - On Windows & macOS: cleans and returns `ptyProcessName` safely without spawning processes.
 */
export async function inspectProcess(
  pid: number,
  ptyProcessName?: string,
  platform: NodeJS.Platform = process.platform,
): Promise<ProcessInspection> {
  let fallbackName = cleanProcessName(ptyProcessName);
  if (platform === 'win32' && fallbackName !== undefined && isWindowsTermPlaceholder(fallbackName)) {
    fallbackName = undefined;
  }

  if (!Number.isInteger(pid) || pid <= 0) {
    return fallbackName ? { processName: fallbackName } : {};
  }

  if (platform === 'linux') {
    const statText = await readTrimmedFile(`/proc/${pid}/stat`);
    const parsed = statText ? parseLinuxProcStat(statText) : null;
    const fgPid = parsed && parsed.tpgid > 0 ? parsed.tpgid : pid;

    let processName = await readTrimmedFile(`/proc/${fgPid}/comm`);
    if (!processName && fgPid !== pid) {
      processName = await readTrimmedFile(`/proc/${pid}/comm`);
    }
    if (!processName && parsed?.comm) {
      processName = parsed.comm;
    }
    processName = cleanProcessName(processName) ?? fallbackName;

    let cwd = await safeReadlink(`/proc/${fgPid}/cwd`);
    if (!cwd && fgPid !== pid) {
      cwd = await safeReadlink(`/proc/${pid}/cwd`);
    }

    const result: ProcessInspection = {};
    if (processName) {
      result.processName = processName;
    }
    if (cwd) {
      result.cwd = cwd;
    }
    return result;
  }

  return fallbackName ? { processName: fallbackName } : {};
}
