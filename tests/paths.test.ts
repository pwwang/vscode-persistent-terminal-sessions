import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeWorkspaceId,
  ensureRuntimeDir,
  getDaemonEndpoint,
  getDaemonLogPath,
  getDaemonPidPath,
  getMetadataStorePath,
  getProxyEndpoint,
  getRuntimeDir,
  resolveInstanceId,
  sanitizeSegment,
  type PathContext,
} from '../src/common/paths.js';

describe('paths', () => {
  const tempDirsToClean: string[] = [];

  afterEach(() => {
    for (const dir of tempDirsToClean.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('sanitizeSegment', () => {
    it('preserves safe ASCII segments', () => {
      expect(sanitizeSegment('work_1-main')).toBe('work_1-main');
    });

    it('replaces unsafe characters and path traversal sequences', () => {
      expect(sanitizeSegment('../etc/passwd')).toBe('etc-passwd');
      expect(sanitizeSegment('Alice Smith (dev)')).toBe('Alice-Smith-dev');
      expect(sanitizeSegment('a\\b:c*d?e')).toBe('a-b-c-d-e');
    });

    it('falls back to default for empty or symbol-only inputs', () => {
      expect(sanitizeSegment('')).toBe('default');
      expect(sanitizeSegment('   ')).toBe('default');
      expect(sanitizeSegment('///...///')).toBe('default');
    });

    it('bounds overly long segments cleanly', () => {
      const result = sanitizeSegment('x'.repeat(200));
      expect(result.length).toBeLessThanOrEqual(48);
      expect(result.length).toBeGreaterThan(0);
    });
  });

  describe('resolveInstanceId', () => {
    it('prefers explicit ctx.instanceId, then env, then default', () => {
      expect(
        resolveInstanceId({
          instanceId: 'custom/id',
          env: { PERSISTENT_TERMINALS_INSTANCE_ID: 'from-env' },
        }),
      ).toBe('custom-id');

      expect(
        resolveInstanceId({
          instanceId: '   ',
          env: { PERSISTENT_TERMINALS_INSTANCE_ID: 'env_1' },
        }),
      ).toBe('env_1');

      expect(resolveInstanceId({ env: {} })).toBe('default');
    });
  });

  describe('Windows paths', () => {
    const winCtx: PathContext = {
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' },
      homedir: 'C:\\Users\\alice',
      tmpdir: 'C:\\Users\\alice\\AppData\\Local\\Temp',
      username: 'alice',
      instanceId: 'default',
    };

    it('places runtime dir under LOCALAPPDATA and falls back to homedir', () => {
      expect(getRuntimeDir(winCtx)).toBe(
        'C:\\Users\\alice\\AppData\\Local\\persistent-terminals\\default',
      );

      expect(
        getRuntimeDir({
          ...winCtx,
          env: {},
          instanceId: 'work',
        }),
      ).toBe('C:\\Users\\alice\\AppData\\Local\\persistent-terminals\\work');
    });

    it('generates Windows Named Pipe endpoints for daemon and proxies', () => {
      expect(getDaemonEndpoint(winCtx)).toBe('\\\\.\\pipe\\pterm-alice-default');
      expect(getProxyEndpoint('ab12cd34', 'cli', winCtx)).toBe(
        '\\\\.\\pipe\\pterm-alice-default-proxy-ab12cd34-cli',
      );
      expect(getProxyEndpoint('ab12cd34', 'git', winCtx)).toBe(
        '\\\\.\\pipe\\pterm-alice-default-proxy-ab12cd34-git',
      );
      expect(getProxyEndpoint('ab12cd34', 'ssh', winCtx)).toBe(
        '\\\\.\\pipe\\pterm-alice-default-proxy-ab12cd34-ssh',
      );
    });

    it('derives log, pid, and metadata paths under runtime dir', () => {
      const rt = getRuntimeDir(winCtx);
      expect(getDaemonLogPath(winCtx)).toBe(`${rt}\\daemon.log`);
      expect(getDaemonPidPath(winCtx)).toBe(`${rt}\\daemon.pid`);
      expect(getMetadataStorePath(winCtx)).toBe(`${rt}\\metadata.json`);
    });
  });

  describe('Unix paths', () => {
    it('uses XDG_RUNTIME_DIR when present', () => {
      const ctx: PathContext = {
        platform: 'linux',
        env: { XDG_RUNTIME_DIR: '/run/user/1000' },
        homedir: '/home/alice',
        tmpdir: '/tmp',
        username: 'alice',
        uid: 1000,
        instanceId: 'default',
      };

      expect(getRuntimeDir(ctx)).toBe('/run/user/1000/persistent-terminals/default');
      expect(getDaemonEndpoint(ctx)).toBe(
        '/run/user/1000/persistent-terminals/default/daemon.sock',
      );
      expect(getProxyEndpoint('1234abcd', 'cli', ctx)).toBe(
        '/run/user/1000/persistent-terminals/default/p-1234abcd-cli.sock',
      );
      expect(getDaemonLogPath(ctx)).toBe(
        '/run/user/1000/persistent-terminals/default/daemon.log',
      );
      expect(getDaemonPidPath(ctx)).toBe(
        '/run/user/1000/persistent-terminals/default/daemon.pid',
      );
      expect(getMetadataStorePath(ctx)).toBe(
        '/run/user/1000/persistent-terminals/default/metadata.json',
      );
    });

    it('falls back to tmpdir/persistent-terminals-<uid>/<inst> without XDG_RUNTIME_DIR', () => {
      const ctx: PathContext = {
        platform: 'darwin',
        env: {},
        homedir: '/Users/alice',
        tmpdir: '/var/folders/ab/cd/T',
        username: 'alice',
        uid: 501,
        instanceId: 'work',
      };

      expect(getRuntimeDir(ctx)).toBe(
        '/var/folders/ab/cd/T/persistent-terminals-501/work',
      );
      expect(getDaemonEndpoint(ctx)).toBe(
        '/var/folders/ab/cd/T/persistent-terminals-501/work/daemon.sock',
      );
    });

    it('falls back to /tmp/pt-<uid>-<inst>/d.sock when Unix socket path exceeds 100 bytes', () => {
      const longDir = '/var/folders/' + 'nested/'.repeat(15) + 'T';
      const ctx: PathContext = {
        platform: 'darwin',
        env: { XDG_RUNTIME_DIR: longDir },
        homedir: '/Users/alice',
        tmpdir: longDir,
        username: 'alice',
        uid: 501,
        instanceId: 'dev',
      };

      const daemonSock = getDaemonEndpoint(ctx);
      expect(daemonSock).toBe('/tmp/pt-501-dev/d.sock');
      expect(Buffer.byteLength(daemonSock, 'utf8')).toBeLessThanOrEqual(100);

      const proxySock = getProxyEndpoint('deadbeef', 'ssh', ctx);
      expect(proxySock).toBe('/tmp/pt-501-dev/p-deadbeef-ssh.sock');
      expect(Buffer.byteLength(proxySock, 'utf8')).toBeLessThanOrEqual(100);
    });

    it('guarantees <= 100 bytes even with very long instanceId and workspaceId', () => {
      const ctx: PathContext = {
        platform: 'linux',
        env: { XDG_RUNTIME_DIR: '/run/user/' + 'a'.repeat(90) },
        uid: 1000,
        instanceId: 'very-long-instance-identifier-name-that-approaches-limit',
      };

      const daemonSock = getDaemonEndpoint(ctx);
      const proxySock = getProxyEndpoint(
        'very-long-workspace-identifier-that-could-overflow-sun-path',
        'git',
        ctx,
      );

      expect(Buffer.byteLength(daemonSock, 'utf8')).toBeLessThanOrEqual(100);
      expect(Buffer.byteLength(proxySock, 'utf8')).toBeLessThanOrEqual(100);
    });
  });

  describe('computeWorkspaceId', () => {
    it('returns "global" for empty or blank workspace paths', () => {
      expect(computeWorkspaceId([])).toBe('global');
      expect(computeWorkspaceId(['', '   '])).toBe('global');
    });

    it('returns a deterministic 8-char lowercase hex hash independent of order and duplicates', () => {
      const id1 = computeWorkspaceId(['/workspace/a', '/workspace/b']);
      const id2 = computeWorkspaceId(['/workspace/b', '/workspace/a']);
      const id3 = computeWorkspaceId(['/workspace/b', '/workspace/a', '/workspace/a']);

      expect(id1).toMatch(/^[0-9a-f]{8}$/);
      expect(id1).toBe(id2);
      expect(id1).toBe(id3);
    });

    it('normalizes trailing slashes, separators, and Windows drive letter casing', () => {
      const a = computeWorkspaceId(['C:\\Users\\Dev\\Project\\']);
      const b = computeWorkspaceId(['c:/Users/Dev/Project']);
      expect(a).toBe(b);

      const unixA = computeWorkspaceId(['/home/dev/repo///']);
      const unixB = computeWorkspaceId(['/home/dev/repo']);
      expect(unixA).toBe(unixB);

      expect(a).not.toBe(unixA);
    });
  });

  describe('ensureRuntimeDir', () => {
    it('creates the runtime directory recursively and returns its path', () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pterm-paths-test-'));
      tempDirsToClean.push(tmpRoot);

      const ctx: PathContext =
        process.platform === 'win32'
          ? {
              platform: 'win32',
              env: { LOCALAPPDATA: tmpRoot },
              instanceId: 'test-inst',
            }
          : {
              platform: process.platform,
              env: { XDG_RUNTIME_DIR: tmpRoot },
              instanceId: 'test-inst',
            };

      const created = ensureRuntimeDir(ctx);
      expect(created).toBe(getRuntimeDir(ctx));
      expect(fs.existsSync(created)).toBe(true);
      expect(fs.statSync(created).isDirectory()).toBe(true);
    });
  });
});
