/**
 * Minimal in-memory `vscode` API mock for unit-testing `TerminalManager` without an
 * extension host. Loaded through `vi.mock('vscode', ...)`.
 */

export interface DisposableLike {
  dispose(): void;
}

export class MockDisposable implements DisposableLike {
  public disposed = false;
  public dispose(): void {
    this.disposed = true;
  }
}

export class MockEventEmitter<T> {
  private readonly listeners = new Set<(value: T) => void>();
  public readonly event = (listener: (value: T) => void): DisposableLike => {
    this.listeners.add(listener);
    return {
      dispose: (): void => {
        this.listeners.delete(listener);
      },
    };
  };

  public fire(value: T): void {
    for (const listener of [...this.listeners]) {
      listener(value);
    }
  }

  public dispose(): void {
    this.listeners.clear();
  }

  public get listenerCount(): number {
    return this.listeners.size;
  }
}

export class MockThemeIcon {
  public readonly id: string;
  constructor(id: string) {
    this.id = id;
  }
}

export class MockTerminalProfile {
  public readonly options: unknown;
  constructor(options: unknown) {
    this.options = options;
  }
}

export { MockDisposable as Disposable, MockEventEmitter as EventEmitter, MockThemeIcon as ThemeIcon, MockTerminalProfile as TerminalProfile };

export interface TerminalDimensionsLike {
  columns: number;
  rows: number;
}

export interface PseudoterminalLike {
  open(dimensions: TerminalDimensionsLike | undefined): void;
  close?(): void;
  setDimensions?(dimensions: TerminalDimensionsLike): void;
  handleInput?(data: string): void;
  onDidWrite(listener: (data: string) => void): DisposableLike;
  onDidClose(listener: (code: number | void) => void): DisposableLike;
  onDidChangeName(listener: (name: string) => void): DisposableLike;
}

function isPseudoterminal(value: unknown): value is PseudoterminalLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { open?: unknown }).open === 'function' &&
    typeof (value as { onDidWrite?: unknown }).onDidWrite === 'function'
  );
}

export class MockTerminal {
  public readonly creationOptions: Record<string, unknown>;
  public readonly showCalls: Array<boolean | undefined> = [];
  public disposed = false;
  private opened = false;

  constructor(options: Record<string, unknown>) {
    this.creationOptions = options;
  }

  public get pty(): unknown {
    return this.creationOptions['pty'];
  }

  public show(preserveFocus?: boolean): void {
    this.showCalls.push(preserveFocus);
    state.showCalls.push({ terminal: this, preserveFocus });
    // Real VS Code instantiates the pseudoterminal (calling open()) once the terminal is
    // shown; mirror that so tests exercise the attach lifecycle triggered by show().
    if (!this.opened && isPseudoterminal(this.creationOptions['pty'])) {
      this.opened = true;
      this.creationOptions['pty'].open({ columns: 80, rows: 24 });
    }
  }

  public hide(): void {
    // no-op
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    fireDidCloseTerminal(this);
  }
}

export interface CreateTerminalCall {
  terminal: MockTerminal;
  options: Record<string, unknown>;
}

export interface ShowCall {
  terminal: MockTerminal;
  preserveFocus: boolean | undefined;
}

export interface VscodeMockState {
  terminals: MockTerminal[];
  createTerminalCalls: CreateTerminalCall[];
  showCalls: ShowCall[];
  closeListeners: Set<(terminal: MockTerminal) => void>;
  openListeners: Set<(terminal: MockTerminal) => void>;
  activeListeners: Set<(terminal: MockTerminal | undefined) => void>;
  settings: Record<string, unknown>;
  appRoot: string;
  shell: string;
  informationMessages: string[];
  warningMessages: string[];
  errorMessages: string[];
  warningResponse: string | undefined;
}

export const DEFAULT_SETTINGS: Readonly<Record<string, unknown>> = {
  autoReattachOnStartup: true,
  scrollbackLines: 10000,
  shell: '',
  shellArgs: [],
  explorerFolderBehavior: 'create',
  confirmKillBusy: true,
  enableShellIntegration: true,
  linuxSpawnStrategy: 'auto',
  instanceId: '',
};

export const state: VscodeMockState = {
  terminals: [],
  createTerminalCalls: [],
  showCalls: [],
  closeListeners: new Set(),
  openListeners: new Set(),
  activeListeners: new Set(),
  settings: { ...DEFAULT_SETTINGS },
  appRoot: '',
  shell: '',
  informationMessages: [],
  warningMessages: [],
  errorMessages: [],
  warningResponse: undefined,
};

