import * as vscode from 'vscode';
import type { SessionInfo } from '../common/types.js';
import type { DaemonClient } from './daemonClient.js';
import {
  GROUP_LABEL_CURRENT,
  GROUP_LABEL_OTHER,
  describeSession,
  groupSessions,
  isSessionAttached,
  sessionContextValue,
} from './sessionTreeModel.js';

const DEFAULT_DEBOUNCE_MS = 150;

function escapeMarkdown(value: string): string {
  return value.replace(/[\\`*_{}[\]()#+\-!<>|]/g, '\\$&');
}

function codeSpan(value: string): string {
  // Backticks cannot be escaped inside a code span; replace them with a lookalike quote.
  return `\`${value.replace(/`/g, "'")}\``;
}

export function buildSessionTooltip(session: SessionInfo): vscode.MarkdownString {
  const tooltip = new vscode.MarkdownString(undefined, true);
  tooltip.appendMarkdown(`**${escapeMarkdown(session.name)}**\n\n`);
  tooltip.appendMarkdown(`- Working directory: ${codeSpan(session.cwd)}\n`);
  tooltip.appendMarkdown(`- Process: ${codeSpan(session.processName || '(unknown)')} (pid ${session.pid})\n`);
  tooltip.appendMarkdown(`- Shell: ${codeSpan(session.shell)}\n`);
  tooltip.appendMarkdown(`- Created: ${new Date(session.createdAt).toISOString()}\n`);
  tooltip.appendMarkdown(`- Workspace: ${escapeMarkdown(session.workspaceName)}\n`);
  tooltip.appendMarkdown(`- Attached clients: ${session.attachedClients}`);
  return tooltip;
}

/** A session leaf in the Sessions tree. */
export class SessionItem extends vscode.TreeItem {
  public readonly session: SessionInfo;

  constructor(session: SessionInfo, attachedLocally?: boolean) {
    super(session.name, vscode.TreeItemCollapsibleState.None);
    this.session = session;
    this.id = `session:${session.id}`;
    this.description = describeSession(session, attachedLocally);
    this.tooltip = buildSessionTooltip(session);
    const attached = attachedLocally ?? isSessionAttached(session);
    this.iconPath = new vscode.ThemeIcon(
      session.alive && attached ? 'terminal' : 'debug-disconnect',
    );
    // package.json `view/item/context` menus key off these values.
    this.contextValue = sessionContextValue(session, attachedLocally);
    this.command = {
      command: 'persistentTerminals.attachSession',
      arguments: [session.id],
      title: 'Attach',
    };
  }
}

/** A collapsible group header in the Sessions tree. */
export class SessionGroupItem extends vscode.TreeItem {
  public readonly sessions: SessionInfo[];

  constructor(groupKey: 'current' | 'other', label: string, sessions: SessionInfo[]) {
    super(label, vscode.TreeItemCollapsibleState.Expanded);
    this.id = `group:${groupKey}`;
    this.sessions = sessions;
    this.description = `${sessions.length}`;
    this.tooltip = label;
    this.contextValue = `sessionGroup_${groupKey}`;
    this.iconPath = new vscode.ThemeIcon(groupKey === 'current' ? 'folder' : 'globe');
  }
}

export type SessionTreeItem = SessionItem | SessionGroupItem;

export interface SessionsTreeProviderOptions {
  client: DaemonClient;
  workspaceId: string;
  logger?: (msg: string) => void;
  debounceMs?: number;
  /**
   * Returns whether `sessionId` is currently attached in THIS window (i.e. this window
   * hosts its terminal). When provided, the tree distinguishes local attachment from
   * sessions attached only in other VS Code windows.
   */
  isAttachedLocally?: (sessionId: string) => boolean;
}

/**
 * Sidebar `TreeDataProvider` for `pwwang.persistent-terminal-sessions.sessionsView`: groups sessions into
 * "Current Workspace" and "Other Sessions" and refreshes live from daemon events.
 */
