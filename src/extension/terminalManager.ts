import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import type { DaemonEvent } from '../common/protocol.js';
import type {
  ClientLayoutState,
  CreateSessionParams,
  ProxyEndpoints,
  SessionInfo,
} from '../common/types.js';
import { buildProxyEnv } from '../daemon/ipcProxy.js';
import {
  getDaemonErrorCode,
  type DaemonClient,
} from './daemonClient.js';
import { captureBootstrapEnv, type BootstrapPayload } from './envCapture.js';
import { collectNonEmptyProxyTargets } from './proxyTargets.js';
import {
  buildShellLaunch,
  generateNonce,
  resolveDefaultShell,
  stripShellIntegrationEnv,
  stripVolatileEnv,
} from './shellLaunch.js';
import { isBusyForegroundProcess } from './sessionTreeModel.js';

export const TERMINAL_PROFILE_ID = 'persistentTerminals.profile';

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const DEFAULT_SCROLLBACK_LINES = 10_000;
const CLIENT_STATE_FLUSH_DEBOUNCE_MS = 100;
const ATTACH_RETRY_INITIAL_MS = 300;
const ATTACH_RETRY_MAX_MS = 5000;

/** Maximum time deactivate/shutdown waits for RPCs before returning control to VS Code. */
export const SHUTDOWN_TIMEOUT_MS = 1500;

export interface TerminalManagerOptions {
  context: vscode.ExtensionContext;
  client: DaemonClient;
  clientId: string;
  workspaceId: string;
  workspaceName: string;
  workspaceRoot: string;
  logger?: (msg: string) => void;
}

export interface NewSessionRequest {
  cwd?: string;
  name?: string;
  workspaceId?: string;
  workspaceName?: string;
  /** Focus the new terminal tab (default true). */
  show?: boolean;
}

export interface OpenSessionOptions {
  name?: string;
  cwd?: string;
  /** Known session metadata (used for the tab name / cwd hint). */
  session?: SessionInfo;
  /** Focus the terminal tab (default false: just create the tab). */
  show?: boolean;
  /**
   * Passed through to `Terminal.show(preserveFocus)` when `show` is true. `true` keeps
   * editor focus where it is while still instantiating the terminal tab (used by
   * `autoReattach`), while the default (`false`) behaves like a user-initiated focus.
   */
  preserveFocus?: boolean;
}

export interface PersistentTerminalDeps {
  client: DaemonClient;
  clientId: string;
  sessionId: string;
  logger?: (msg: string) => void;
}

interface ManagedTerminal {
  terminal: vscode.Terminal;
  pty: PersistentTerminal;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Resolves VS Code's bundled shell integration scripts directory from `vscode.env.appRoot`.
 * Returns '' when the directory does not exist (shell launch then degrades gracefully).
 */
export function resolveShellIntegrationScriptDir(appRoot: string): string {
  const trimmed = appRoot.trim();
  if (trimmed.length === 0) {
    return '';
  }
  const dir = path.join(
    trimmed,
    'out',
    'vs',
    'workbench',
    'contrib',
    'terminal',
    'common',
    'scripts',
  );
  try {
    return fs.existsSync(dir) ? dir : '';
  } catch {
    return '';
  }
}

/**
 * `vscode.Pseudoterminal` backed by a daemon-hosted PTY session.
 *
 * DETACH-ONLY CONTRACT: `close()` (invoked when the tab is closed, the terminal is
 * disposed, the window reloads or VS Code quits) only sends `detach` to the daemon.
 * It NEVER sends `kill` — the session keeps running in the background.
 */
export class PersistentTerminal implements vscode.Pseudoterminal {
  public readonly sessionId: string;

  private readonly writeEmitter = new vscode.EventEmitter<string>();
  private readonly closeEmitter = new vscode.EventEmitter<number | void>();
  private readonly nameEmitter = new vscode.EventEmitter<string>();
  public readonly onDidWrite: vscode.Event<string> = this.writeEmitter.event;
  public readonly onDidClose: vscode.Event<number | void> = this.closeEmitter.event;
  public readonly onDidChangeName: vscode.Event<string> = this.nameEmitter.event;

  private readonly deps: PersistentTerminalDeps;
  private detachPromise?: Promise<void>;
  private ended = false;
  private currentName?: string;
  private dimensions?: vscode.TerminalDimensions;
  /** Monotonic generation: only the latest in-flight attach may act on its result/error. */
  private attachAttempt = 0;
  private attachRetryTimer?: ReturnType<typeof setTimeout>;
  private nextAttachRetryDelayMs = ATTACH_RETRY_INITIAL_MS;

  constructor(deps: PersistentTerminalDeps) {
    this.deps = deps;
    this.sessionId = deps.sessionId;
  }

  public open(initialDimensions: vscode.TerminalDimensions | undefined): void {
    if (initialDimensions) {
      this.dimensions = initialDimensions;
    }
    void this.attach(initialDimensions, true);
  }

