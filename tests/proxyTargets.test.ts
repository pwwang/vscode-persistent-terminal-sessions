import { describe, expect, it } from 'vitest';
import type { ProxyTargets } from '../src/common/types.js';
import {
  collectNonEmptyProxyTargets,
  mergeProxyTargets,
} from '../src/extension/proxyTargets.js';

describe('collectNonEmptyProxyTargets', () => {
  it('returns an empty object when none of the IPC env vars are present', () => {
    expect(collectNonEmptyProxyTargets({})).toEqual({});
    expect(collectNonEmptyProxyTargets({ PATH: '/usr/bin', HOME: '/home/alice' })).toEqual({});
  });

  it('collects cli/git/ssh only when their env vars are non-empty strings', () => {
    expect(
      collectNonEmptyProxyTargets({
        VSCODE_IPC_HOOK_CLI: '/tmp/cli.sock',
        VSCODE_GIT_IPC_HANDLE: '\\\\.\\pipe\\git-123',
        SSH_AUTH_SOCK: '/tmp/ssh-abc/agent.123',
      }),
    ).toEqual({
      cli: '/tmp/cli.sock',
      git: '\\\\.\\pipe\\git-123',
      ssh: '/tmp/ssh-abc/agent.123',
    });
  });

  it('omits keys whose values are empty, whitespace-only or undefined', () => {
    expect(
      collectNonEmptyProxyTargets({
        VSCODE_IPC_HOOK_CLI: '',
        VSCODE_GIT_IPC_HANDLE: '   ',
        SSH_AUTH_SOCK: undefined,
      }),
    ).toEqual({});
    expect(
      collectNonEmptyProxyTargets({
        VSCODE_IPC_HOOK_CLI: '/tmp/cli.sock',
        VSCODE_GIT_IPC_HANDLE: '',
        SSH_AUTH_SOCK: undefined,
      }),
    ).toEqual({ cli: '/tmp/cli.sock' });
  });

  it('trims surrounding whitespace from values', () => {
    expect(collectNonEmptyProxyTargets({ SSH_AUTH_SOCK: '  /tmp/agent.sock  ' })).toEqual({
      ssh: '/tmp/agent.sock',
    });
  });
});

describe('mergeProxyTargets', () => {
  it('lets override values win per key while keeping base keys the override lacks', () => {
    const base: ProxyTargets = { cli: '/host/cli.sock', git: '/host/git.sock' };
    const override: ProxyTargets = {
      git: '\\\\.\\pipe\\fresh-git',
      ssh: '/bootstrap/ssh.sock',
    };
    expect(mergeProxyTargets(base, override)).toEqual({
      cli: '/host/cli.sock',
      git: '\\\\.\\pipe\\fresh-git',
      ssh: '/bootstrap/ssh.sock',
    });
  });

  it('ignores empty, whitespace-only, undefined or null override values', () => {
    const base: ProxyTargets = { cli: '/host/cli.sock', ssh: '/host/ssh.sock' };
    expect(mergeProxyTargets(base, { cli: '   ', git: undefined, ssh: null })).toEqual({
      cli: '/host/cli.sock',
      ssh: '/host/ssh.sock',
    });
  });

  it('returns a fresh object without mutating inputs', () => {
    const base: ProxyTargets = { cli: '/host/cli.sock' };
    const merged = mergeProxyTargets(base, {});
    merged.cli = '/changed';
    expect(base.cli).toBe('/host/cli.sock');
  });
});
