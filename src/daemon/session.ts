import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  Terminal,
  type IDisposable,
  type ITerminalAddon,
} from '@xterm/headless';
import { SerializeAddon } from '@xterm/addon-serialize';
import type {
  CreateSessionParams,
  Osc633State,
  SessionInfo,
} from '../common/types.js';
import {
  applyOsc633Sequence,
  buildOscReplayPrefix,
  cloneOsc633State,
  createInitialOsc633State,
  parseOsc7Cwd,
} from './osc633.js';
import { extractCommandProcessName, inspectProcess } from './processInfo.js';
import type { IPty, IWindowsPtyForkOptions, PtyModule } from './ptyLoader.js';

export const SESSION_ID_ENV_KEY = 'PERSISTENT_TERMINALS_SESSION_ID';

/** Soft cap for attach snapshots; keeps JSON NDJSON frames well below the 32 MiB decoder limit. */
export const MAX_ATTACH_SNAPSHOT_BYTES = 8 * 1024 * 1024;
export const TRUNCATED_SNAPSHOT_NOTICE = '[... earlier output truncated ...]\r\n';

export function trimOversizedSnapshot(
  snapshot: string,
  maxBytes: number = MAX_ATTACH_SNAPSHOT_BYTES,
): string {
  if (Buffer.byteLength(snapshot, 'utf8') <= maxBytes) {
    return snapshot;
  }
  const noticeBytes = Buffer.byteLength(TRUNCATED_SNAPSHOT_NOTICE, 'utf8');
  if (maxBytes <= noticeBytes) {
    return TRUNCATED_SNAPSHOT_NOTICE.slice(0, Math.max(0, maxBytes));
  }
  const budget = maxBytes - noticeBytes;
  const buf = Buffer.from(snapshot, 'utf8');
  let start = Math.max(0, buf.length - budget);
  // Never start in the middle of a multi-byte UTF-8 sequence.
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  let tail = buf.subarray(start).toString('utf8');
  // Drop the partial first line so the replayed snapshot starts on a line boundary.
  const firstNewline = tail.indexOf('\n');
  if (firstNewline !== -1) {
    tail = tail.slice(firstNewline + 1);
  }
  return TRUNCATED_SNAPSHOT_NOTICE + tail;
}

/** Attach failure during session shutdown/detach. */
export class SessionAttachError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'SessionAttachError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Raised for an older pending attach that a newer attach on the same connection replaced. */
export class AttachSupersededError extends SessionAttachError {
  constructor() {
    super('ATTACH_SUPERSEDED', 'superseded by a newer attach');
    this.name = 'AttachSupersededError';
  }
}

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const DEFAULT_SCROLLBACK_LINES = 10_000;
const MIN_SCROLLBACK_LINES = 100;
const MAX_SCROLLBACK_LINES = 100_000;

export interface ManagedSessionOptions {
  id: string;
  params: CreateSessionParams;
  ptyModule: PtyModule;
  proxyEnv?: Record<string, string>;
  onExit?: (session: ManagedSession, exitCode: number, signal?: number) => void;
  onMetadataChange?: (session: ManagedSession) => void;
  logger?: (msg: string) => void;
}

export interface AttachOptions {
  cols?: number;
  rows?: number;
  replay?: boolean;
}

export interface AttachResult {
  session: SessionInfo;
  snapshot: string;
  osc633: Osc633State;
}

interface PendingAttach {
  connId: string;
  buffer: string[];
  canceled: boolean;
  reject: (err: Error) => void;
}

function clampDimension(value: number | undefined, min: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.trunc(value));
}

function clampScrollback(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_SCROLLBACK_LINES;
  }
  return Math.max(
    MIN_SCROLLBACK_LINES,
    Math.min(MAX_SCROLLBACK_LINES, Math.trunc(value)),
  );
}

function resolveDefaultShell(): string {
  if (process.platform === 'win32') {
    return process.env.COMSPEC?.trim() || 'cmd.exe';
  }
  return process.env.SHELL?.trim() || '/bin/sh';
}