  public setDimensions(dimensions: vscode.TerminalDimensions): void {
    this.dimensions = dimensions;
    if (this.ended || this.detachPromise) {
      return;
    }
    this.deps.client.resize(this.sessionId, dimensions.columns, dimensions.rows);
  }

  /**
   * Called by `TerminalManager` after the daemon client reconnects: resumes live
   * output/input on the new connection WITHOUT replaying the scrollback snapshot (the
   * terminal already rendered it, so a replay would duplicate it).
   */
  public reattachAfterReconnect(): void {
    if (this.ended || this.detachPromise) {
      return;
    }
    void this.attach(this.dimensions, false);
  }

  public handleInput(data: string): void {
    if (this.ended || this.detachPromise) {
      return;
    }
    this.deps.client.input(this.sessionId, data);
  }

  /** VS Code calls this when the terminal is closed/disposed. Detach only. */
  public close(): void {
    void this.detach();
  }

  /** Sends `detach` for this session exactly once; never kills the session. */
  public detach(): Promise<void> {
    if (this.detachPromise) {
      return this.detachPromise;
    }
    this.clearAttachRetry();
    // Invalidate any in-flight attach attempt so its late result/error is a no-op.
    this.attachAttempt += 1;
    if (this.ended) {
      // The session / daemon is already gone: a detach request would be pointless and,
      // after an intentional `stopDaemon`, would respawn the daemon.
      this.detachPromise = Promise.resolve();
      return this.detachPromise;
    }
    this.detachPromise = this.deps.client.detach(this.sessionId, this.deps.clientId).catch((err) => {
      this.deps.logger?.(
        `PersistentTerminal: detach failed for ${this.sessionId}: ${errorMessage(err)}`,
      );
    });
    return this.detachPromise;
  }

  /** Feeds daemon output into the VS Code terminal. */
  public writeFromDaemon(data: string): void {
    if (this.ended || this.detachPromise) {
      return;
    }
    this.writeEmitter.fire(data);
  }

  /** Updates the VS Code terminal tab name when the session is renamed. */
  public setName(name: string): void {
    const trimmed = name.trim();
    if (this.ended || trimmed.length === 0 || trimmed === this.currentName) {
      return;
    }
    this.currentName = trimmed;
    this.nameEmitter.fire(trimmed);
  }

  /** Called when the daemon reports the underlying shell exited by itself. */
  public handleSessionEnded(): void {
    this.finish('\r\n[process exited]\r\n');
  }

  /** Called when the daemon itself shuts down (all sessions are gone). */
  public handleDaemonStopped(): void {
    this.finish('\r\n[persistent-terminals] daemon stopped\r\n');
  }

  public dispose(): void {
    this.clearAttachRetry();
    this.attachAttempt += 1;
    this.writeEmitter.dispose();
    this.closeEmitter.dispose();
    this.nameEmitter.dispose();
  }

  private finish(message: string): void {
    if (this.ended) {
      return;
    }
    this.clearAttachRetry();
    this.attachAttempt += 1;
    this.ended = true;
    this.writeEmitter.fire(message);
    this.closeEmitter.fire(undefined);
  }

  private clearAttachRetry(): void {
    if (this.attachRetryTimer !== undefined) {
      clearTimeout(this.attachRetryTimer);
      this.attachRetryTimer = undefined;
    }
  }

  private scheduleAttachRetry(replay: boolean): void {
    if (this.ended || this.detachPromise || this.attachRetryTimer !== undefined) {
      return;
    }
    const delayMs = this.nextAttachRetryDelayMs;
    this.nextAttachRetryDelayMs = Math.min(ATTACH_RETRY_MAX_MS, delayMs * 2);
    this.attachRetryTimer = setTimeout(() => {
      this.attachRetryTimer = undefined;
      if (this.ended || this.detachPromise) {
        return;
      }
      void this.attach(this.dimensions, replay);
    }, delayMs);
    this.attachRetryTimer.unref?.();
  }

