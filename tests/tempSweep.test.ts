import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BOOTSTRAP_SWEEP_MAX_AGE_MS,
  ZDOTDIR_SWEEP_MAX_AGE_MS,
  sweepStaleBootstrapFiles,
  sweepStaleTempArtifacts,
  sweepStaleZdotdirs,
} from '../src/extension/tempSweep.js';

const dirsToRemove: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirsToRemove.push(dir);
  return dir;
}

function setAge(target: string, ageMs: number, now: number): void {
  const when = new Date(now - ageMs);
  fs.utimesSync(target, when, when);
}

afterEach(() => {
  for (const dir of dirsToRemove.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('tempSweep', () => {
  it('removes stale bootstrap files and keeps fresh or unrelated files', async () => {
    const dir = makeTempDir('pterm-sweep-boot-');
    const now = 10_000_000_000;
    const stale = path.join(dir, 'pterm-bootstrap-111-deadbeef.json');
    const fresh = path.join(dir, 'pterm-bootstrap-222-cafebabe.json');
    const other = path.join(dir, 'unrelated.json');
    for (const file of [stale, fresh, other]) {
      fs.writeFileSync(file, '{}', 'utf8');
    }
    setAge(stale, BOOTSTRAP_SWEEP_MAX_AGE_MS + 1000, now);
    setAge(fresh, 1000, now);
    setAge(other, BOOTSTRAP_SWEEP_MAX_AGE_MS + 1000, now);

    const removed = await sweepStaleBootstrapFiles(dir, BOOTSTRAP_SWEEP_MAX_AGE_MS, now);
    expect(removed).toBe(1);
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(other)).toBe(true);
  });

  it('ignores missing directories instead of throwing', async () => {
    const missing = path.join(os.tmpdir(), `pterm-missing-${process.pid}-${Date.now()}`);
    expect(await sweepStaleBootstrapFiles(missing)).toBe(0);
    expect(await sweepStaleZdotdirs(missing)).toBe(0);
  });

  it('removes stale pterm-zdotdir directories and keeps fresh ones', async () => {
    const dir = makeTempDir('pterm-sweep-zdot-');
    const now = 10_000_000_000;
    const stale = path.join(dir, 'pterm-zdotdir-old');
    const fresh = path.join(dir, 'pterm-zdotdir-new');
    const other = path.join(dir, 'pterm-zdotdir-nope.txt');
    fs.mkdirSync(stale);
    fs.mkdirSync(fresh);
    fs.writeFileSync(other, 'keep', 'utf8');
    setAge(stale, ZDOTDIR_SWEEP_MAX_AGE_MS + 1000, now);
    setAge(fresh, 1000, now);
    setAge(other, ZDOTDIR_SWEEP_MAX_AGE_MS + 1000, now);

    const removed = await sweepStaleZdotdirs(dir, ZDOTDIR_SWEEP_MAX_AGE_MS, now);
    expect(removed).toBe(1);
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(other)).toBe(true);
  });

  it('sweeps both zdtodir and bootstrap artifacts in one best-effort pass', async () => {
    const tmpDir = makeTempDir('pterm-sweep-all-tmp-');
    const scratchDir = makeTempDir('pterm-sweep-all-scratch-');
    const now = 10_000_000_000;
    const staleZdot = path.join(tmpDir, 'pterm-zdotdir-stale');
    const staleBootTmp = path.join(tmpDir, 'pterm-bootstrap-old-x.json');
    const staleBootScratch = path.join(scratchDir, 'pterm-bootstrap-old-y.json');
    const freshBoot = path.join(scratchDir, 'pterm-bootstrap-new-z.json');
    fs.mkdirSync(staleZdot);
    fs.writeFileSync(staleBootTmp, '{}', 'utf8');
    fs.writeFileSync(staleBootScratch, '{}', 'utf8');
    fs.writeFileSync(freshBoot, '{}', 'utf8');
    setAge(staleZdot, ZDOTDIR_SWEEP_MAX_AGE_MS + 1000, now);
    setAge(staleBootTmp, BOOTSTRAP_SWEEP_MAX_AGE_MS + 1000, now);
    setAge(staleBootScratch, BOOTSTRAP_SWEEP_MAX_AGE_MS + 1000, now);
    setAge(freshBoot, 1000, now);

    await expect(
      sweepStaleTempArtifacts({ tmpDir, scratchDir, now }),
    ).resolves.toBeUndefined();
    expect(fs.existsSync(staleZdot)).toBe(false);
    expect(fs.existsSync(staleBootTmp)).toBe(false);
    expect(fs.existsSync(staleBootScratch)).toBe(false);
    expect(fs.existsSync(freshBoot)).toBe(true);
  });
});