function resolveInitialCwd(requestedCwd: string): string {
  const trimmed = requestedCwd.trim();
  if (trimmed.length > 0) {
    try {
      if (fs.statSync(trimmed).isDirectory()) {
        return trimmed;
      }
    } catch {
      // Fall back to home directory when requested CWD does not exist.
    }
  }
  return os.homedir();
}

function defaultSessionName(shell: string): string {
  const base = shell.includes('\\')
    ? path.win32.basename(shell)
    : path.posix.basename(shell);
  return base.trim() || 'terminal';
}

function setEnvEntry(
  env: Record<string, string>,
  key: string,
  val: string,
): void {
  if (process.platform === 'win32') {
    const lower = key.toLowerCase();
    for (const existingKey of Object.keys(env)) {
      if (existingKey !== key && existingKey.toLowerCase() === lower) {
        delete env[existingKey];
      }
    }
  }
  env[key] = val;
}

function buildSpawnEnv(
  sessionId: string,
  extraEnv?: Record<string, string>,
  proxyEnv?: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {};

  for (const [key, val] of Object.entries(process.env)) {
    if (val !== undefined && key.toUpperCase() !== 'ELECTRON_RUN_AS_NODE') {
      env[key] = val;
    }
  }

  if (extraEnv) {
    for (const [key, val] of Object.entries(extraEnv)) {
      if (val !== undefined) {
        setEnvEntry(env, key, val);
      }
    }
  }

  if (proxyEnv) {
    for (const [key, val] of Object.entries(proxyEnv)) {
      if (val !== undefined) {
        setEnvEntry(env, key, val);
      }
    }
  }

  if (process.platform !== 'win32') {
    if (!env.TERM) {
      env.TERM = 'xterm-256color';
    }
    if (!env.COLORTERM) {
      env.COLORTERM = 'truecolor';
    }
  }

  setEnvEntry(env, SESSION_ID_ENV_KEY, sessionId);
  return env;
}

export class ManagedSession {
  public readonly id: string;
  public readonly workspaceId: string;
  public readonly workspaceName: string;
  public readonly initialCwd: string;
  public readonly shell: string;
  public readonly createdAt: number;

  private name: string;
  private cwd: string;
  private processName: string;
  private title = '';
  private cols: number;
  private rows: number;
  private lastActivityAt: number;
  private alive = true;
  private disposed = false;

  /** `defaultSessionName(this.shell)`: what `processName` reverts to at an idle prompt. */
  private readonly defaultProcessName: string;
  /**
   * Windows-only: executable name derived from the OSC 633 command line while a command
   * is running (`633;C`), cleared when it finishes (`633;D`). `node-pty` on Windows only
   * exposes a static `pty.process`, so this is how the foreground command is tracked.
   */
  private oscForegroundProcessName?: string;

  /** Nonce the shell was launched with; in-memory only (same lifetime as the PTY). */
  private readonly shellIntegrationNonce?: string;

  private readonly scrollbackLines: number;
  private readonly pty: IPty;
  private readonly xterm: Terminal;
  private readonly serializeAddon: SerializeAddon;
  private readonly osc633: Osc633State = createInitialOsc633State();

  private readonly clients = new Map<string, (data: string) => void>();
  private readonly pendingAttaches = new Set<PendingAttach>();
  private readonly disposables: IDisposable[] = [];
  private readonly onExitCallback?: (
    session: ManagedSession,
    exitCode: number,
    signal?: number,
  ) => void;
  private readonly onMetadataChange?: (session: ManagedSession) => void;
  private readonly logger?: (msg: string) => void;