  private async attach(
    initialDimensions: vscode.TerminalDimensions | undefined,
    replay: boolean,
  ): Promise<void> {
    this.clearAttachRetry();
    const attempt = ++this.attachAttempt;
    const cols = initialDimensions?.columns ?? DEFAULT_COLS;
    const rows = initialDimensions?.rows ?? DEFAULT_ROWS;
    try {
      const result = await this.deps.client.attach(
        this.sessionId,
        this.deps.clientId,
        cols,
        rows,
        replay,
      );
      if (attempt !== this.attachAttempt || this.ended || this.detachPromise) {
        // A newer attach attempt superseded this one, or the tab was closed meanwhile.
        return;
      }
      this.nextAttachRetryDelayMs = ATTACH_RETRY_INITIAL_MS;
      if (replay && result.snapshot.length > 0) {
        // The snapshot includes the daemon's OSC 633 replay prefix so VS Code's
        // terminal sees shell integration state (cwd, command state) immediately.
        this.writeEmitter.fire(result.snapshot);
      }
    } catch (err) {
      if (attempt !== this.attachAttempt || this.ended || this.detachPromise) {
        // A superseded attempt's rejection is deliberately ignored (no error text/close).
        return;
      }
      const message = errorMessage(err);
      this.deps.logger?.(`PersistentTerminal: attach failed for ${this.sessionId}: ${message}`);
      if (getDaemonErrorCode(err) === 'SESSION_NOT_FOUND') {
        // Only a definitively missing session is terminal for the tab.
        this.writeEmitter.fire(
          `\r\n\x1b[31m[persistent-terminals] Failed to attach to session: ${message}\x1b[0m\r\n`,
        );
        this.ended = true;
        this.closeEmitter.fire(undefined);
        return;
      }
      // Transient failure (timeout, socket drop, ATTACH_SUPERSEDED, shutdown): keep the
      // tab open and retry with capped exponential backoff.
      this.scheduleAttachRetry(replay);
    }
  }
}

/**
 * Owns the mapping between daemon sessions and VS Code terminals: creates sessions,
 * opens/focuses terminal tabs, tracks what this window has attached (persisted through
 * `setClientState` for auto-reattach) and implements the detach-only close invariant.
 */
export class TerminalManager implements vscode.Disposable {
  private readonly options: TerminalManagerOptions;
  private readonly terminals = new Map<string, ManagedTerminal>();
  private readonly sessionCleanupPaths = new Map<string, string[]>();
  private readonly sessionNonces = new Map<string, string>();
  private readonly sessionCache = new Map<string, SessionInfo>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly attachmentEmitter = new vscode.EventEmitter<void>();

  /**
   * Fired whenever this window starts or stops hosting a persistent terminal locally
   * (attach / detach / tab close / shutdown). Lets the sidebar flip its local-attachment
   * icon immediately without waiting for a daemon round-trip or debounce.
   */
  public readonly onDidChangeAttachments: vscode.Event<void> = this.attachmentEmitter.event;

  private bootstrapEnvPromise?: Promise<BootstrapPayload | null>;
  private stateFlushTimer?: ReturnType<typeof setTimeout>;
  private activeSessionId?: string;
  private shutdownPromise?: Promise<void>;
  private shutDown = false;
  /**
   * Set when the daemon broadcast `daemonShuttingDown` (stopDaemon command). Deferred,
   * non-user-initiated RPCs (client-state flushes, detach pings, tree refreshes) are
   * suppressed while set so a stopped daemon is never respawned behind the user's back.
   * Every explicit user command lifts it again.
   */
  private daemonStopped = false;

  constructor(options: TerminalManagerOptions) {
    this.options = options;
    this.disposables.push(this.attachmentEmitter);
    this.disposables.push(options.client.onEvent((event) => this.handleDaemonEvent(event)));
    this.disposables.push(options.client.onReconnect(() => this.handleDaemonReconnected()));
    this.disposables.push(
      vscode.window.onDidCloseTerminal((terminal) => this.handleTerminalClosed(terminal)),
    );
    this.disposables.push(
      vscode.window.onDidOpenTerminal((terminal) => this.registerOpenedTerminal(terminal)),
    );
    this.disposables.push(
      vscode.window.onDidChangeActiveTerminal((terminal) => this.handleActiveTerminalChanged(terminal)),
    );
  }

  /** Session ids currently open as terminals in this window (in tab order). */
  public get attachedSessionIds(): string[] {
    return [...this.terminals.keys()];
  }

  /** True when this window currently hosts an open terminal for `sessionId`. */
  public hasSession(sessionId: string): boolean {
    return this.terminals.has(sessionId);
  }

  // ---- Public commands surface ----

  /**
   * Creates a new daemon session (verified shell integration + proxy env) and opens its
   * terminal tab.
   */
  public async newSession(request: NewSessionRequest = {}): Promise<SessionInfo | undefined> {
    this.daemonStopped = false;
    const workspaceId = request.workspaceId ?? this.options.workspaceId;
    const workspaceName = request.workspaceName ?? this.options.workspaceName;
    const cwd = request.cwd ?? this.options.workspaceRoot;
    try {
      const session = await this.createSessionOnDaemon({ cwd, name: request.name, workspaceId, workspaceName });
      this.openSession(session.id, {
        name: session.name,
        cwd: session.cwd,
        session,
        show: request.show !== false,
      });
      return session;
    } catch (err) {
      const message = errorMessage(err);
      this.options.logger?.(`TerminalManager: newSession failed: ${message}`);
      void vscode.window.showErrorMessage(`Persistent Terminal Sessions: failed to create session: ${message}`);
      return undefined;
    }
  }

