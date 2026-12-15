import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanupStaleUnixSocket,
  connectEndpoint,
  isWindowsPipe,
  probeEndpoint,
} from '../src/common/ipc.js';
import {
  LineDecoder,
  encodeMessage,
  type ClientRequest,
  type DaemonResponse,
} from '../src/common/protocol.js';

function makeTestEndpoint(label: string): { endpoint: string; cleanupDir?: string } {
  const token = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  if (process.platform === 'win32') {
    return { endpoint: `\\\\.\\pipe\\pterm-test-${label}-${token}` };
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pterm-ipc-'));
  return { endpoint: path.join(dir, `${label}.sock`), cleanupDir: dir };
}

function listenServer(server: net.Server, endpoint: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

describe('ipc', () => {
  const serversToClose: net.Server[] = [];
  const dirsToRemove: string[] = [];

  afterEach(async () => {
    for (const server of serversToClose.splice(0)) {
      await closeServer(server);
    }
    for (const dir of dirsToRemove.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('isWindowsPipe', () => {
    it('identifies Windows Named Pipe paths', () => {
      expect(isWindowsPipe('\\\\.\\pipe\\pterm-alice-default')).toBe(true);
      expect(isWindowsPipe('\\\\.\\PIPE\\my-pipe')).toBe(true);
      expect(isWindowsPipe('//./pipe/my-pipe')).toBe(true);
    });

    it('rejects non-pipe paths', () => {
      expect(isWindowsPipe('/run/user/1000/persistent-terminals/default/daemon.sock')).toBe(false);
      expect(isWindowsPipe('C:\\Users\\alice\\daemon.sock')).toBe(false);
      expect(isWindowsPipe('')).toBe(false);
    });
  });

  describe('connectEndpoint and probeEndpoint', () => {
    it('returns false from probeEndpoint and rejects connectEndpoint when nothing listens', async () => {
      const { endpoint, cleanupDir } = makeTestEndpoint('missing');
      if (cleanupDir) {
        dirsToRemove.push(cleanupDir);
      }

      expect(await probeEndpoint(endpoint, 500)).toBe(false);
      await expect(connectEndpoint(endpoint, 500)).rejects.toThrow();
    });

    it('probes and exchanges framed NDJSON messages over a real local IPC server', async () => {
      const { endpoint, cleanupDir } = makeTestEndpoint('echo');
      if (cleanupDir) {
        dirsToRemove.push(cleanupDir);
      }

      const server = net.createServer((socket) => {
        const decoder = new LineDecoder<ClientRequest>({
          onMessage: (req) => {
            if (req.type === 'ping') {
              const resp: DaemonResponse = {
                type: 'pong',
                id: req.id,
                version: 1,
                pid: process.pid,
                platform: process.platform,
                uptimeMs: 10,
              };
              socket.write(encodeMessage(resp));
            }
          },
        });
        socket.on('data', (chunk) => decoder.push(chunk));
      });
      serversToClose.push(server);
      await listenServer(server, endpoint);

      expect(await probeEndpoint(endpoint, 1000)).toBe(true);

      const client = await connectEndpoint(endpoint, 1000);
      try {
        const response = await new Promise<DaemonResponse>((resolve, reject) => {
          const decoder = new LineDecoder<DaemonResponse>({
            onMessage: resolve,
            onError: (err) => reject(err),
          });
          client.on('data', (chunk) => decoder.push(chunk));
          client.on('error', reject);
          client.write(encodeMessage({ type: 'ping', id: 'rpc-42' } satisfies ClientRequest));
        });

        expect(response).toEqual({
          type: 'pong',
          id: 'rpc-42',
          version: 1,
          pid: process.pid,
          platform: process.platform,
          uptimeMs: 10,
        });
      } finally {
        client.destroy();
      }

      await closeServer(server);
      serversToClose.pop();

      expect(await probeEndpoint(endpoint, 500)).toBe(false);
    });

    it('keeps a no-op error listener attached after connectEndpoint resolves', async () => {
      const { endpoint, cleanupDir } = makeTestEndpoint('listener');
      if (cleanupDir) {
        dirsToRemove.push(cleanupDir);
      }
      const server = net.createServer();
      serversToClose.push(server);
      await listenServer(server, endpoint);

      const socket = await connectEndpoint(endpoint, 1000);
      try {
        expect(socket.listenerCount('error')).toBeGreaterThan(0);
        // Emitting a late error must be handled by the no-op listener, not thrown.
        expect(() => socket.emit('error', new Error('late socket error'))).not.toThrow();
      } finally {
        socket.destroy();
        await closeServer(server);
        serversToClose.pop();
      }
    });
  });

  describe('cleanupStaleUnixSocket', () => {
    it('is a no-op for Windows Named Pipes', async () => {
      expect(await cleanupStaleUnixSocket('\\\\.\\pipe\\pterm-test-noop')).toBe(false);
    });

    it.runIf(process.platform === 'win32')(
      'is a no-op on win32 even for non-pipe paths',
      async () => {
        expect(await cleanupStaleUnixSocket('/tmp/nonexistent.sock')).toBe(false);
      },
    );

    it.runIf(process.platform !== 'win32')(
      'preserves live Unix sockets and removes stale ones',
      async () => {
        const { endpoint, cleanupDir } = makeTestEndpoint('stale');
        if (cleanupDir) {
          dirsToRemove.push(cleanupDir);
        }

        // Nonexistent path -> false
        expect(await cleanupStaleUnixSocket(endpoint)).toBe(false);

        // Live server -> false, socket stays intact
        const server = net.createServer();
        serversToClose.push(server);
        await listenServer(server, endpoint);
        expect(await cleanupStaleUnixSocket(endpoint)).toBe(false);
        expect(fs.existsSync(endpoint)).toBe(true);

        // Close server cleanly; if runtime leaves a stale socket, simulate one cleanly
        await closeServer(server);
        serversToClose.pop();

        // Create a real stale Unix socket file by binding and abandoning via a short-lived socket
        const server2 = net.createServer();
        await listenServer(server2, endpoint);
        // On Unix, closing a server unlinks the socket automatically in Node; to test stale file
        // survival after SIGKILL, link the socket inode to a second path before close.
        const stalePath = `${endpoint}.stale`;
        fs.linkSync(endpoint, stalePath);
        await closeServer(server2);

        expect(fs.existsSync(stalePath)).toBe(true);
        expect(await cleanupStaleUnixSocket(stalePath)).toBe(true);
        expect(fs.existsSync(stalePath)).toBe(false);
      },
    );

    it.runIf(process.platform !== 'win32')(
      'refuses to unlink a stale socket owned by another uid',
      async () => {
        const { endpoint, cleanupDir } = makeTestEndpoint('foreign-uid');
        if (cleanupDir) {
          dirsToRemove.push(cleanupDir);
        }
        const server = net.createServer();
        await listenServer(server, endpoint);
        const stalePath = `${endpoint}.stale`;
        fs.linkSync(endpoint, stalePath);
        await closeServer(server);

        const currentUid = process.getuid!();
        const originalGetuid = process.getuid;
        Object.defineProperty(process, 'getuid', {
          value: () => currentUid + 1,
          configurable: true,
          writable: true,
        });
        try {
          expect(await cleanupStaleUnixSocket(stalePath)).toBe(false);
          expect(fs.existsSync(stalePath)).toBe(true);
        } finally {
          Object.defineProperty(process, 'getuid', {
            value: originalGetuid,
            configurable: true,
            writable: true,
          });
          fs.rmSync(stalePath, { force: true });
        }
      },
    );
  });
});
