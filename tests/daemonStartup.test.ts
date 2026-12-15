import crypto from 'node:crypto';
import cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { probeEndpoint } from '../src/common/ipc.js';
import {
  getDaemonEndpoint,
  getDaemonLogPath,
  getDaemonPidPath,
  type PathContext,
} from '../src/common/paths.js';

const REPO_ROOT = path.resolve(process.cwd());
const DAEMON_SCRIPT_PATH = path.join(REPO_ROOT, 'dist', 'daemon.js');

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await delay(25);
  }
  return predicate();
}

describe('daemon main startup behavior', () => {
  let tempRoot = '';
  let pathCtx: PathContext;
  let endpoint = '';
  let pidPath = '';
  let logPath = '';
  let childEnv: NodeJS.ProcessEnv;
  let daemonPid: number | null = null;

  beforeAll(() => {
    if (!fs.existsSync(DAEMON_SCRIPT_PATH)) {
      const build = cp.spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, 'esbuild.mjs'), '--daemon-only'],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      if (build.status !== 0) {
        throw new Error(`Failed to build dist/daemon.js: ${build.stderr || build.stdout}`);
      }
    }
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pterm-main-'));
    const instanceId = `main-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    pathCtx =
      process.platform === 'win32'
        ? { platform: 'win32', env: { LOCALAPPDATA: tempRoot }, instanceId }
        : { platform: process.platform, env: { XDG_RUNTIME_DIR: tempRoot }, instanceId };
    endpoint = getDaemonEndpoint(pathCtx);
    pidPath = getDaemonPidPath(pathCtx);
    logPath = getDaemonLogPath(pathCtx);
    childEnv = {
      ...process.env,
      PERSISTENT_TERMINALS_INSTANCE_ID: instanceId,
      ...(process.platform === 'win32'
        ? { LOCALAPPDATA: tempRoot }
        : { XDG_RUNTIME_DIR: tempRoot }),
    };
  });

  afterAll(async () => {
    if (daemonPid !== null) {
      try {
        process.kill(daemonPid, 'SIGTERM');
      } catch {
        // Already gone.
      }
      if (!(await waitFor(() => !isPidAlive(daemonPid!), 2000))) {
        try {
          process.kill(daemonPid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
    }
    if (tempRoot) {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        try {
          fs.rmSync(tempRoot, { recursive: true, force: true });
          break;
        } catch {
          await delay(100);
        }
      }
    }
  });

  it(
    'writes daemon.pid after winning the listen race and exits quietly on duplicate EADDRINUSE without clobbering the winner',
    async () => {
      const first = cp.spawn(process.execPath, [DAEMON_SCRIPT_PATH], {
        env: childEnv,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      first.unref();
      const firstPid = first.pid;
      expect(firstPid).toBeGreaterThan(0);
      daemonPid = firstPid ?? null;

      expect(await waitFor(() => fs.existsSync(pidPath), 5000)).toBe(true);
      expect(await probeEndpoint(endpoint, 2000)).toBe(true);
      expect(fs.readFileSync(pidPath, 'utf8').trim()).toBe(String(firstPid));

      const duplicate = cp.spawnSync(process.execPath, [DAEMON_SCRIPT_PATH], {
        env: childEnv,
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      });
      expect(duplicate.status).toBe(1);

      const logText = fs.readFileSync(logPath, 'utf8');
      expect(logText).toContain('EADDRINUSE');
      expect(logText).toContain('FATAL:');
      expect(fs.readFileSync(pidPath, 'utf8').trim()).toBe(String(firstPid));
      expect(await probeEndpoint(endpoint, 1000)).toBe(true);
    },
    15000,
  );
});
