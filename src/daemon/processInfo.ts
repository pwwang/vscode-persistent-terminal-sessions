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
  const fallbackName = cleanProcessName(ptyProcessName);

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
