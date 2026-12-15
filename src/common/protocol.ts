import { StringDecoder } from 'node:string_decoder';
import type {
  ClientLayoutState,
  CreateSessionParams,
  Osc633State,
  ProxyEndpoints,
  ProxyTargets,
  SessionInfo,
} from './types.js';

export const PROTOCOL_VERSION = 1;
export const DEFAULT_MAX_LINE_BYTES = 32 * 1024 * 1024; // 32 MiB

// ---- Client -> Daemon requests ----

export interface PingRequest {
  type: 'ping';
  id: string;
}

export interface ListRequest {
  type: 'list';
  id: string;
  workspaceId?: string;
}

export interface CreateRequest {
  type: 'create';
  id: string;
  params: CreateSessionParams;
}

export interface AttachRequest {
  type: 'attach';
  id: string;
  sessionId: string;
  clientId: string;
  cols?: number;
  rows?: number;
  replay?: boolean;
}

export interface DetachRequest {
  type: 'detach';
  id: string;
  sessionId: string;
  clientId?: string;
}

export interface InputRequest {
  type: 'input';
  id?: string;
  sessionId: string;
  data: string;
}

export interface ResizeRequest {
  type: 'resize';
  id?: string;
  sessionId: string;
  cols: number;
  rows: number;
}

export interface RenameRequest {
  type: 'rename';
  id: string;
  sessionId: string;
  name: string;
}

export interface KillRequest {
  type: 'kill';
  id: string;
  sessionId: string;
  signal?: string;
}

export interface UpdateProxiesRequest {
  type: 'updateProxies';
  id: string;
  workspaceId: string;
  targets: ProxyTargets;
}

export interface GetProxyEndpointsRequest {
  type: 'getProxyEndpoints';
  id: string;
  workspaceId: string;
}

export interface GetClientStateRequest {
  type: 'getClientState';
  id: string;
  clientId: string;
  workspaceId: string;
}

export interface SetClientStateRequest {
  type: 'setClientState';
  id: string;
  state: ClientLayoutState;
}

export interface ShutdownRequest {
  type: 'shutdown';
  id: string;
  /** Must be omitted or true; `false` is rejected with `INVALID_REQUEST`. */
  killSessions?: boolean;
}

export type ClientRequest =
  | PingRequest
  | ListRequest
  | CreateRequest
  | AttachRequest
  | DetachRequest
  | InputRequest
  | ResizeRequest
  | RenameRequest
  | KillRequest
  | UpdateProxiesRequest
  | GetProxyEndpointsRequest
  | GetClientStateRequest
  | SetClientStateRequest
  | ShutdownRequest;

// ---- Daemon -> Client responses ----

export interface PongResponse {
  type: 'pong';
  id: string;
  version: number;
  pid: number;
  platform: NodeJS.Platform;
  uptimeMs: number;
}

export interface SessionsResponse {
  type: 'sessions';
  id: string;
  sessions: SessionInfo[];
}

export interface CreatedResponse {
  type: 'created';
  id: string;
  session: SessionInfo;
}

export interface AttachedResponse {
  type: 'attached';
  id: string;
  session: SessionInfo;
  snapshot: string;
  osc633?: Osc633State;
}

export interface OkResponse {
  type: 'ok';
  id: string;
}

export interface ProxyEndpointsResponse {
  type: 'proxyEndpoints';
  id: string;
  workspaceId: string;
  endpoints: ProxyEndpoints;
}

export interface ClientStateResponse {
  type: 'clientState';
  id: string;
  state: ClientLayoutState | null;
}

export interface ErrorResponse {
  type: 'error';
  id?: string;
  code: string;
  message: string;
}

export type DaemonResponse =
  | PongResponse
  | SessionsResponse
  | CreatedResponse
  | AttachedResponse
  | OkResponse
  | ProxyEndpointsResponse
  | ClientStateResponse
  | ErrorResponse;

// ---- Daemon -> Client push events ----

export interface OutputEvent {
  type: 'output';
  sessionId: string;
  data: string;
}

export interface SessionUpdatedEvent {
  type: 'sessionUpdated';
  session: SessionInfo;
}

export interface SessionEndedEvent {
  type: 'sessionEnded';
  sessionId: string;
  exitCode: number;
  signal?: number;
}

export interface SessionCreatedEvent {
  type: 'sessionCreated';
  session: SessionInfo;
}

export interface SessionRemovedEvent {
  type: 'sessionRemoved';
  sessionId: string;
}

export interface DaemonShuttingDownEvent {
  type: 'daemonShuttingDown';
  reason?: string;
}

export type DaemonEvent =
  | OutputEvent
  | SessionUpdatedEvent
  | SessionEndedEvent
  | SessionCreatedEvent
  | SessionRemovedEvent
  | DaemonShuttingDownEvent;