  /**
   * Opens or focuses the terminal for a session. Existing terminals are only shown,
   * never duplicated.
   */
  public openSession(sessionId: string, opts: OpenSessionOptions = {}): vscode.Terminal {
    const existing = this.terminals.get(sessionId);
    if (existing) {
      if (opts.show) {
        existing.terminal.show(opts.preserveFocus ?? false);
        this.setActiveSession(sessionId);
      }
      return existing.terminal;
    }

    const info = opts.session ?? this.sessionCache.get(sessionId);
    const pty = new PersistentTerminal({
      client: this.options.client,
      clientId: this.options.clientId,
      sessionId,
      ...(this.options.logger === undefined ? {} : { logger: this.options.logger }),
    });
    // Prefer the nonce this window generated at creation; fall back to the nonce the
    // daemon kept with the live session so reloads / quits / second windows still pass
    // the exact matching nonce to VS Code's shell integration trust check.
    const nonce = this.sessionNonces.get(sessionId) ?? info?.shellIntegrationNonce;
    // `ExtensionTerminalOptions` has no declared `cwd` (the pty owns the process, the
    // daemon session already started in the right directory); it is still passed so the
    // options object carries the hint, hence the intersection type instead of a cast.
    const terminalOptions: vscode.ExtensionTerminalOptions & { cwd?: string } = {
      name: opts.name ?? info?.name ?? 'Persistent Terminal',
      cwd: opts.cwd ?? info?.cwd ?? this.options.workspaceRoot,
      pty,
      iconPath: new vscode.ThemeIcon('terminal'),
      isTransient: true,
      ...(nonce === undefined ? {} : { shellIntegrationNonce: nonce }),
    };
    const terminal = vscode.window.createTerminal(terminalOptions);

    // `onDidOpenTerminal` may already have registered this terminal synchronously.
    const registered = this.terminals.get(sessionId);
    if (!registered) {
      this.terminals.set(sessionId, { terminal, pty });
      this.notifyAttachmentsChanged();
    }

    if (opts.show) {
      terminal.show(opts.preserveFocus ?? false);
      this.setActiveSession(sessionId);
    }
    this.scheduleClientStateFlush();
    return registered ? registered.terminal : terminal;
  }

  /** Attach command: focus an existing tab or open a new one for a live session. */
  public async attachSession(sessionId: string): Promise<void> {
    this.daemonStopped = false;
    const info = await this.lookupSession(sessionId);
    if (!info || !info.alive) {
      void vscode.window.showWarningMessage(
        'Persistent Terminal Sessions: that session no longer exists (it may have exited).',
      );
      return;
    }
    this.openSession(sessionId, { name: info.name, cwd: info.cwd, session: info, show: true });
  }

  /**
   * Detach command: closes the VS Code tab while the session keeps running in the daemon.
   * Sends `detach` (never `kill`). When this window does not host the session itself
   * (e.g. it is attached in another VS Code window), no RPC is sent at all — detaching
   * another window's connection from here would be a silent no-op.
   */
  public async detachSession(sessionId: string): Promise<void> {
    this.daemonStopped = false;
    const entry = this.terminals.get(sessionId);
    if (!entry) {
      void vscode.window.showInformationMessage(
        'Persistent Terminal Sessions: session is not attached in this window.',
      );
      return;
    }
    this.terminals.delete(sessionId);
    if (this.activeSessionId === sessionId) {
      this.activeSessionId = undefined;
    }
    await entry.pty.detach();
    entry.terminal.dispose();
    entry.pty.dispose();
    this.notifyAttachmentsChanged();
    await this.flushClientState();
  }

  /**
   * Kill command (the ONLY path that ends a session besides the shell exiting itself).
   * Confirms first when a foreground process other than the shell appears to be running.
   */
  public async killSession(sessionId: string): Promise<boolean> {
    this.daemonStopped = false;
    const info = await this.lookupSession(sessionId);
    if (!info) {
      void vscode.window.showWarningMessage(
        'Persistent Terminal Sessions: that session no longer exists (it may have exited).',
      );
      return false;
    }

    const config = vscode.workspace.getConfiguration('persistentTerminals');
    if (
      config.get<boolean>('confirmKillBusy', true) &&
      isBusyForegroundProcess(info.shell, info.processName)
    ) {
      const choice = await vscode.window.showWarningMessage(
        `Kill persistent terminal "${info.name}"? It appears to be running "${info.processName}".`,
        { modal: true },
        'Kill Session',
      );
      if (choice !== 'Kill Session') {
        return false;
      }
    }

    try {
      await this.options.client.kill(sessionId);
      return true;
    } catch (err) {
      const message = errorMessage(err);
      this.options.logger?.(`TerminalManager: kill failed for ${sessionId}: ${message}`);
      void vscode.window.showErrorMessage(`Persistent Terminal Sessions: failed to kill session: ${message}`);
      return false;
    }
  }

