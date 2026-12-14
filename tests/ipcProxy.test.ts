import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { connectEndpoint } from '../src/common/ipc.js';
import type { PathContext } from '../src/common/paths.js';
import { IpcProxyManager, buildProxyEnv } from '../src/daemon/ipcProxy.js';

function makeLocalEndpoint(label: string, tempDirs: string[]): string {
  const token = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\pterm-proxy-test-${label}-${token}`;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pterm-proxy-'));
  tempDirs.push(dir);
  return path.join(dir, `${label}.sock`);
}

function startTagEchoServer(
  endpoint: string,
  tag: string,
): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.on('data', (chunk) => {
        // Windows Named Pipes do not support half-close semantics: respond
        // immediately while the client keeps the pipe open for reading.
        socket.write(`${tag}:${chunk.toString('utf8')}`);
      });
    });
    server.once('error', reject);
    server.listen(endpoint, () => {
      server.removeListener('error', reject);
      resolve(server);
    });
  });
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

async function roundTrip(endpoint: string, message: string): Promise<string> {
  const socket = await connectEndpoint(endpoint, 2000);
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Timed out waiting for echo response for "${message}"`));
    }, 2000);
    socket.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.on('data', (chunk) => {
      clearTimeout(timer);
      const reply = chunk.toString('utf8');
      socket.destroy();
      resolve(reply);
    });
    socket.write(message);
  });
}

describe('IpcProxyManager', () => {
  const managers: IpcProxyManager[] = [];
  const servers: net.Server[] = [];
  const tempDirs: string[] = [];

  function makePathCtx(): PathContext {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pterm-proxy-rt-'));
    tempDirs.push(dir);
    const instanceId = `px-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    if (process.platform === 'win32') {
      return {
        platform: 'win32',
        env: { LOCALAPPDATA: dir },
        instanceId,
      };
    }
    return {
      platform: process.platform,
      env: { XDG_RUNTIME_DIR: dir },
      instanceId,
    };
  }

  afterEach(async () => {
    for (const mgr of managers.splice(0)) {
      await mgr.closeAll();
    }
    for (const srv of servers.splice(0)) {
      await closeServer(srv);
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('forwards bytes over local IPC and hot-swaps target A -> target B on the exact same stable endpoint', async () => {
    const pathCtx = makePathCtx();
    const mgr = new IpcProxyManager({ pathCtx });
    managers.push(mgr);

    const targetA = makeLocalEndpoint('target-a', tempDirs);
    const targetB = makeLocalEndpoint('target-b', tempDirs);
    const srvA = await startTagEchoServer(targetA, 'TARGET_A');
    const srvB = await startTagEchoServer(targetB, 'TARGET_B');
    servers.push(srvA, srvB);

    const ep1 = await mgr.updateTargets('ws1', { cli: targetA });
    expect(ep1.cli).toBeTruthy();
    const stableProxyEndpoint = ep1.cli!;

    expect(await roundTrip(stableProxyEndpoint, 'ping-1')).toBe(
      'TARGET_A:ping-1',
    );

    // Hot-swap target from A to B while keeping the exact same proxy endpoint
    const ep2 = await mgr.updateTargets('ws1', { cli: targetB });
    expect(ep2.cli).toBe(stableProxyEndpoint);

    expect(await roundTrip(stableProxyEndpoint, 'ping-2')).toBe(
      'TARGET_B:ping-2',
    );

    // Build proxy environment mapping
    expect(buildProxyEnv(ep2)).toEqual({
      VSCODE_IPC_HOOK_CLI: stableProxyEndpoint,
    });
  });

  it('supports independent cli/git/ssh proxies and cleanly clears targets set to null', async () => {
    const pathCtx = makePathCtx();
    const mgr = new IpcProxyManager({ pathCtx });
    managers.push(mgr);

    const gitTarget = makeLocalEndpoint('git', tempDirs);
    const sshTarget = makeLocalEndpoint('ssh', tempDirs);
    servers.push(
      await startTagEchoServer(gitTarget, 'GIT'),
      await startTagEchoServer(sshTarget, 'SSH'),
    );

    const eps = await mgr.updateTargets('ws2', {
      git: gitTarget,
      ssh: sshTarget,
    });
    expect(eps.git).toBeTruthy();
    expect(eps.ssh).toBeTruthy();
    expect(eps.cli).toBeUndefined();

    expect(buildProxyEnv(eps)).toEqual({
      VSCODE_GIT_IPC_HANDLE: eps.git,
      SSH_AUTH_SOCK: eps.ssh,
    });

    expect(await roundTrip(eps.git!, 'status')).toBe('GIT:status');
    expect(await roundTrip(eps.ssh!, 'sign')).toBe('SSH:sign');

    const gitProxyEndpoint = eps.git!;

    // Clear git target while keeping ssh intact
    const afterClear = await mgr.updateTargets('ws2', { git: null });
    expect(afterClear.git).toBeUndefined();
    expect(afterClear.ssh).toBe(eps.ssh);
    expect(mgr.getEndpoints('ws2')).toEqual({ ssh: eps.ssh });

    // Connecting to cleared proxy endpoint disconnects cleanly without crashing
    const closedCleanly = await new Promise<boolean>((resolve) => {
      const sock = net.createConnection({ path: gitProxyEndpoint });
      sock.on('error', () => resolve(true));
      sock.on('close', () => resolve(true));
    });
    expect(closedCleanly).toBe(true);

    // SSH proxy remains unaffected
    expect(await roundTrip(eps.ssh!, 'still-alive')).toBe('SSH:still-alive');
  });

  it('handles unreachable upstream target without crashing the proxy', async () => {
    const pathCtx = makePathCtx();
    const mgr = new IpcProxyManager({ pathCtx });
    managers.push(mgr);

    const missingTarget = makeLocalEndpoint('missing', tempDirs);
    const eps = await mgr.updateTargets('ws3', { cli: missingTarget });
    expect(eps.cli).toBeTruthy();

    const disconnected = await new Promise<boolean>((resolve) => {
      const sock = net.createConnection({ path: eps.cli! });
      sock.on('error', () => resolve(true));
      sock.on('close', () => resolve(true));
      sock.write('hello');
    });
    expect(disconnected).toBe(true);
  });
});