export interface ResetOptions {
  appRoot?: string;
  shell?: string;
  settings?: Record<string, unknown>;
}

export function resetVscodeMock(options: ResetOptions = {}): void {
  state.terminals = [];
  state.createTerminalCalls = [];
  state.showCalls = [];
  state.closeListeners.clear();
  state.openListeners.clear();
  state.activeListeners.clear();
  state.settings = { ...DEFAULT_SETTINGS, ...(options.settings ?? {}) };
  state.appRoot = options.appRoot ?? '';
  state.shell = options.shell ?? '';
  state.informationMessages = [];
  state.warningMessages = [];
  state.errorMessages = [];
  state.warningResponse = undefined;
}

export function fireDidCloseTerminal(terminal: MockTerminal): void {
  for (const listener of [...state.closeListeners]) {
    listener(terminal);
  }
}

export function fireDidOpenTerminal(terminal: MockTerminal): void {
  for (const listener of [...state.openListeners]) {
    listener(terminal);
  }
}

export function fireDidChangeActiveTerminal(terminal: MockTerminal | undefined): void {
  for (const listener of [...state.activeListeners]) {
    listener(terminal);
  }
}

function registerListener<T>(
  set: Set<(value: T) => void>,
  listener: (value: T) => void,
): DisposableLike {
  set.add(listener);
  return {
    dispose: (): void => {
      set.delete(listener);
    },
  };
}

function createTerminal(options: unknown): MockTerminal {
  const normalized: Record<string, unknown> =
    typeof options === 'object' && options !== null
      ? { ...(options as Record<string, unknown>) }
      : { name: String(options) };
  const terminal = new MockTerminal(normalized);
  state.terminals.push(terminal);
  state.createTerminalCalls.push({ terminal, options: normalized });
  fireDidOpenTerminal(terminal);
  return terminal;
}

export const window = {
  createTerminal,

  onDidCloseTerminal: (listener: (terminal: MockTerminal) => void): DisposableLike =>
    registerListener(state.closeListeners, listener),

  onDidOpenTerminal: (listener: (terminal: MockTerminal) => void): DisposableLike =>
    registerListener(state.openListeners, listener),

  onDidChangeActiveTerminal: (
    listener: (terminal: MockTerminal | undefined) => void,
  ): DisposableLike => registerListener(state.activeListeners, listener),

  showInformationMessage: (message: string, ..._items: unknown[]): Promise<string | undefined> => {
    state.informationMessages.push(message);
    return Promise.resolve(undefined);
  },

  showWarningMessage: (message: string, ..._items: unknown[]): Promise<string | undefined> => {
    state.warningMessages.push(message);
    return Promise.resolve(state.warningResponse);
  },

  showErrorMessage: (message: string, ..._items: unknown[]): Promise<string | undefined> => {
    state.errorMessages.push(message);
    return Promise.resolve(undefined);
  },

  setStatusBarMessage: (..._args: unknown[]): DisposableLike => ({
    dispose: (): void => undefined,
  }),

  createOutputChannel: (
    name: string,
  ): { name: string; appendLine: (line: string) => void; dispose: () => void; show: () => void } => ({
    name,
    appendLine: (): void => undefined,
    dispose: (): void => undefined,
    show: (): void => undefined,
  }),

  registerTerminalProfileProvider: (_id: string, _provider: unknown): DisposableLike => ({
    dispose: (): void => undefined,
  }),
};

export const workspace = {
  getConfiguration: (
    _section?: string,
  ): { get: <T>(key: string, defaultValue?: T) => T } => ({
    get: <T>(key: string, defaultValue?: T): T => {
      if (Object.prototype.hasOwnProperty.call(state.settings, key)) {
        return state.settings[key] as T;
      }
      return defaultValue as T;
    },
  }),
  workspaceFolders: [] as Array<{ uri: { fsPath: string } }>,
};

export const env = {
  get appRoot(): string {
    return state.appRoot;
  },
  get shell(): string {
    return state.shell;
  },
  appName: 'Visual Studio Code',
  isRemote: false,
  clipboard: {
    writeText: async (_value: string): Promise<void> => undefined,
  },
};

export const version = '1.95.0';