  /** Kills every session that has no attached client (with a modal confirmation). */
  public async killAllDetached(): Promise<void> {
    this.daemonStopped = false;
    let sessions: SessionInfo[];
    try {
      sessions = await this.options.client.list();
    } catch (err) {
      void vscode.window.showErrorMessage(
        `Persistent Terminal Sessions: failed to list sessions: ${errorMessage(err)}`,
      );
      return;
    }

    const detached = sessions.filter(
      (session) => session.alive && session.attachedClients === 0 && !this.terminals.has(session.id),
    );
    if (detached.length === 0) {
      void vscode.window.showInformationMessage('Persistent Terminal Sessions: no detached sessions to kill.');
      return;
    }

    const choice = await vscode.window.showWarningMessage(
      `Kill ${detached.length} detached persistent terminal session${detached.length === 1 ? '' : 's'}? This ends their processes.`,
      { modal: true },
      'Kill All Detached',
    );
    if (choice !== 'Kill All Detached') {
      return;
    }

    for (const session of detached) {
      try {
        await this.options.client.kill(session.id);
      } catch (err) {
        this.options.logger?.(`TerminalManager: failed to kill ${session.id}: ${errorMessage(err)}`);
      }
    }
  }

  /** Re-lists sessions from the daemon (which refreshes live cwd / process names). */
  public async refreshProcessNames(): Promise<SessionInfo[]> {
    this.daemonStopped = false;
    try {
      const sessions = await this.options.client.list();
      const seen = new Set<string>();
      for (const session of sessions) {
        this.sessionCache.set(session.id, session);
        seen.add(session.id);
      }
      for (const id of [...this.sessionCache.keys()]) {
        if (!seen.has(id)) {
          this.sessionCache.delete(id);
        }
      }
      return sessions;
    } catch (err) {
      this.options.logger?.(`TerminalManager: refreshProcessNames failed: ${errorMessage(err)}`);
      return [];
    }
  }

  /** Looks up fresh session metadata (daemon `list` refreshes cwd/processName). */
  public async lookupSession(sessionId: string): Promise<SessionInfo | undefined> {
    const sessions = await this.refreshProcessNames();
    return sessions.find((session) => session.id === sessionId) ?? this.sessionCache.get(sessionId);
  }

  /**
   * Auto-reattach on startup: reads the persisted layout for this client+workspace and
   * re-opens terminals for every recorded session that is still alive, in recorded order.
   *
   * Each restored tab is shown with `preserveFocus: true` so VS Code instantiates its
   * `Pseudoterminal` (`open()`) without stealing editor focus, then the previously active
   * tab is shown last (still without stealing focus) and recorded as `activeSessionId`
   * before the layout is flushed back to the daemon.
   */
  public async autoReattach(): Promise<void> {
    const config = vscode.workspace.getConfiguration('persistentTerminals');
    if (!config.get<boolean>('autoReattachOnStartup', true)) {
      this.options.logger?.('TerminalManager: autoReattachOnStartup disabled by configuration');
      return;
    }

    let state: ClientLayoutState | null;
    try {
      state = await this.options.client.getClientState(this.options.clientId, this.options.workspaceId);
    } catch (err) {
      this.options.logger?.(`TerminalManager: autoReattach failed to read client state: ${errorMessage(err)}`);
      return;
    }
    if (!state || state.attachedSessionIds.length === 0) {
      return;
    }

    let sessions: SessionInfo[];
    try {
      sessions = await this.refreshProcessNames();
    } catch {
      return;
    }
    const byId = new Map(sessions.map((session) => [session.id, session]));

    const restoredIds: string[] = [];
    for (const id of state.attachedSessionIds) {
      const info = byId.get(id);
      if (!info || !info.alive) {
        continue;
      }
      if (!this.terminals.has(id)) {
        this.openSession(id, {
          name: info.name,
          cwd: info.cwd,
          session: info,
          show: true,
          preserveFocus: true,
        });
      }
      restoredIds.push(id);
    }
    this.options.logger?.(
      `TerminalManager: auto-reattached ${restoredIds.length} of ${state.attachedSessionIds.length} session(s)`,
    );
    if (restoredIds.length === 0) {
      await this.flushClientState();
      return;
    }

    const savedActiveId = state.activeSessionId;
    const lastRestoredId = restoredIds[restoredIds.length - 1];
    const targetActiveId =
      savedActiveId !== undefined && restoredIds.includes(savedActiveId)
        ? savedActiveId
        : lastRestoredId;
    if (targetActiveId !== undefined) {
      // Show the target tab LAST (without stealing editor focus) so it becomes the
      // active terminal tab, then make sure the flushed layout keeps it as active.
      this.terminals.get(targetActiveId)?.terminal.show(true);
      this.activeSessionId = targetActiveId;
    }
    await this.flushClientState();
  }

