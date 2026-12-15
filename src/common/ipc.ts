import fs from 'node:fs';
import net from 'node:net';

const WINDOWS_PIPE_RE = /^(?:\\\\\.\\pipe\\|\/\/\.\/pipe\/)/i;
const DEFAULT_CONNECT_TIMEOUT_MS = 2000;
const DEFAULT_PROBE_TIMEOUT_MS = 500;

export function isWindowsPipe(endpoint: string): boolean {
  return WINDOWS_PIPE_RE.test(endpoint);
}

export function connectEndpoint(
  endpoint: string,
  timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    let settled = false;
    const socket = net.createConnection({ path: endpoint });

    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      socket.removeListener('connect', onConnect);
      socket.removeListener('error', onError);
    };

    const onConnect = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      // Keep a no-op error listener attached so a late socket error after the connect
      // promise resolves can never become an uncaught 'error' event on a listener-less socket.
      socket.on('error', () => {});
      resolve(socket);
    };

    const onError = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      socket.destroy();
      reject(err);
    };

    socket.once('connect', onConnect);
    socket.once('error', onError);

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        // Swallow late async errors emitted during teardown after timeout.
        socket.on('error', () => {});
        socket.destroy();
        reject(
          new Error(
            `Timed out connecting to IPC endpoint after ${timeoutMs}ms: ${endpoint}`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();
    }
  });
}

export async function probeEndpoint(
  endpoint: string,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  try {
    const socket = await connectEndpoint(endpoint, timeoutMs);
    socket.on('error', () => {});
    socket.destroy();
    return true;
  } catch {
    return false;
  }
}

export async function cleanupStaleUnixSocket(
  endpoint: string,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  if (process.platform === 'win32' || isWindowsPipe(endpoint)) {
    return false;
  }

  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(endpoint);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return false;
    }
    throw err;
  }

  if (!stat.isSocket()) {
    return false;
  }

  // Only unlink sockets owned by this user; never touch another user's runtime socket.
  if (typeof process.getuid !== 'function' || stat.uid !== process.getuid()) {
    return false;
  }

  const alive = await probeEndpoint(endpoint, timeoutMs);
  if (alive) {
    return false;
  }

  try {
    await fs.promises.unlink(endpoint);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}
