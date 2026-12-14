import fs from 'node:fs';
import path from 'node:path';
import { getMetadataStorePath, type PathContext } from '../common/paths.js';
import type { ClientLayoutState } from '../common/types.js';

interface StoredMetadata {
  clientStates: Record<string, ClientLayoutState>;
}

export interface MetadataStoreOptions {
  pathCtx?: PathContext;
  filePath?: string;
  logger?: (msg: string) => void;
}

function makeStateKey(clientId: string, workspaceId: string): string {
  return `${clientId}::${workspaceId}`;
}

function cloneClientLayoutState(state: ClientLayoutState): ClientLayoutState {
  return {
    clientId: state.clientId,
    workspaceId: state.workspaceId,
    attachedSessionIds: [...state.attachedSessionIds],
    ...(state.activeSessionId !== undefined
      ? { activeSessionId: state.activeSessionId }
      : {}),
    updatedAt: state.updatedAt,
  };
}

function isValidClientLayoutState(value: unknown): value is ClientLayoutState {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.clientId === 'string' &&
    typeof obj.workspaceId === 'string' &&
    Array.isArray(obj.attachedSessionIds) &&
    obj.attachedSessionIds.every((item) => typeof item === 'string') &&
    (obj.activeSessionId === undefined || typeof obj.activeSessionId === 'string') &&
    typeof obj.updatedAt === 'number'
  );
}

export class MetadataStore {
  public readonly filePath: string;
  private readonly logger?: (msg: string) => void;
  private clientStates: Record<string, ClientLayoutState> = {};

  constructor(options?: MetadataStoreOptions) {
    this.filePath = options?.filePath ?? getMetadataStorePath(options?.pathCtx);
    this.logger = options?.logger;
    this.load();
  }

  public load(): void {
    if (!fs.existsSync(this.filePath)) {
      this.clientStates = {};
      return;
    }

    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      if (raw.trim().length === 0) {
        this.clientStates = {};
        return;
      }

      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        typeof (parsed as Record<string, unknown>).clientStates !== 'object' ||
        (parsed as Record<string, unknown>).clientStates === null
      ) {
        this.logger?.(
          `MetadataStore: unexpected format in ${this.filePath}, starting fresh`,
        );
        this.clientStates = {};
        return;
      }

      const loaded: Record<string, ClientLayoutState> = {};
      const entries = Object.entries(
        (parsed as { clientStates: Record<string, unknown> }).clientStates,
      );
      for (const [key, value] of entries) {
        if (isValidClientLayoutState(value)) {
          loaded[key] = cloneClientLayoutState(value);
        }
      }
      this.clientStates = loaded;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger?.(
        `MetadataStore: failed to load ${this.filePath} (${message}), starting fresh`,
      );
      this.clientStates = {};
    }
  }

  public getClientState(
    clientId: string,
    workspaceId: string,
  ): ClientLayoutState | null {
    const key = makeStateKey(clientId, workspaceId);
    const existing = this.clientStates[key];
    return existing ? cloneClientLayoutState(existing) : null;
  }

  public setClientState(state: ClientLayoutState): void {
    const key = makeStateKey(state.clientId, state.workspaceId);
    const normalized: ClientLayoutState = {
      clientId: state.clientId,
      workspaceId: state.workspaceId,
      attachedSessionIds: [...state.attachedSessionIds],
      ...(state.activeSessionId !== undefined
        ? { activeSessionId: state.activeSessionId }
        : {}),
      updatedAt: Number.isFinite(state.updatedAt) ? state.updatedAt : Date.now(),
    };
    this.clientStates[key] = normalized;
    this.save();
  }

  public deleteClientState(clientId: string, workspaceId: string): boolean {
    const key = makeStateKey(clientId, workspaceId);
    if (!(key in this.clientStates)) {
      return false;
    }
    delete this.clientStates[key];
    this.save();
    return true;
  }

  public listClientStates(): ClientLayoutState[] {
    return Object.values(this.clientStates).map(cloneClientLayoutState);
  }

  private save(): void {
    const payload: StoredMetadata = {
      clientStates: this.clientStates,
    };
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });

    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
      try {
        fs.renameSync(tmpPath, this.filePath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
          fs.writeFileSync(this.filePath, serialized, {
            encoding: 'utf8',
            mode: 0o600,
          });
          try {
            fs.unlinkSync(tmpPath);
          } catch {
            // Best-effort cleanup of temp file.
          }
        } else {
          throw err;
        }
      }
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        // Best-effort cleanup.
      }
      const message = err instanceof Error ? err.message : String(err);
      this.logger?.(`MetadataStore: failed to save ${this.filePath}: ${message}`);
    }
  }
}
