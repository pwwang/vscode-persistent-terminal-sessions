export type ProxyKind = 'cli' | 'git' | 'ssh';

export type PlatformSpawnStrategy = 'auto' | 'systemd-run' | 'double-fork';

export interface SessionInfo {
  id: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
  cwd: string;
  initialCwd: string;
  shell: string;
  pid: number;
  processName: string;
  title: string;
  cols: number;
  rows: number;
  createdAt: number;
  lastActivityAt: number;
  attachedClients: number;
  alive: boolean;
}

export interface ProxyTargets {
  cli?: string | null;
  git?: string | null;
  ssh?: string | null;
}

export interface ProxyEndpoints {
  cli?: string;
  git?: string;
  ssh?: string;
}

export interface Osc633State {
  shellIntegrationActive: boolean;
  cwd?: string;
  title?: string;
  commandLine?: string;
  lastExitCode?: number;
  inCommand: boolean;
  properties: Record<string, string>;
}

export interface ClientLayoutState {
  clientId: string;
  workspaceId: string;
  attachedSessionIds: string[];
  activeSessionId?: string;
  updatedAt: number;
}

export interface CreateSessionParams {
  name?: string;
  workspaceId: string;
  workspaceName: string;
  cwd: string;
  shell?: string;
  args?: string[];
  env?: Record<string, string>;
  cols: number;
  rows: number;
  scrollbackLines?: number;
  proxyTargets?: ProxyTargets;
}
