import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MAX_LINE_BYTES,
  LineDecoder,
  PROTOCOL_VERSION,
  encodeMessage,
  isDaemonEvent,
  isDaemonResponse,
  type ClientRequest,
  type DaemonEvent,
  type DaemonResponse,
  type DaemonWireMessage,
} from '../src/common/protocol.js';

describe('protocol', () => {
  it('exports protocol version 1 and 32 MiB default line limit', () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect(DEFAULT_MAX_LINE_BYTES).toBe(32 * 1024 * 1024);
  });

  it('round-trips requests, responses, and events with encodeMessage and LineDecoder', () => {
    const received: unknown[] = [];
    const onError = vi.fn();
    const decoder = new LineDecoder({
      onMessage: (msg) => received.push(msg),
      onError,
    });

    const req: ClientRequest = { type: 'ping', id: 'req-1' };
    const resp: DaemonResponse = {
      type: 'pong',
      id: 'req-1',
      version: PROTOCOL_VERSION,
      pid: 1234,
      platform: 'win32',
      uptimeMs: 42,
    };
    const evt: DaemonEvent = {
      type: 'output',
      sessionId: 'sess-1',
      data: 'hello\r\nworld',
    };

    const encodedReq = encodeMessage(req);
    expect(encodedReq.endsWith('\n')).toBe(true);
    expect(encodedReq.slice(0, -1)).not.toContain('\n');

    decoder.push(encodedReq);
    decoder.push(encodeMessage(resp));
    decoder.push(encodeMessage(evt));

    expect(onError).not.toHaveBeenCalled();
    expect(received).toEqual([req, resp, evt]);
  });

  it('distinguishes DaemonResponse and DaemonEvent via type guards', () => {
    const responses: DaemonWireMessage[] = [
      { type: 'pong', id: '1', version: 1, pid: 1, platform: 'linux', uptimeMs: 0 },
      { type: 'sessions', id: '2', sessions: [] },
      { type: 'ok', id: '3' },
      { type: 'proxyEndpoints', id: '4', workspaceId: 'ws', endpoints: {} },
      { type: 'clientState', id: '5', state: null },
      { type: 'error', id: '6', code: 'NOT_FOUND', message: 'missing' },
    ];
    const events: DaemonWireMessage[] = [
      { type: 'output', sessionId: 's1', data: 'abc' },
      { type: 'sessionEnded', sessionId: 's1', exitCode: 0 },
      { type: 'sessionRemoved', sessionId: 's1' },
      { type: 'daemonShuttingDown', reason: 'user' },
    ];

    for (const msg of responses) {
      expect(isDaemonResponse(msg)).toBe(true);
      expect(isDaemonEvent(msg)).toBe(false);
    }
    for (const msg of events) {
      expect(isDaemonEvent(msg)).toBe(true);
      expect(isDaemonResponse(msg)).toBe(false);
    }
  });

  it('decodes multiple messages in a single chunk and skips blank lines', () => {
    const received: unknown[] = [];
    const onError = vi.fn();
    const decoder = new LineDecoder({
      onMessage: (msg) => received.push(msg),
      onError,
    });

    const payload = [
      '',
      JSON.stringify({ type: 'ping', id: '1' }),
      '',
      JSON.stringify({ type: 'list', id: '2' }) + '\r',
      JSON.stringify({ type: 'shutdown', id: '3' }),
      '',
    ].join('\n');

    decoder.push(payload);

    expect(onError).not.toHaveBeenCalled();
    expect(received).toEqual([
      { type: 'ping', id: '1' },
      { type: 'list', id: '2' },
      { type: 'shutdown', id: '3' },
    ]);
  });

  it('reassembles a single message split across arbitrary multi-byte UTF-8 Buffer chunks', () => {
    const received: unknown[] = [];
    const onError = vi.fn();
    const decoder = new LineDecoder({
      onMessage: (msg) => received.push(msg),
      onError,
    });

    const original: DaemonEvent = {
      type: 'output',
      sessionId: 'utf8-test',
      data: '你好世界 🚀🎉 café ─│┌┐└┘',
    };
    const buf = Buffer.from(encodeMessage(original), 'utf8');

    // Feed 1 byte at a time so every multi-byte UTF-8 sequence is split across chunks.
    for (let i = 0; i < buf.length; i++) {
      decoder.push(buf.subarray(i, i + 1));
    }

    expect(onError).not.toHaveBeenCalled();
    expect(received).toEqual([original]);
  });

  it('reports malformed JSON via onError and recovers for subsequent messages', () => {
    const received: unknown[] = [];
    const errors: Array<{ error: Error; rawLine: string }> = [];
    const decoder = new LineDecoder({
      onMessage: (msg) => received.push(msg),
      onError: (error, rawLine) => errors.push({ error, rawLine }),
    });

    const stream =
      encodeMessage({ type: 'ping', id: 'before' }) +
      '{not-valid-json\n' +
      encodeMessage({ type: 'ping', id: 'after' });

    decoder.push(stream);

    expect(received).toEqual([
      { type: 'ping', id: 'before' },
      { type: 'ping', id: 'after' },
    ]);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.rawLine).toBe('{not-valid-json');
    expect(errors[0]?.error).toBeInstanceOf(Error);
  });

  it('guards against single terminated lines exceeding maxLineBytes and recovers', () => {
    const received: unknown[] = [];
    const errors: Array<{ error: Error; rawLine: string }> = [];
    const decoder = new LineDecoder({
      onMessage: (msg) => received.push(msg),
      onError: (error, rawLine) => errors.push({ error, rawLine }),
      maxLineBytes: 64,
    });

    const oversized = encodeMessage({
      type: 'output',
      sessionId: 's1',
      data: 'x'.repeat(200),
    });
    const validAfter = encodeMessage({ type: 'ok', id: 'after-big' });

    decoder.push(oversized + validAfter);

    expect(errors).toHaveLength(1);
    expect(errors[0]?.error.message).toMatch(/max/i);
    expect(received).toEqual([{ type: 'ok', id: 'after-big' }]);
  });

  it('guards against unbounded unterminated chunks exceeding maxLineBytes and recovers after newline', () => {
    const received: unknown[] = [];
    const errors: Array<{ error: Error; rawLine: string }> = [];
    const decoder = new LineDecoder({
      onMessage: (msg) => received.push(msg),
      onError: (error, rawLine) => errors.push({ error, rawLine }),
      maxLineBytes: 32,
    });

    // Send 10 chunks of 10 bytes with no newline — should trip limit early and only error once per line.
    for (let i = 0; i < 10; i++) {
      decoder.push(Buffer.from('a'.repeat(10), 'utf8'));
    }
    expect(errors).toHaveLength(1);
    expect(received).toHaveLength(0);

    // Terminate the overflowing line, then follow with a valid message.
    decoder.push('tail\n' + encodeMessage({ type: 'ok', id: 'recovered' }));

    expect(errors).toHaveLength(1);
    expect(received).toEqual([{ type: 'ok', id: 'recovered' }]);
  });

  it('flushes trailing line on end() and clears state on reset()', () => {
    const received: unknown[] = [];
    const errors: Error[] = [];
    const decoder = new LineDecoder({
      onMessage: (msg) => received.push(msg),
      onError: (err) => errors.push(err),
    });

    decoder.push('{"type":"partial"');
    decoder.reset();
    decoder.push(JSON.stringify({ type: 'ok', id: 'final' }));
    decoder.end();

    expect(errors).toHaveLength(0);
    expect(received).toEqual([{ type: 'ok', id: 'final' }]);
  });
});