export type DaemonWireMessage = DaemonResponse | DaemonEvent;

const DAEMON_EVENT_TYPES: ReadonlySet<DaemonEvent['type']> = new Set([
  'output',
  'sessionUpdated',
  'sessionEnded',
  'sessionCreated',
  'sessionRemoved',
  'daemonShuttingDown',
]);

export function isDaemonEvent(msg: DaemonWireMessage): msg is DaemonEvent {
  return DAEMON_EVENT_TYPES.has(msg.type as DaemonEvent['type']);
}

export function isDaemonResponse(msg: DaemonWireMessage): msg is DaemonResponse {
  return !isDaemonEvent(msg);
}

// ---- NDJSON framing ----

export function encodeMessage(msg: unknown): string {
  return `${JSON.stringify(msg)}\n`;
}

export interface LineDecoderOptions<T = unknown> {
  onMessage: (message: T) => void;
  onError?: (error: Error, rawLine: string) => void;
  maxLineBytes?: number;
}

const ERROR_PREVIEW_CHARS = 256;

export class LineDecoder<T = unknown> {
  private readonly onMessage: (message: T) => void;
  private readonly onError?: (error: Error, rawLine: string) => void;
  private readonly maxLineBytes: number;
  private decoder: StringDecoder;
  private buffer = '';
  private bufferedBytes = 0;
  private overflowing = false;

  constructor(options: LineDecoderOptions<T>) {
    const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    if (!Number.isFinite(maxLineBytes) || maxLineBytes <= 0) {
      throw new RangeError(`maxLineBytes must be a positive finite number, got ${maxLineBytes}`);
    }
    this.onMessage = options.onMessage;
    this.onError = options.onError;
    this.maxLineBytes = maxLineBytes;
    this.decoder = new StringDecoder('utf8');
  }

  public push(chunk: Buffer | string): void {
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    if (text.length === 0) {
      return;
    }
    this.processText(text);
  }

  public end(): void {
    const trailing = this.decoder.end();
    if (trailing.length > 0) {
      this.processText(trailing);
    }

    if (this.overflowing) {
      this.overflowing = false;
      this.buffer = '';
      this.bufferedBytes = 0;
    } else if (this.buffer.length > 0) {
      const line = this.buffer;
      this.buffer = '';
      this.bufferedBytes = 0;
      this.emitLine(line);
    }

    this.decoder = new StringDecoder('utf8');
  }

  public reset(): void {
    this.decoder = new StringDecoder('utf8');
    this.buffer = '';
    this.bufferedBytes = 0;
    this.overflowing = false;
  }

  private processText(text: string): void {
    let start = 0;

    while (start < text.length) {
      const nlIdx = text.indexOf('\n', start);
      if (nlIdx !== -1) {
        const segment = text.slice(start, nlIdx);
        start = nlIdx + 1;

        if (this.overflowing) {
          this.overflowing = false;
          this.buffer = '';
          this.bufferedBytes = 0;
          continue;
        }

        const segBytes = Buffer.byteLength(segment, 'utf8');
        if (this.bufferedBytes + segBytes > this.maxLineBytes) {
          const preview = this.buildPreview(this.buffer, segment);
          this.buffer = '';
          this.bufferedBytes = 0;
          this.reportOverflow(preview);
          continue;
        }

        const fullLine = this.buffer.length > 0 ? this.buffer + segment : segment;
        this.buffer = '';
        this.bufferedBytes = 0;
        this.emitLine(fullLine);
      } else {
        const remainder = text.slice(start);
        if (this.overflowing || remainder.length === 0) {
          break;
        }

        const remBytes = Buffer.byteLength(remainder, 'utf8');
        if (this.bufferedBytes + remBytes > this.maxLineBytes) {
          const preview = this.buildPreview(this.buffer, remainder);
          this.buffer = '';
          this.bufferedBytes = 0;
          this.overflowing = true;
          this.reportOverflow(preview);
          break;
        }

        this.buffer += remainder;
        this.bufferedBytes += remBytes;
        break;
      }
    }
  }

  private emitLine(rawLine: string): void {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) {
      return;
    }

    let parsed: T;
    try {
      parsed = JSON.parse(line) as T;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.onError?.(error, line);
      return;
    }

    this.onMessage(parsed);
  }

  private buildPreview(prefix: string, next: string): string {
    if (prefix.length >= ERROR_PREVIEW_CHARS) {
      return prefix.slice(0, ERROR_PREVIEW_CHARS);
    }
    return (prefix + next.slice(0, ERROR_PREVIEW_CHARS - prefix.length)).slice(
      0,
      ERROR_PREVIEW_CHARS,
    );
  }

  private reportOverflow(preview: string): void {
    const error = new Error(
      `NDJSON line exceeded maxLineBytes (${this.maxLineBytes} bytes)`,
    );
    this.onError?.(error, preview);
  }
}
