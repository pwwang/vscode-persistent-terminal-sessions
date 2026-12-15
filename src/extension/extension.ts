import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import { computeWorkspaceId, getDaemonLogPath, type PathContext } from '../common/paths.js';
import type { PlatformSpawnStrategy, SessionInfo } from '../common/types.js';
import { DaemonClient } from './daemonClient.js';
import { SessionsTreeProvider, SessionGroupItem, SessionItem, type SessionTreeItem } from './sidebarProvider.js';
import { attachmentStateLabel, nextFolderSessionName } from './sessionTreeModel.js';
import { TerminalManager, SHUTDOWN_TIMEOUT_MS } from './terminalManager.js';
import { sweepStaleTempArtifacts } from './tempSweep.js';
import { collectNonEmptyProxyTargets, mergeProxyTargets } from './proxyTargets.js';
import { findContainingFolder } from './workspacePaths.js';

export { collectNonEmptyProxyTargets, mergeProxyTargets } from './proxyTargets.js';

const CLIENT_ID_SECRET_KEY = 'persistentTerminals.clientId';
const SESSIONS_VIEW_ID = 'pwwang.persistent-terminal-sessions.sessionsView';

let deactivateHandler: (() => Promise<void>) | undefined;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function normalizeFsPath(value: string): string {
  let normalized = value.trim().replace(/\\/g, '/');
  normalized = normalized.replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** Session id from a tree item (context menu) or a raw id (item.command / internal calls). */
function resolveSessionArg(arg: unknown): string | undefined {
  if (typeof arg === 'string' && arg.length > 0) {
    return arg;
  }
  if (arg instanceof SessionItem) {
    return arg.session.id;
  }
  if (arg instanceof SessionGroupItem) {
    return undefined;
  }
  if (typeof arg === 'object' && arg !== null && 'session' in arg) {
    const candidate = (arg as { session?: unknown }).session;
    if (typeof candidate === 'object' && candidate !== null && 'id' in candidate) {
      const id = (candidate as { id?: unknown }).id;
      if (typeof id === 'string') {
        return id;
      }
    }
  }
  return undefined;
}

/** Folder path from an Explorer context-menu argument (Uri, Uri[], string, { resourceUri }). */
function resolveFolderArg(arg: unknown): string | undefined {
  if (arg instanceof vscode.Uri) {
    return arg.fsPath;
  }
  if (typeof arg === 'string' && arg.length > 0) {
    return arg;
  }
  if (Array.isArray(arg) && arg.length > 0) {
    return resolveFolderArg(arg[0]);
  }
  if (typeof arg === 'object' && arg !== null && 'resourceUri' in arg) {
    const uri = (arg as { resourceUri?: unknown }).resourceUri;
    if (uri instanceof vscode.Uri) {
      return uri.fsPath;
    }
  }
  return undefined;
}

async function getOrCreateClientId(
  context: vscode.ExtensionContext,
  log: (msg: string) => void,
): Promise<string> {
  try {
    const existing = await context.secrets.get(CLIENT_ID_SECRET_KEY);
    if (existing && existing.trim().length > 0) {
      return existing.trim();
    }
    const created = crypto.randomUUID();
    await context.secrets.store(CLIENT_ID_SECRET_KEY, created);
    return created;
  } catch (err) {
    log(`secrets unavailable (${errorMessage(err)}); using an ephemeral client id`);
    return crypto.randomUUID();
  }
}

/** Modal prompt used by the launcher when Linux user lingering is required for systemd-run. */
async function promptEnableLinger(): Promise<boolean> {
  const choice = await vscode.window.showWarningMessage(
    'Persistent Terminal Sessions wants to run its background daemon with systemd user lingering so sessions survive logout and SSH disconnect. Allow running "loginctl enable-linger"?',
    { modal: true },
    'Enable Lingering',
  );
  return choice === 'Enable Lingering';
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const output = vscode.window.createOutputChannel('Persistent Terminal Sessions');
  const log = (msg: string): void => {
    output.appendLine(`[${new Date().toISOString()}] ${msg}`);
  };
  context.subscriptions.push(output);

  const folders = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
  const workspaceId = computeWorkspaceId(folders);
  const workspaceRoot = folders[0] ?? os.homedir();
  const workspaceName =
    vscode.workspace.name ?? (folders.length > 0 ? path.basename(workspaceRoot) : 'no-workspace');
  const clientId = await getOrCreateClientId(context, log);
  let scratchDir: string | undefined;
  try {
    scratchDir = path.join(context.globalStorageUri.fsPath, 'tmp');
  } catch {
    scratchDir = undefined;
  }
  void sweepStaleTempArtifacts(
    scratchDir === undefined ? {} : { scratchDir },
  ).catch(() => undefined);
  const config = vscode.workspace.getConfiguration('persistentTerminals');
  const configuredInstanceId = config.get<string>('instanceId', '').trim();
  const pathCtx: PathContext | undefined =
    configuredInstanceId.length > 0 ? { instanceId: configuredInstanceId } : undefined;
  log(
    `Activating Persistent Terminal Sessions: workspaceId=${workspaceId} root=${workspaceRoot} clientId=${clientId.slice(0, 8)}… appRoot=${vscode.env.appRoot}`,
  );

  const client = new DaemonClient({
    daemonScriptPath: path.join(context.extensionPath, 'dist', 'daemon.js'),
    vscodeAppRoot: vscode.env.appRoot,
    linuxSpawnStrategy: config.get<PlatformSpawnStrategy>('linuxSpawnStrategy', 'auto'),
    onNeedLinger: promptEnableLinger,
    logger: log,
    ...(pathCtx === undefined ? {} : { pathCtx }),
  });

  const terminalManager = new TerminalManager({
    context,
    client,
    clientId,
    workspaceId,
    workspaceName,
    workspaceRoot,
    logger: log,
  });

  const treeProvider = new SessionsTreeProvider({
    client,
    workspaceId,
    logger: log,
    // Local-attachment tracking: only sessions hosted by THIS window count as attached.
    isAttachedLocally: (sessionId) => terminalManager.hasSession(sessionId),
  });
  const treeView = vscode.window.createTreeView<SessionTreeItem>(SESSIONS_VIEW_ID, {
    treeDataProvider: treeProvider,
    showCollapseAll: true,
  });
  context.subscriptions.push(treeView, treeProvider, terminalManager, client);
  context.subscriptions.push(terminalManager.registerTerminalProfileProvider());
  // Flip sidebar icons/context actions immediately when a terminal is attached or
  // detached locally (no waiting for the daemon-event refresh debounce).
  context.subscriptions.push(
    terminalManager.onDidChangeAttachments(() => treeProvider.refreshLocalState()),
  );

  const registerCommand = (
    commandId: string,
    handler: (...args: unknown[]) => Promise<void> | void,
  ): void => {
    context.subscriptions.push(
      vscode.commands.registerCommand(commandId, async (...args: unknown[]) => {
        try {
          await handler(...args);
        } catch (err) {
          const message = errorMessage(err);
          log(`Command ${commandId} failed: ${message}`);
          void vscode.window.showErrorMessage(`Persistent Terminal Sessions: ${message}`);
        }
      }),
    );
  };

  // ---- Commands (ids and viewItem context values match package.json exactly) ----

  registerCommand('persistentTerminals.newSession', async () => {
    await terminalManager.newSession({ cwd: workspaceRoot });
    await treeProvider.refresh();
  });

  registerCommand('persistentTerminals.openInFolder', async (arg) => {
    const folder = resolveFolderArg(arg);
    if (!folder) {
      void vscode.window.showWarningMessage(
        'Persistent Terminal Sessions: select a folder in the Explorer first.',
      );
      return;
    }
    const behavior = vscode.workspace
      .getConfiguration('persistentTerminals')
      .get<'create' | 'pick'>('explorerFolderBehavior', 'create');
    if (behavior === 'pick') {
      // pickOrCreateInFolder refreshes the tree itself (single refresh, no duplicate).
      await pickOrCreateInFolder(folder, workspaceId, client, treeProvider, terminalManager);
      return;
    }
    const sessions = await listSessionsForName(client, log);
    await terminalManager.newSession({
      cwd: folder,
      name: nextFolderSessionName(folder, sessions, workspaceId),
    });
    await treeProvider.refresh();
  });

  registerCommand('persistentTerminals.attachSession', async (arg) => {
    const sessionId = resolveSessionArg(arg);
    if (!sessionId) {
      return;
    }
    await terminalManager.attachSession(sessionId);
  });

  registerCommand('persistentTerminals.detachSession', async (arg) => {
    const sessionId = resolveSessionArg(arg);
    if (!sessionId) {
      return;
    }
    await terminalManager.detachSession(sessionId);
    await treeProvider.refresh();
  });

  registerCommand('persistentTerminals.newSessionHere', async (arg) => {
    const sessionId = resolveSessionArg(arg);
    const info = sessionId ? await terminalManager.lookupSession(sessionId) : undefined;
    const folder = info?.cwd ?? workspaceRoot;
    const sessions = await listSessionsForName(client, log);
    await terminalManager.newSession({
      cwd: folder,
      name: nextFolderSessionName(folder, sessions, workspaceId),
    });
    await treeProvider.refresh();
  });

  registerCommand('persistentTerminals.renameSession', async (arg) => {
    const sessionId = resolveSessionArg(arg);
    if (!sessionId) {
      return;
    }
    const current =
      (await terminalManager.lookupSession(sessionId))?.name ??
      treeProvider.findSession(sessionId)?.name ??
      '';
    const next = await vscode.window.showInputBox({
      prompt: 'New name for the persistent terminal session',
      value: current,
      validateInput: (value) => (value.trim().length === 0 ? 'Name cannot be empty' : undefined),
    });
    if (next === undefined) {
      return;
    }
    const trimmed = next.trim();
    if (trimmed.length === 0 || trimmed === current) {
      return;
    }
    await client.rename(sessionId, trimmed);
    await treeProvider.refresh();
  });

  registerCommand('persistentTerminals.killSession', async (arg) => {
    const sessionId = resolveSessionArg(arg);
    if (!sessionId) {
      return;
    }
    await terminalManager.killSession(sessionId);
    await treeProvider.refresh();
  });

  registerCommand('persistentTerminals.killAllDetached', async () => {
    await terminalManager.killAllDetached();
    await treeProvider.refresh();
  });

  registerCommand('persistentTerminals.copyCwd', async (arg) => {
    const sessionId = resolveSessionArg(arg);
    if (!sessionId) {
      return;
    }
    const cwd =
      (await terminalManager.lookupSession(sessionId))?.cwd ?? treeProvider.findSession(sessionId)?.cwd;
    if (!cwd) {
      void vscode.window.showWarningMessage(
        'Persistent Terminal Sessions: that session no longer exists (it may have exited).',
      );
      return;
    }
    await vscode.env.clipboard.writeText(cwd);
    vscode.window.setStatusBarMessage(`Copied working directory: ${cwd}`, 2500);
  });

  registerCommand('persistentTerminals.revealCwd', async (arg) => {
    const sessionId = resolveSessionArg(arg);
    if (!sessionId) {
      return;
    }
    const cwd =
      (await terminalManager.lookupSession(sessionId))?.cwd ?? treeProvider.findSession(sessionId)?.cwd;
    if (!cwd) {
      void vscode.window.showWarningMessage(
        'Persistent Terminal Sessions: that session no longer exists (it may have exited).',
      );
      return;
    }
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      void vscode.window.showWarningMessage(
        `Persistent Terminal Sessions: working directory no longer exists: ${cwd}`,
      );
      return;
    }
    const uri = vscode.Uri.file(cwd);
    const workspaceFolderPaths = (vscode.workspace.workspaceFolders ?? []).map(
      (folder) => folder.uri.fsPath,
    );
    const insideWorkspace =
      vscode.workspace.getWorkspaceFolder(uri) !== undefined ||
      findContainingFolder(cwd, workspaceFolderPaths) !== undefined;
    if (insideWorkspace) {
      await vscode.commands.executeCommand('revealInExplorer', uri);
      // revealInExplorer selects the folder in the Explorer tree but leaves it collapsed;
      // the built-in list.expand command (Right Arrow on the focused tree) expands the
      // just-revealed folder. Best-effort: an unknown command or unfocused list must
      // never fail the reveal itself.
      try {
        await vscode.commands.executeCommand('list.expand');
      } catch (err) {
        log(`list.expand after revealInExplorer failed: ${errorMessage(err)}`);
      }
      return;
    }
    const choice = await vscode.window.showWarningMessage(
      `Working directory is outside the current Explorer workspace: ${cwd}`,
      { modal: true },
      'Open Folder',
    );
    if (choice !== 'Open Folder') {
      return;
    }
    await vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: true });
  });

  registerCommand('persistentTerminals.refresh', async () => {
    await terminalManager.refreshProcessNames();
    await treeProvider.refresh();
  });

  registerCommand('persistentTerminals.reattachAll', async () => {
    await terminalManager.reattachAll();
    await treeProvider.refresh();
  });

  registerCommand('persistentTerminals.showDaemonLog', async () => {
    const logPath = getDaemonLogPath(pathCtx);
    if (!fs.existsSync(logPath)) {
      void vscode.window.showInformationMessage(
        `Persistent Terminal Sessions: no daemon log exists yet at ${logPath}.`,
      );
      return;
    }
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(logPath));
    await vscode.window.showTextDocument(doc, { preview: true });
  });

  registerCommand('persistentTerminals.stopDaemon', async () => {
    const choice = await vscode.window.showWarningMessage(
      'Stop the Persistent Terminal Sessions background daemon? This kills ALL persistent terminal sessions, including ones opened from other windows.',
      { modal: true },
      'Stop Daemon',
    );
    if (choice !== 'Stop Daemon') {
      return;
    }
    log('stopDaemon: shutting down daemon with killSessions=true');
    await client.shutdown(true);
    // The daemon broadcasts daemonShuttingDown, which closes our terminal tabs; suspend
    // event-driven refreshes (so none of them respawns the daemon) and clear the tree
    // locally — calling refresh() here would talk to the daemon again.
    treeProvider.suspend();
    treeProvider.clear();
  });

  // ---- Startup: proxies, session list, auto-reattach ----
  // `viewItem` context values (`sessionAttached` / `sessionDetached`) are set on each
  // SessionItem.contextValue, which is what package.json's inline icon `when` clauses read.

  const startup = (async (): Promise<void> => {
    // 1. Push whatever non-empty proxy targets the extension host env has right now.
    //    Absent variables are OMITTED (never sent as null) so we cannot wipe targets that
    //    only the bootstrap terminal / another path registered.
    const hostTargets = collectNonEmptyProxyTargets(process.env);
    if (Object.keys(hostTargets).length > 0) {
      try {
        const endpoints = await client.updateProxies(workspaceId, hostTargets);
        log(`IPC proxies ready: ${Object.keys(endpoints).join(', ') || 'none'}`);
      } catch (err) {
        log(`updateProxies failed at startup: ${errorMessage(err)}`);
      }
    }

    await treeProvider.refresh();

    // 2. Capture VS Code's integrated-terminal env (a hidden bootstrap terminal sees the
    //    real VSCODE_GIT_IPC_HANDLE and fresh IPC/SSH sockets) and merge its non-empty
    //    targets over the host ones, letting bootstrap values win per key.
    try {
      const bootstrap = await terminalManager.refreshBootstrapEnv();
      const mergedTargets = mergeProxyTargets(
        collectNonEmptyProxyTargets(process.env),
        collectNonEmptyProxyTargets(bootstrap?.env ?? {}),
      );
      if (Object.keys(mergedTargets).length > 0) {
        const endpoints = await client.updateProxies(workspaceId, mergedTargets);
        log(`IPC proxies refreshed from bootstrap env: ${Object.keys(endpoints).join(', ') || 'none'}`);
      }
    } catch (err) {
      log(`bootstrap env proxy refresh failed at startup: ${errorMessage(err)}`);
    }

    try {
      await terminalManager.autoReattach();
      await treeProvider.refresh();
    } catch (err) {
      log(`autoReattach failed: ${errorMessage(err)}`);
    }
  })();
  // Startup runs in the background; attach a handler so a failure can never surface as
  // an unhandled rejection (deactivate deliberately does not await this promise).
  void startup.catch((err: unknown) => {
    log(`startup failed: ${errorMessage(err)}`);
  });

  deactivateHandler = async (): Promise<void> => {
    // NEVER await startup here: a hung bootstrap terminal or autoReattach must not stall
    // VS Code shutdown (deactivate blocks window close). The daemon socket drop itself
    // detaches sessions daemon-side, so a short bounded budget is safe.
    await raceWithTimeout(terminalManager.shutdown(), SHUTDOWN_TIMEOUT_MS);
    client.dispose();
    log('Deactivated Persistent Terminal Sessions (sessions detached, left running).');
  };
}

