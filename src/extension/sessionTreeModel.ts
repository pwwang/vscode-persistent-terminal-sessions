import type { SessionInfo } from '../common/types.js';

/**
 * Pure presentation helpers for the Sessions sidebar (no `vscode` import so they can be
 * unit-tested without an extension host).
 */

export type SessionContextValue = 'sessionAttached' | 'sessionDetached';

export interface SessionGroups {
  /** Sessions belonging to the current window's workspace. */
  current: SessionInfo[];
  /** Sessions from other workspaces (or without a workspace match). */
  other: SessionInfo[];
}

export const GROUP_LABEL_CURRENT = 'Current Workspace';
export const GROUP_LABEL_OTHER = 'Other Sessions';

/** A session is "attached" while it is alive and has at least one attached client. */
export function isSessionAttached(session: SessionInfo): boolean {
  return session.alive && session.attachedClients > 0;
}

/** `contextValue` consumed by package.json `viewItem == sessionAttached|sessionDetached` menus. */
export function sessionContextValue(session: SessionInfo): SessionContextValue {
  return isSessionAttached(session) ? 'sessionAttached' : 'sessionDetached';
}

/** Last path segment of a Windows or POSIX path ("" -> ""). */
export function basenameOfPath(value: string): string {
  const trimmed = value.trim().replace(/[\\/]+$/g, '');
  if (trimmed.length === 0) {
    return value.trim();
  }
  const segments = trimmed.split(/[\\/]/);
  return segments[segments.length - 1] ?? trimmed;
}

/**
 * One-line tree description: attached state, basename of the live cwd and the current
 * foreground process name, e.g. `attached · my-project · pwsh`.
 */
export function describeSession(session: SessionInfo): string {
  const parts: string[] = [isSessionAttached(session) ? 'attached' : 'detached'];
  const dirName = basenameOfPath(session.cwd);
  if (dirName.length > 0) {
    parts.push(dirName);
  }
  const processName = session.processName.trim();
  if (processName.length > 0) {
    parts.push(processName);
  }
  return parts.join(' · ');
}

function compareSessions(a: SessionInfo, b: SessionInfo): number {
  if (a.createdAt !== b.createdAt) {
    return a.createdAt - b.createdAt;
  }
  const byName = a.name.localeCompare(b.name);
  if (byName !== 0) {
    return byName;
  }
  return a.id.localeCompare(b.id);
}

/** Orders sessions oldest-first (creation order), then by name/id for stability. */
export function sortSessions(sessions: readonly SessionInfo[]): SessionInfo[] {
  return [...sessions].sort(compareSessions);
}

/**
 * Splits sessions into the "Current Workspace" group (workspaceId matches) and the
 * "Other Sessions" group (everything else), each ordered oldest-first.
 */
export function groupSessions(sessions: readonly SessionInfo[], workspaceId: string): SessionGroups {
  const current: SessionInfo[] = [];
  const other: SessionInfo[] = [];
  for (const session of sortSessions(sessions)) {
    if (session.workspaceId === workspaceId) {
      current.push(session);
    } else {
      other.push(session);
    }
  }
  return { current, other };
}

function normalizeProcessName(value: string): string {
  const segments = value.trim().split(/[\\/]/);
  const base = segments[segments.length - 1] ?? '';
  return base.toLowerCase().replace(/\.(exe|cmd|bat)$/i, '');
}

/**
 * Heuristic used by `killSession`: a session is "busy" when the reported foreground
 * process name differs from the session's shell executable (e.g. `vim`, `node`, `sleep`).
 */
export function isBusyForegroundProcess(shell: string, processName: string): boolean {
  const normalizedProcess = normalizeProcessName(processName);
  if (normalizedProcess.length === 0) {
    return false;
  }
  const normalizedShell = normalizeProcessName(shell);
  if (normalizedShell.length === 0) {
    return true;
  }
  return normalizedProcess !== normalizedShell;
}
