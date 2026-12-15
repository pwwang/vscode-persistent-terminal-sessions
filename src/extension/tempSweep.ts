import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const BOOTSTRAP_SWEEP_MAX_AGE_MS = 10 * 60 * 1000;
export const ZDOTDIR_SWEEP_MAX_AGE_MS = 48 * 60 * 60 * 1000;

const BOOTSTRAP_PREFIX = 'pterm-bootstrap-';
const BOOTSTRAP_SUFFIX = '.json';
const ZDOTDIR_PREFIX = 'pterm-zdotdir-';

function isMissingError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function isIgnorableRemovalError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return (
    code === 'ENOENT' ||
    code === 'EPERM' ||
    code === 'EACCES' ||
    code === 'EBUSY' ||
    code === 'ENOTEMPTY'
  );
}

export async function sweepStaleBootstrapFiles(
  dir: string,
  maxAgeMs: number = BOOTSTRAP_SWEEP_MAX_AGE_MS,
  now: number = Date.now(),
): Promise<number> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (isMissingError(err)) {
      return 0;
    }
    return 0;
  }

  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    if (!entry.name.startsWith(BOOTSTRAP_PREFIX) || !entry.name.endsWith(BOOTSTRAP_SUFFIX)) {
      continue;
    }
    const target = path.join(dir, entry.name);
    try {
      const stat = await fs.promises.lstat(target);
      if (now - stat.mtimeMs <= maxAgeMs) {
        continue;
      }
      await fs.promises.unlink(target);
      removed += 1;
    } catch (err) {
      if (!isIgnorableRemovalError(err)) {
        continue;
      }
    }
  }
  return removed;
}

export async function sweepStaleZdotdirs(
  tmpDir: string = os.tmpdir(),
  maxAgeMs: number = ZDOTDIR_SWEEP_MAX_AGE_MS,
  now: number = Date.now(),
): Promise<number> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(tmpDir, { withFileTypes: true });
  } catch {
    return 0;
  }

  let removed = 0;
  for (const entry of entries) {
    if (!entry.name.startsWith(ZDOTDIR_PREFIX)) {
      continue;
    }
    const target = path.join(tmpDir, entry.name);
    try {
      const stat = await fs.promises.lstat(target);
      if (!stat.isDirectory()) {
        continue;
      }
      if (now - stat.mtimeMs <= maxAgeMs) {
        continue;
      }
      await fs.promises.rm(target, { recursive: true, force: true });
      removed += 1;
    } catch (err) {
      if (!isIgnorableRemovalError(err)) {
        continue;
      }
    }
  }
  return removed;
}

export interface SweepStaleTempArtifactsOptions {
  tmpDir?: string;
  scratchDir?: string;
  now?: number;
}

/**
 * Best-effort activation-time cleanup of stale per-session temp artifacts: old zsh
 * wrapper directories in `os.tmpdir()` and abandoned bootstrap payloads. Never throws.
 */
export async function sweepStaleTempArtifacts(
  options: SweepStaleTempArtifactsOptions = {},
): Promise<void> {
  const tmpDir = options.tmpDir ?? os.tmpdir();
  const now = options.now ?? Date.now();
  try {
    await sweepStaleZdotdirs(tmpDir, ZDOTDIR_SWEEP_MAX_AGE_MS, now);
  } catch {
    // Best effort.
  }
  try {
    await sweepStaleBootstrapFiles(tmpDir, BOOTSTRAP_SWEEP_MAX_AGE_MS, now);
  } catch {
    // Best effort.
  }
  const scratchDir = options.scratchDir;
  if (scratchDir && scratchDir.length > 0 && path.resolve(scratchDir) !== path.resolve(tmpDir)) {
    try {
      await sweepStaleBootstrapFiles(scratchDir, BOOTSTRAP_SWEEP_MAX_AGE_MS, now);
    } catch {
      // Best effort.
    }
  }
}