  constructor(options: ManagedSessionOptions) {
    const { id, params, ptyModule, proxyEnv } = options;

    this.id = id;
    this.workspaceId = params.workspaceId;
    this.workspaceName = params.workspaceName;
    this.shell = params.shell?.trim() || resolveDefaultShell();
    this.name = params.name?.trim() || defaultSessionName(this.shell);
    this.initialCwd = resolveInitialCwd(params.cwd);
    this.cwd = this.initialCwd;
    this.defaultProcessName = defaultSessionName(this.shell);
    this.processName = this.defaultProcessName;
    const nonce = params.shellIntegrationNonce?.trim();
    this.shellIntegrationNonce = nonce !== undefined && nonce.length > 0 ? nonce : undefined;
    this.cols = clampDimension(params.cols, 2, DEFAULT_COLS);
    this.rows = clampDimension(params.rows, 1, DEFAULT_ROWS);
    this.scrollbackLines = clampScrollback(params.scrollbackLines);
    this.createdAt = Date.now();
    this.lastActivityAt = this.createdAt;
    this.onExitCallback = options.onExit;
    this.onMetadataChange = options.onMetadataChange;
    this.logger = options.logger;

    const env = buildSpawnEnv(this.id, params.env, proxyEnv);
    const ptyOptions: IWindowsPtyForkOptions = {
      // `name` is the Unix TERM value, but Windows node-pty exposes `options.name`
      // verbatim as `pty.process` — pass the shell basename there instead of
      // 'xterm-256color' so `processName` is meaningful on Windows.
      name: process.platform === 'win32' ? this.defaultProcessName : 'xterm-256color',
      cols: this.cols,
      rows: this.rows,
      cwd: this.initialCwd,
      env,
      ...(process.platform === 'win32' ? { useConpty: true } : {}),
    };

    // Construct the terminal mirror BEFORE spawning the PTY so a constructor failure can
    // never leave a live shell behind; if spawn throws, dispose both constructed objects.
    const xterm = new Terminal({
      cols: this.cols,
      rows: this.rows,
      scrollback: this.scrollbackLines,
      allowProposedApi: true,
    });
    const serializeAddon = new SerializeAddon();
    // @xterm/addon-serialize types reference the optional `@xterm/xterm` peer, while the
    // daemon runs against `@xterm/headless`; bridge the structural addon interface once here.
    xterm.loadAddon(serializeAddon as unknown as ITerminalAddon);

    let pty: IPty;
    try {
      pty = ptyModule.spawn(this.shell, params.args ?? [], ptyOptions);
    } catch (err) {
      try {
        serializeAddon.dispose();
      } catch {
        // Best-effort cleanup.
      }
      try {
        xterm.dispose();
      } catch {
        // Best-effort cleanup.
      }
      throw err;
    }
    this.xterm = xterm;
    this.serializeAddon = serializeAddon;
    this.pty = pty;

    this.disposables.push(
      this.xterm.parser.registerOscHandler(633, (data) => {
        const wasInCommand = this.osc633.inCommand;
        const previousCommandLine = this.osc633.commandLine;
        const res = applyOsc633Sequence(this.osc633, data, this.shellIntegrationNonce);
        const processNameChanged = this.applyOscProcessName(wasInCommand, previousCommandLine);
        if (res.cwdChanged && res.cwdChanged !== this.cwd) {
          this.cwd = res.cwdChanged;
          this.onMetadataChange?.(this);
        } else if (res.changed || processNameChanged) {
          this.onMetadataChange?.(this);
        }
        return true;
      }),
    );

    this.disposables.push(
      this.xterm.parser.registerOscHandler(7, (data) => {
        const parsedCwd = parseOsc7Cwd(data);
        if (parsedCwd && parsedCwd !== this.cwd) {
          this.cwd = parsedCwd;
          this.osc633.cwd = parsedCwd;
          this.osc633.properties.Cwd = parsedCwd;
          this.onMetadataChange?.(this);
        }
        return true;
      }),
    );

    this.disposables.push(
      this.xterm.onTitleChange((newTitle) => {
        if (newTitle !== this.title) {
          this.title = newTitle;
          this.osc633.title = newTitle;
          this.onMetadataChange?.(this);
        }
      }),
    );

    this.disposables.push(
      this.pty.onData((data) => {
        this.handlePtyData(data);
      }),
    );

    this.disposables.push(
      this.pty.onExit(({ exitCode, signal }) => {
        this.alive = false;
        this.cancelAllPendingAttaches(new Error(`Session ${this.id} exited`));
        this.onExitCallback?.(this, exitCode, signal);
      }),
    );
  }

  public isAlive(): boolean {
    return this.alive && !this.disposed;
  }