/** Races a best-effort promise against a timeout, clearing the timer on whichever wins. */
function raceWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
  });
  return Promise.race([
    promise.catch(() => {
      // Best-effort shutdown on deactivate; never throw.
    }),
    timeout,
  ]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

async function listSessionsForName(
  client: DaemonClient,
  log: (msg: string) => void,
): Promise<SessionInfo[]> {
  try {
    return await client.list();
  } catch (err) {
    log(`Failed to list sessions while choosing a folder terminal name: ${errorMessage(err)}`);
    return [];
  }
}

async function pickOrCreateInFolder(
  folder: string,
  workspaceId: string,
  client: DaemonClient,
  treeProvider: SessionsTreeProvider,
  terminalManager: TerminalManager,
): Promise<void> {
  const target = normalizeFsPath(folder);
  const sessions = await client.list();
  const inFolder = sessions.filter(
    (session) => session.alive && normalizeFsPath(session.cwd) === target,
  );
  const newSessionName = nextFolderSessionName(folder, sessions, workspaceId);

  // Nothing to pick from: create a folder-named session directly (no 1-item QuickPick).
  if (inFolder.length === 0) {
    await terminalManager.newSession({ cwd: folder, name: newSessionName });
    await treeProvider.refresh();
    return;
  }

  interface FolderPick extends vscode.QuickPickItem {
    sessionId?: string;
  }

  const picks: FolderPick[] = inFolder.map((session) => ({
    label: `$(terminal) ${session.name}`,
    description: attachmentStateLabel(session, terminalManager.hasSession(session.id)),
    detail: session.cwd,
    sessionId: session.id,
  }));
  picks.push({ label: '$(add) New persistent terminal', description: folder });

  const choice = await vscode.window.showQuickPick(picks, {
    placeHolder: `Persistent terminal in ${folder}`,
  });
  if (!choice) {
    return;
  }
  if (choice.sessionId) {
    await terminalManager.attachSession(choice.sessionId);
  } else {
    await terminalManager.newSession({ cwd: folder, name: newSessionName });
  }
  await treeProvider.refresh();
}

export async function deactivate(): Promise<void> {
  const handler = deactivateHandler;
  deactivateHandler = undefined;
  if (!handler) {
    return;
  }
  try {
    await handler();
  } catch {
    // Best-effort cleanup on shutdown; never throw from deactivate.
  }
}