  /** Re-opens terminals for every live session of the current workspace. */
  public async reattachAll(): Promise<void> {
    this.daemonStopped = false;
    let sessions: SessionInfo[];
    try {
      sessions = await this.options.client.list(this.options.workspaceId);
    } catch (err) {
      void vscode.window.showErrorMessage(
        `Persistent Terminal Sessions: failed to list sessions: ${errorMessage(err)}`,
      );
      return;
    }

    let first: vscode.Terminal | undefined;
    for (const info of sessions) {
      if (!info.alive || this.terminals.has(info.id)) {
        continue;
      }
      const terminal = this.openSession(info.id, {
        name: info.name,
        cwd: info.cwd,
        session: info,
        show: false,
      });
      first ??= terminal;
    }
    first?.show(false);
  }

  /**
   * Detaches every terminal of this window from the daemon (no kills). Called on
   * deactivate after the client layout state has been flushed.
   */
  public async detachAll(): Promise<void> {
    const entries = [...this.terminals.entries()];
    this.terminals.clear();
    this.activeSessionId = undefined;
    if (entries.length > 0) {
      this.notifyAttachmentsChanged();
    }
    await Promise.all(
      entries.map(async ([, entry]) => {
        await entry.pty.detach();
      }),
    );
  }

  /** Persists this window's attached-session layout so the next window can reattach. */
  public async flushClientState(): Promise<void> {
    if (this.daemonStopped) {
      // Never respawn a daemon the user explicitly stopped just to save layout state.
      return;
    }
    const attachedSessionIds = [...this.terminals.keys()];
    const state: ClientLayoutState = {
      clientId: this.options.clientId,
      workspaceId: this.options.workspaceId,
      attachedSessionIds,
      ...(this.activeSessionId !== undefined && attachedSessionIds.includes(this.activeSessionId)
        ? { activeSessionId: this.activeSessionId }
        : {}),
      updatedAt: Date.now(),
    };
    try {
      await this.options.client.setClientState(state);
    } catch (err) {
      this.options.logger?.(`TerminalManager: setClientState failed: ${errorMessage(err)}`);
    }
  }

  /**
   * Terminal `+` profile provider: creates a NEW session in the workspace root and hands
   * VS Code a TerminalProfile whose pseudoterminal is our detach-only PersistentTerminal.
   */
  public registerTerminalProfileProvider(): vscode.Disposable {
    return vscode.window.registerTerminalProfileProvider(TERMINAL_PROFILE_ID, {
      provideTerminalProfile: async (): Promise<vscode.TerminalProfile> => {
        this.daemonStopped = false;
        try {
          const session = await this.createSessionOnDaemon({
            cwd: this.options.workspaceRoot,
            workspaceId: this.options.workspaceId,
            workspaceName: this.options.workspaceName,
          });
          const pty = new PersistentTerminal({
            client: this.options.client,
            clientId: this.options.clientId,
            sessionId: session.id,
            ...(this.options.logger === undefined ? {} : { logger: this.options.logger }),
          });
          const nonce = this.sessionNonces.get(session.id) ?? session.shellIntegrationNonce;
          return new vscode.TerminalProfile({
            name: session.name,
            pty,
            iconPath: new vscode.ThemeIcon('terminal'),
            isTransient: true,
            ...(nonce === undefined ? {} : { shellIntegrationNonce: nonce }),
          });
        } catch (err) {
          const message = errorMessage(err);
          this.options.logger?.(`TerminalManager: terminal profile failed: ${message}`);
          void vscode.window.showErrorMessage(
            `Persistent Terminal Sessions: failed to start terminal: ${message}`,
          );
          throw err instanceof Error ? err : new Error(message);
        }
      },
    });
  }

  /**
   * Re-captures the VS Code terminal bootstrap environment (called on activation) and
   * exposes the captured payload so callers can refresh IPC proxy targets from it.
   */
  public async refreshBootstrapEnv(): Promise<BootstrapPayload | null> {
    this.bootstrapEnvPromise = undefined;
    return this.getBootstrapEnv();
  }