  public getPid(): number {
    return this.pty.pid;
  }

  public getInfo(): SessionInfo {
    return {
      id: this.id,
      name: this.name,
      workspaceId: this.workspaceId,
      workspaceName: this.workspaceName,
      cwd: this.cwd,
      initialCwd: this.initialCwd,
      shell: this.shell,
      pid: this.pty.pid,
      processName: this.processName,
      title: this.title,
      cols: this.cols,
      rows: this.rows,
      createdAt: this.createdAt,
      lastActivityAt: this.lastActivityAt,
      attachedClients: this.clients.size,
      alive: this.alive,
      ...(this.shellIntegrationNonce === undefined
        ? {}
        : { shellIntegrationNonce: this.shellIntegrationNonce }),
    };
  }

  public attach(
    connId: string,
    onOutput: (data: string) => void,
    options?: AttachOptions,
  ): Promise<AttachResult> {
    if (this.disposed || !this.alive) {
      return Promise.reject(new Error(`Session ${this.id} is no longer alive`));
    }

    this.cancelPendingAttachForConn(connId, new AttachSupersededError());

    if (options?.cols !== undefined || options?.rows !== undefined) {
      const targetCols = options.cols ?? this.cols;
      const targetRows = options.rows ?? this.rows;
      this.resize(targetCols, targetRows);
    }

    if (options?.replay === false) {
      this.clients.set(connId, onOutput);
      return Promise.resolve({
        session: this.getInfo(),
        snapshot: '',
        osc633: cloneOsc633State(this.osc633),
      });
    }

    return new Promise<AttachResult>((resolve, reject) => {
      const pending: PendingAttach = {
        connId,
        buffer: [],
        canceled: false,
        reject,
      };
      this.pendingAttaches.add(pending);

      this.xterm.write('', () => {
        this.pendingAttaches.delete(pending);

        if (pending.canceled) {
          return;
        }
        if (this.disposed || !this.alive) {
          reject(new Error(`Session ${this.id} ended during attach`));
          return;
        }

        let rawSnapshot = '';
        try {
          rawSnapshot = this.serializeAddon.serialize({
            scrollback: this.scrollbackLines,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.logger?.(
            `Session ${this.id}: serialize failed during attach: ${message}`,
          );
        }

        const prefix = buildOscReplayPrefix(this.osc633, this.title);
        const trailing = pending.buffer.length > 0 ? pending.buffer.join('') : '';
        const snapshot = trimOversizedSnapshot(prefix + rawSnapshot + trailing);

        this.clients.set(connId, onOutput);

        resolve({
          session: this.getInfo(),
          snapshot,
          osc633: cloneOsc633State(this.osc633),
        });
      });
    });
  }

  /**
   * Detaches a client listener from this session. NEVER kills the underlying PTY.
   */
  public detach(connId: string): boolean {
    this.cancelPendingAttachForConn(
      connId,
      new SessionAttachError('ATTACH_CANCELED', `Attach canceled for connection ${connId}`),
    );
    return this.clients.delete(connId);
  }

  public writeInput(data: string): void {
    if (!this.alive || this.disposed) {
      return;
    }
    this.lastActivityAt = Date.now();
    this.pty.write(data);
  }

  public resize(cols: number, rows: number): void {
    if (!Number.isFinite(cols) || !Number.isFinite(rows)) {
      return;
    }
    const nextCols = clampDimension(cols, 2, this.cols);
    const nextRows = clampDimension(rows, 1, this.rows);
    if (nextCols === this.cols && nextRows === this.rows) {
      return;
    }

    this.cols = nextCols;
    this.rows = nextRows;

    if (this.alive && !this.disposed) {
      try {
        this.pty.resize(nextCols, nextRows);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger?.(`Session ${this.id}: pty.resize failed: ${message}`);
      }
    }

    if (!this.disposed) {
      try {
        this.xterm.resize(nextCols, nextRows);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger?.(`Session ${this.id}: xterm.resize failed: ${message}`);
      }
    }
  }

  public rename(name: string): void {
    const trimmed = name.trim();
    if (trimmed.length > 0) {
      this.name = trimmed;
    }
  }

  public kill(signal?: string): void {
    if (!this.alive) {
      return;
    }
    try {
      if (process.platform === 'win32') {
        this.pty.kill();
      } else if (signal) {
        this.pty.kill(signal);
      } else {
        this.pty.kill();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger?.(`Session ${this.id}: pty.kill failed: ${message}`);
    }
  }

  public async refreshProcessInfo(): Promise<boolean> {
    if (!this.alive || this.disposed) {
      return false;
    }

    let ptyProcessName: string | undefined;
    try {
      ptyProcessName = this.pty.process;
    } catch {
      ptyProcessName = undefined;
    }

    const info = await inspectProcess(
      this.pty.pid,
      ptyProcessName,
      process.platform,
    );

    let changed = false;
    if (info.processName && info.processName !== this.processName) {
      // On Windows the OSC 633 command name is authoritative while a command is running;
      // the polled `pty.process` value (shell name, or a placeholder) must not clobber it.
      const protectedByOsc =
        process.platform === 'win32' &&
        this.osc633.inCommand &&
        this.oscForegroundProcessName !== undefined;
      if (!protectedByOsc) {
        this.processName = info.processName;
        changed = true;
      }
    }
    if (info.cwd && info.cwd !== this.cwd) {
      this.cwd = info.cwd;
      this.osc633.cwd = info.cwd;
      this.osc633.properties.Cwd = info.cwd;
      changed = true;
    }
    return changed;
  }

  /**
   * Windows-only: `node-pty` reports a static `pty.process`, so the foreground command
   * name is derived from OSC 633 (`633;E` command line while `inCommand`; reverted to the
   * shell basename when `633;D` / the prompt returns).
   */
  private applyOscProcessName(
    wasInCommand: boolean,
    previousCommandLine: string | undefined,
  ): boolean {
    if (process.platform !== 'win32') {
      return false;
    }
    const commandLine = this.osc633.commandLine;
    if (!this.osc633.inCommand) {
      this.oscForegroundProcessName = undefined;
    } else if (!wasInCommand || commandLine !== previousCommandLine) {
      this.oscForegroundProcessName =
        commandLine === undefined ? undefined : extractCommandProcessName(commandLine);
    }
    const nextProcessName =
      this.osc633.inCommand && this.oscForegroundProcessName !== undefined
        ? this.oscForegroundProcessName
        : this.defaultProcessName;
    if (nextProcessName !== this.processName) {
      this.processName = nextProcessName;
      return true;
    }
    return false;
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.clients.clear();
    this.cancelAllPendingAttaches(new Error(`Session ${this.id} disposed`));

    for (const disposable of this.disposables.splice(0)) {
      try {
        disposable.dispose();
      } catch {
        // Best-effort cleanup.
      }
    }

    try {
      this.serializeAddon.dispose();
    } catch {
      // Best-effort cleanup.
    }

    try {
      this.xterm.dispose();
    } catch {
      // Best-effort cleanup.
    }
  }

  private handlePtyData(data: string): void {
    if (this.disposed) {
      return;
    }

    this.lastActivityAt = Date.now();
    this.xterm.write(data);

    for (const pending of this.pendingAttaches) {
      if (!pending.canceled) {
        pending.buffer.push(data);
      }
    }

    for (const [connId, onOutput] of this.clients) {
      try {
        onOutput(data);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger?.(
          `Session ${this.id}: output callback failed for ${connId}: ${message}`,
        );
      }
    }
  }

  private cancelPendingAttachForConn(connId: string, reason: Error): void {
    for (const pending of this.pendingAttaches) {
      if (pending.connId === connId && !pending.canceled) {
        pending.canceled = true;
        this.pendingAttaches.delete(pending);
        pending.reject(reason);
      }
    }
  }

  private cancelAllPendingAttaches(reason: Error): void {
    for (const pending of this.pendingAttaches) {
      if (!pending.canceled) {
        pending.canceled = true;
        pending.reject(reason);
      }
    }
    this.pendingAttaches.clear();
  }
}