export class SessionsTreeProvider
  implements vscode.TreeDataProvider<SessionTreeItem>, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<SessionTreeItem | undefined | void>();
  public readonly onDidChangeTreeData: vscode.Event<SessionTreeItem | undefined | void> =
    this.changeEmitter.event;

  private readonly options: SessionsTreeProviderOptions;
  private readonly disposables: vscode.Disposable[] = [];
  private sessions: SessionInfo[] = [];
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private refreshSeq = 0;
  private disposed = false;
  private suspended = false;

  constructor(options: SessionsTreeProviderOptions) {
    this.options = options;
    this.disposables.push(
      options.client.onEvent((event) => {
        switch (event.type) {
          case 'sessionCreated':
          case 'sessionUpdated':
          case 'sessionRemoved':
          case 'sessionEnded':
            this.scheduleRefresh();
            break;
          default:
            break;
        }
      }),
    );
  }

  public getTreeItem(element: SessionTreeItem): vscode.TreeItem {
    return element;
  }

  public getChildren(element?: SessionTreeItem): SessionTreeItem[] {
    if (!element) {
      if (this.sessions.length === 0) {
        // Empty root lets the viewsWelcome content show up.
        return [];
      }
      const groups = groupSessions(this.sessions, this.options.workspaceId);
      const items: SessionTreeItem[] = [
        new SessionGroupItem('current', GROUP_LABEL_CURRENT, groups.current),
      ];
      if (groups.other.length > 0) {
        items.push(new SessionGroupItem('other', GROUP_LABEL_OTHER, groups.other));
      }
      return items;
    }
    if (element instanceof SessionGroupItem) {
      return element.sessions.map(
        (session) => new SessionItem(session, this.options.isAttachedLocally?.(session.id)),
      );
    }
    return [];
  }

  public getSessions(): SessionInfo[] {
    return this.sessions;
  }

  public findSession(sessionId: string): SessionInfo | undefined {
    return this.sessions.find((session) => session.id === sessionId);
  }

  /** Re-issues `list` on the daemon and fires `onDidChangeTreeData` with fresh state. */
  public async refresh(): Promise<void> {
    if (this.disposed) {
      return;
    }
    // An explicit refresh (command) also lifts a previous suspend().
    this.suspended = false;
    const seq = ++this.refreshSeq;
    try {
      const sessions = await this.options.client.list();
      if (this.disposed || seq !== this.refreshSeq) {
        return;
      }
      this.sessions = sessions;
      this.changeEmitter.fire();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.options.logger?.(`SessionsTreeProvider: refresh failed: ${message}`);
    }
  }

  /**
   * Stops event-driven refreshes and cancels a pending debounce timer. Used after an
   * intentional daemon shutdown so a late `list` never respawns the daemon; the next
   * explicit `refresh()` lifts the suspension.
   */
  public suspend(): void {
    this.suspended = true;
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
  }

  /** Clears the tree without talking to the daemon (used after an intentional shutdown). */
  public clear(): void {
    if (this.disposed) {
      return;
    }
    this.sessions = [];
    this.changeEmitter.fire();
  }

  /**
   * Re-renders the tree from cached session metadata without talking to the daemon.
   * Called when local attachment changes (TerminalManager attach/detach) so the status
   * icon and context menus flip immediately instead of waiting for a debounced refresh.
   */
  public refreshLocalState(): void {
    if (this.disposed || this.suspended) {
      return;
    }
    this.changeEmitter.fire();
  }

  /** Coalesced refresh (~150ms) triggered by daemon push events. */
  public scheduleRefresh(): void {
    if (this.disposed || this.suspended || this.refreshTimer) {
      return;
    }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      void this.refresh();
    }, this.options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.refreshTimer.unref?.();
  }

  public dispose(): void {
    this.disposed = true;
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
    for (const disposable of this.disposables.splice(0)) {
      try {
        disposable.dispose();
      } catch {
        // Best-effort cleanup.
      }
    }
    this.changeEmitter.dispose();
  }
}