  /** Deactivate hook: flush layout state, detach everything, never kill. Bounded budget. */
  public shutdown(): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }
    this.shutDown = true;
    if (this.stateFlushTimer) {
      clearTimeout(this.stateFlushTimer);
      this.stateFlushTimer = undefined;
    }
    const work = (async (): Promise<void> => {
      try {
        // Order matters: persist the attached list BEFORE detaching so the next window
        // knows what to reattach.
        await this.flushClientState();
        await this.detachAll();
      } finally {
        this.disposeLocalResources();
      }
    })();
    let budgetTimer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<void>((resolve) => {
      budgetTimer = setTimeout(() => {
        this.disposeLocalResources();
        resolve();
      }, SHUTDOWN_TIMEOUT_MS);
      budgetTimer.unref?.();
    });
    this.shutdownPromise = Promise.race([
      work.catch(() => {
        // Best-effort shutdown: never reject deactivate.
      }),
      budget,
    ]).finally(() => {
      if (budgetTimer !== undefined) {
        clearTimeout(budgetTimer);
      }
    });
    return this.shutdownPromise;
  }

  private disposeLocalResources(): void {
    for (const disposable of this.disposables.splice(0)) {
      try {
        disposable.dispose();
      } catch {
        // Best-effort cleanup.
      }
    }
  }

  public dispose(): void {
    void this.shutdown();
  }

  // ---- Internals ----

  private setActiveSession(sessionId: string): void {
    this.activeSessionId = sessionId;
    this.scheduleClientStateFlush();
  }

  private scheduleClientStateFlush(): void {
    if (this.shutDown || this.daemonStopped || this.stateFlushTimer) {
      return;
    }
    this.stateFlushTimer = setTimeout(() => {
      this.stateFlushTimer = undefined;
      if (this.shutDown) {
        return;
      }
      void this.flushClientState();
    }, CLIENT_STATE_FLUSH_DEBOUNCE_MS);
    this.stateFlushTimer.unref?.();
  }

  private getBootstrapEnv(): Promise<BootstrapPayload | null> {
    if (!this.bootstrapEnvPromise) {
      this.bootstrapEnvPromise = captureBootstrapEnv(this.options.context, {
        extensionPath: this.options.context.extensionPath,
        ...(this.options.logger === undefined ? {} : { logger: this.options.logger }),
      }).catch((err: unknown) => {
        this.options.logger?.(`TerminalManager: bootstrap env capture failed: ${errorMessage(err)}`);
        return null;
      });
    }
    return this.bootstrapEnvPromise;
  }

  private async createSessionOnDaemon(params: {
    cwd: string;
    name?: string;
    workspaceId: string;
    workspaceName: string;
  }): Promise<SessionInfo> {
    const config = vscode.workspace.getConfiguration('persistentTerminals');

    // 1. Base env: the env VS Code prepares for its own integrated terminals (captured by
    //    a hidden bootstrap stub terminal), minus volatile / leftover integration vars.
    const bootstrap = await this.getBootstrapEnv();
    const baseEnv = stripShellIntegrationEnv(
      stripVolatileEnv(bootstrap?.env ?? process.env),
    );

    // 2. Proxy env: the daemon's per-workspace IPC proxy endpoints so `code`, git and ssh
    //    inside the persistent session talk to THIS VS Code window even after reattach.
    //    Whenever `baseEnv` carries a non-empty VSCODE_IPC_HOOK_CLI / VSCODE_GIT_IPC_HANDLE /
    //    SSH_AUTH_SOCK, ALWAYS push it to the daemon (no "only if endpoints are missing"
    //    guard) so stale handles from an earlier window/daemon generation are hot-swapped.
    let endpoints: ProxyEndpoints = {};
    try {
      endpoints = await this.options.client.getProxyEndpoints(params.workspaceId);
      const freshTargets = collectNonEmptyProxyTargets(baseEnv);
      if (Object.keys(freshTargets).length > 0) {
        endpoints = await this.options.client.updateProxies(params.workspaceId, freshTargets);
      }
    } catch (err) {
      this.options.logger?.(`TerminalManager: getProxyEndpoints failed: ${errorMessage(err)}`);
    }
    const proxyEnv = buildProxyEnv(endpoints);

    // 3. Verified shell launch plan with VS Code shell integration injected.
    //    An explicit persistentTerminals.shell wins; otherwise defer to VS Code's own
    //    detected default shell (`vscode.env.shell`) before the platform fallback chain.
    const configuredShell = config.get<string>('shell', '').trim() || vscode.env.shell;
    const configuredArgs = config.get<string[]>('shellArgs', []);
    const { shellPath } = resolveDefaultShell(process.platform, baseEnv, configuredShell);
    const enableShellIntegration = config.get<boolean>('enableShellIntegration', true);
    const scriptDir = enableShellIntegration ? resolveShellIntegrationScriptDir(vscode.env.appRoot) : '';
    const nonce = generateNonce();
    const plan = buildShellLaunch({
      shellPath,
      shellArgs: Array.isArray(configuredArgs) ? configuredArgs : [],
      platform: process.platform,
      scriptDir,
      nonce,
      // macOS default profiles are login shells; bash uses VSCODE_SHELL_LOGIN=1 instead of -l.
      loginShell: process.platform === 'darwin',
      ...(baseEnv.ZDOTDIR === undefined ? {} : { userZdotdir: baseEnv.ZDOTDIR }),
      extraEnv: { ...baseEnv, ...proxyEnv },
    });

    const shellIntegrationActive = plan.env.VSCODE_INJECTION === '1';
    const createParams: CreateSessionParams = {
      ...(params.name === undefined ? {} : { name: params.name }),
      workspaceId: params.workspaceId,
      workspaceName: params.workspaceName,
      cwd: params.cwd,
      shell: plan.shellPath,
      args: plan.args,
      env: plan.env,
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      scrollbackLines: config.get<number>('scrollbackLines', DEFAULT_SCROLLBACK_LINES),
      ...(shellIntegrationActive ? { shellIntegrationNonce: nonce } : {}),
    };

    const session = await this.options.client.create(createParams);
    this.sessionCache.set(session.id, session);
    if (shellIntegrationActive) {
      this.sessionNonces.set(session.id, nonce);
    }
    if (plan.cleanupPaths && plan.cleanupPaths.length > 0) {
      // e.g. the temp ZDOTDIR for zsh: must outlive the shell start, removed on session end.
      this.sessionCleanupPaths.set(session.id, plan.cleanupPaths);
    }
    this.options.logger?.(
      `TerminalManager: created session ${session.id} (${session.name}) shell=${plan.shellPath} type=${plan.shellType} integrated=${plan.env.VSCODE_INJECTION === '1'}`,
    );
    return session;
  }

  private registerOpenedTerminal(terminal: vscode.Terminal): void {
    const creationOptions = terminal.creationOptions;
    if (!('pty' in creationOptions) || !(creationOptions.pty instanceof PersistentTerminal)) {
      return;
    }
    const pty = creationOptions.pty;
    const existing = this.terminals.get(pty.sessionId);
    if (existing) {
      return;
    }
    this.terminals.set(pty.sessionId, { terminal, pty });
    this.notifyAttachmentsChanged();
    this.scheduleClientStateFlush();
  }

  /**
   * `vscode.window.onDidCloseTerminal`: (a) forget the terminal, (b) detach — NEVER kill,
   * (c) persist the updated client layout.
   */
  private handleTerminalClosed(terminal: vscode.Terminal): void {
    for (const [sessionId, entry] of [...this.terminals.entries()]) {
      if (entry.terminal !== terminal) {
        continue;
      }
      this.terminals.delete(sessionId);
      if (this.activeSessionId === sessionId) {
        this.activeSessionId = undefined;
      }
      // DETACH ONLY: closing a tab (or disposing the terminal / reloading / quitting)
      // must never end the session in the daemon.
      void entry.pty.detach();
      entry.pty.dispose();
      this.notifyAttachmentsChanged();
      this.scheduleClientStateFlush();
      return;
    }
  }

  /**
   * The daemon client auto-reconnected after a socket drop: resume every locally open
   * terminal on the new connection without replaying scrollback (already rendered).
   */
  private handleDaemonReconnected(): void {
    for (const entry of this.terminals.values()) {
      entry.pty.reattachAfterReconnect();
    }
  }

  /** Notifies listeners (sidebar re-render) that local terminal attachments changed. */
  private notifyAttachmentsChanged(): void {
    if (this.shutDown) {
      return;
    }
    this.attachmentEmitter.fire();
  }

  private handleActiveTerminalChanged(terminal: vscode.Terminal | undefined): void {
    if (!terminal) {
      return;
    }
    for (const [sessionId, entry] of this.terminals.entries()) {
      if (entry.terminal === terminal) {
        if (this.activeSessionId !== sessionId) {
          this.setActiveSession(sessionId);
        }
        return;
      }
    }
  }

  private handleDaemonEvent(event: DaemonEvent): void {
    switch (event.type) {
      case 'output': {
        this.terminals.get(event.sessionId)?.pty.writeFromDaemon(event.data);
        return;
      }
      case 'sessionCreated': {
        this.sessionCache.set(event.session.id, event.session);
        return;
      }
      case 'sessionUpdated': {
        this.sessionCache.set(event.session.id, event.session);
        this.terminals.get(event.session.id)?.pty.setName(event.session.name);
        return;
      }
      case 'sessionEnded': {
        this.sessionCache.delete(event.sessionId);
        this.sessionNonces.delete(event.sessionId);
        const entry = this.terminals.get(event.sessionId);
        entry?.pty.handleSessionEnded();
        void this.cleanupSessionPaths(event.sessionId);
        return;
      }
      case 'sessionRemoved': {
        this.sessionCache.delete(event.sessionId);
        this.sessionNonces.delete(event.sessionId);
        void this.cleanupSessionPaths(event.sessionId);
        return;
      }
      case 'daemonShuttingDown': {
        this.daemonStopped = true;
        for (const entry of this.terminals.values()) {
          entry.pty.handleDaemonStopped();
        }
        return;
      }
      default:
        return;
    }
  }

  private async cleanupSessionPaths(sessionId: string): Promise<void> {
    const paths = this.sessionCleanupPaths.get(sessionId);
    if (!paths || paths.length === 0) {
      return;
    }
    this.sessionCleanupPaths.delete(sessionId);
    for (const target of paths) {
      try {
        await fs.promises.rm(target, { recursive: true, force: true });
      } catch (err) {
        this.options.logger?.(`TerminalManager: failed to clean up ${target}: ${errorMessage(err)}`);
      }
    }
  }
}
