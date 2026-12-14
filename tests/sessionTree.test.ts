import { describe, expect, it } from 'vitest';
import type { SessionInfo } from '../src/common/types.js';
import {
  GROUP_LABEL_CURRENT,
  GROUP_LABEL_OTHER,
  basenameOfPath,
  describeSession,
  groupSessions,
  isBusyForegroundProcess,
  isSessionAttached,
  sessionContextValue,
  sortSessions,
} from '../src/extension/sessionTreeModel.js';

function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 'session-1',
    name: 'pwsh',
    workspaceId: 'ws-current',
    workspaceName: 'my-workspace',
    cwd: '/home/alice/my-project',
    initialCwd: '/home/alice/my-project',
    shell: '/bin/bash',
    pid: 4242,
    processName: 'bash',
    title: '',
    cols: 80,
    rows: 24,
    createdAt: 1000,
    lastActivityAt: 1000,
    attachedClients: 0,
    alive: true,
    ...overrides,
  };
}

describe('sessionTreeModel grouping', () => {
  const sessions: SessionInfo[] = [
    makeSession({ id: 'b', name: 'backend', workspaceId: 'ws-current', createdAt: 200 }),
    makeSession({ id: 'other-late', name: 'other-two', workspaceId: 'ws-other', createdAt: 500 }),
    makeSession({ id: 'a', name: 'api', workspaceId: 'ws-current', createdAt: 100 }),
    makeSession({ id: 'other-early', name: 'other-one', workspaceId: 'ws-other', createdAt: 50 }),
    makeSession({ id: 'c', name: 'frontend', workspaceId: 'ws-current', createdAt: 300 }),
  ];

  it('splits sessions into Current Workspace and Other Sessions, ordered oldest-first', () => {
    const groups = groupSessions(sessions, 'ws-current');
    expect(groups.current.map((s) => s.id)).toEqual(['a', 'b', 'c']);
    expect(groups.other.map((s) => s.id)).toEqual(['other-early', 'other-late']);
    expect(GROUP_LABEL_CURRENT).toBe('Current Workspace');
    expect(GROUP_LABEL_OTHER).toBe('Other Sessions');
  });

  it('puts everything in Other Sessions when nothing matches the current workspace', () => {
    const groups = groupSessions(sessions, 'ws-unknown');
    expect(groups.current).toEqual([]);
    expect(groups.other.map((s) => s.id)).toEqual(['other-early', 'a', 'b', 'c', 'other-late']);
  });

  it('handles an empty session list', () => {
    expect(groupSessions([], 'ws-current')).toEqual({ current: [], other: [] });
  });

  it('orders by creation time, then name, then id (stable)', () => {
    const ties = [
      makeSession({ id: 'z', name: 'beta', createdAt: 10 }),
      makeSession({ id: 'y', name: 'alpha', createdAt: 10 }),
      makeSession({ id: 'x', name: 'alpha', createdAt: 10 }),
      makeSession({ id: 'first', name: 'zzz', createdAt: 5 }),
    ];
    expect(sortSessions(ties).map((s) => s.id)).toEqual(['first', 'x', 'y', 'z']);
  });

  it('does not mutate the input array', () => {
    const input = [makeSession({ id: 'b', createdAt: 2 }), makeSession({ id: 'a', createdAt: 1 })];
    const snapshot = input.map((s) => s.id);
    sortSessions(input);
    groupSessions(input, 'ws-current');
    expect(input.map((s) => s.id)).toEqual(snapshot);
  });
});

describe('sessionTreeModel attached/detached state', () => {
  it('treats alive sessions with attached clients as attached', () => {
    const attached = makeSession({ attachedClients: 1 });
    expect(isSessionAttached(attached)).toBe(true);
    expect(sessionContextValue(attached)).toBe('sessionAttached');

    const twoClients = makeSession({ attachedClients: 2 });
    expect(sessionContextValue(twoClients)).toBe('sessionAttached');
  });

  it('treats zero-client or dead sessions as detached', () => {
    const detached = makeSession({ attachedClients: 0 });
    expect(isSessionAttached(detached)).toBe(false);
    expect(sessionContextValue(detached)).toBe('sessionDetached');

    const dead = makeSession({ attachedClients: 3, alive: false });
    expect(isSessionAttached(dead)).toBe(false);
    expect(sessionContextValue(dead)).toBe('sessionDetached');
  });
});

describe('sessionTreeModel description formatting', () => {
  it('formats attached state, live cwd basename and process name', () => {
    expect(
      describeSession(makeSession({ attachedClients: 1, cwd: '/home/alice/my-project', processName: 'pwsh' })),
    ).toBe('attached · my-project · pwsh');
    expect(
      describeSession(makeSession({ attachedClients: 0, cwd: 'C:\\Users\\alice\\repo', processName: 'bash.exe' })),
    ).toBe('detached · repo · bash.exe');
  });

  it('omits an empty process name and handles trailing separators', () => {
    expect(describeSession(makeSession({ cwd: '/srv/app/', processName: '' }))).toBe(
      'detached · app',
    );
  });

  it('basenameOfPath handles Windows, POSIX and root paths', () => {
    expect(basenameOfPath('C:\\Users\\alice\\repo')).toBe('repo');
    expect(basenameOfPath('/home/alice/repo/')).toBe('repo');
    expect(basenameOfPath('/')).toBe('/');
    expect(basenameOfPath('C:\\')).toBe('C:');
    expect(basenameOfPath('plain')).toBe('plain');
  });

  it('uses the detached label for non-alive sessions', () => {
    expect(describeSession(makeSession({ alive: false, attachedClients: 1, cwd: '/x', processName: 'sh' }))).toBe(
      'detached · x · sh',
    );
  });
});

describe('isBusyForegroundProcess', () => {
  it('is false when the foreground process is the shell itself', () => {
    expect(isBusyForegroundProcess('C:\\Program Files\\PowerShell\\7\\pwsh.exe', 'pwsh.exe')).toBe(false);
    expect(isBusyForegroundProcess('/bin/bash', 'bash')).toBe(false);
    expect(isBusyForegroundProcess('/usr/bin/zsh', 'zsh.exe')).toBe(false);
    expect(isBusyForegroundProcess('cmd.exe', 'cmd')).toBe(false);
  });

  it('is true when a different foreground process is running', () => {
    expect(isBusyForegroundProcess('/bin/bash', 'vim')).toBe(true);
    expect(isBusyForegroundProcess('/bin/bash', 'node')).toBe(true);
    expect(isBusyForegroundProcess('pwsh.exe', 'sleep.exe')).toBe(true);
  });

  it('is false when no process name is reported', () => {
    expect(isBusyForegroundProcess('/bin/bash', '')).toBe(false);
    expect(isBusyForegroundProcess('/bin/bash', '   ')).toBe(false);
  });
});
