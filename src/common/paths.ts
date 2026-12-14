import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProxyKind } from './types.js';

export interface PathContext {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  tmpdir?: string;
  username?: string;
  uid?: number;
  instanceId?: string;
}

const MAX_SEGMENT_LENGTH = 48;
const MAX_UNIX_SOCKET_BYTES = 100;
const INSTANCE_ENV_KEY = 'PERSISTENT_TERMINALS_INSTANCE_ID';

export function sanitizeSegment(s: string): string {
  const cleaned = s
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (cleaned.length === 0) {
    return 'default';
  }

  const bounded = cleaned.slice(0, MAX_SEGMENT_LENGTH).replace(/-+$/g, '');
  return bounded.length > 0 ? bounded : 'default';
}

export function resolveInstanceId(ctx?: PathContext): string {
  const explicit = ctx?.instanceId?.trim();
  if (explicit) {
    return sanitizeSegment(explicit);
  }

  const env = ctx?.env ?? process.env;
  const fromEnv = env[INSTANCE_ENV_KEY]?.trim();
  if (fromEnv) {
    return sanitizeSegment(fromEnv);
  }

  return 'default';
}

function resolvePlatform(ctx?: PathContext): NodeJS.Platform {
  return ctx?.platform ?? process.platform;
}

function resolveUsername(ctx?: PathContext): string {
  if (ctx?.username && ctx.username.trim().length > 0) {
    return sanitizeSegment(ctx.username);
  }

  const env = ctx?.env ?? process.env;
  const fromEnv = env.USERNAME ?? env.USER;
  if (fromEnv && fromEnv.trim().length > 0) {
    return sanitizeSegment(fromEnv);
  }

  try {
    const info = os.userInfo();
    if (info.username && info.username.trim().length > 0) {
      return sanitizeSegment(info.username);
    }
  } catch {
    // Container environments without /etc/passwd may throw.
  }

  return 'user';
}

function resolveUid(ctx?: PathContext): number {
  if (typeof ctx?.uid === 'number' && Number.isFinite(ctx.uid)) {
    return Math.trunc(ctx.uid);
  }
  if (typeof process.getuid === 'function') {
    return process.getuid();
  }
  return 0;
}

function shortSha1(input: string): string {
  return crypto.createHash('sha1').update(input).digest('hex').slice(0, 8);
}

export function getRuntimeDir(ctx?: PathContext): string {
  const platform = resolvePlatform(ctx);
  const env = ctx?.env ?? process.env;
  const inst = resolveInstanceId(ctx);

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim();
    const homedir = ctx?.homedir ?? os.homedir();
    const base = localAppData || path.win32.join(homedir, 'AppData', 'Local');
    return path.win32.join(base, 'persistent-terminals', inst);
  }

  const xdg = env.XDG_RUNTIME_DIR?.trim();
  if (xdg) {
    return path.posix.join(xdg, 'persistent-terminals', inst);
  }

  const tmpdir = ctx?.tmpdir ?? os.tmpdir();
  const uid = resolveUid(ctx);
  return path.posix.join(tmpdir, `persistent-terminals-${uid}`, inst);
}

export function getDaemonEndpoint(ctx?: PathContext): string {
  const platform = resolvePlatform(ctx);
  const inst = resolveInstanceId(ctx);

  if (platform === 'win32') {
    const user = resolveUsername(ctx);
    return `\\\\.\\pipe\\pterm-${user}-${inst}`;
  }

  const runtimeDir = getRuntimeDir(ctx);
  const candidate = path.posix.join(runtimeDir, 'daemon.sock');
  if (Buffer.byteLength(candidate, 'utf8') <= MAX_UNIX_SOCKET_BYTES) {
    return candidate;
  }

  const uid = resolveUid(ctx);
  const fallback = `/tmp/pt-${uid}-${inst}/d.sock`;
  if (Buffer.byteLength(fallback, 'utf8') <= MAX_UNIX_SOCKET_BYTES) {
    return fallback;
  }

  return `/tmp/pt-${uid}-${shortSha1(inst)}/d.sock`;
}

export function getProxyEndpoint(
  workspaceId: string,
  kind: ProxyKind,
  ctx?: PathContext,
): string {
  const platform = resolvePlatform(ctx);
  const inst = resolveInstanceId(ctx);
  const ws = sanitizeSegment(workspaceId);

  if (platform === 'win32') {
    const user = resolveUsername(ctx);
    return `\\\\.\\pipe\\pterm-${user}-${inst}-proxy-${ws}-${kind}`;
  }

  const runtimeDir = getRuntimeDir(ctx);
  const candidate = path.posix.join(runtimeDir, `p-${ws}-${kind}.sock`);
  if (Buffer.byteLength(candidate, 'utf8') <= MAX_UNIX_SOCKET_BYTES) {
    return candidate;
  }

  const uid = resolveUid(ctx);
  const fallback = `/tmp/pt-${uid}-${inst}/p-${ws}-${kind}.sock`;
  if (Buffer.byteLength(fallback, 'utf8') <= MAX_UNIX_SOCKET_BYTES) {
    return fallback;
  }

  return `/tmp/pt-${uid}/p-${shortSha1(`${inst}:${ws}`)}-${kind}.sock`;
}

export function getDaemonLogPath(ctx?: PathContext): string {
  const pathMod = resolvePlatform(ctx) === 'win32' ? path.win32 : path.posix;
  return pathMod.join(getRuntimeDir(ctx), 'daemon.log');
}

export function getDaemonPidPath(ctx?: PathContext): string {
  const pathMod = resolvePlatform(ctx) === 'win32' ? path.win32 : path.posix;
  return pathMod.join(getRuntimeDir(ctx), 'daemon.pid');
}

export function getMetadataStorePath(ctx?: PathContext): string {
  const pathMod = resolvePlatform(ctx) === 'win32' ? path.win32 : path.posix;
  return pathMod.join(getRuntimeDir(ctx), 'metadata.json');
}

function normalizeWorkspacePath(rawPath: string): string {
  let norm = rawPath.trim();
  if (norm.length === 0) {
    return '';
  }

  norm = norm.replace(/\\/g, '/');
  if (norm.startsWith('//')) {
    norm = '//' + norm.slice(2).replace(/\/+/g, '/');
  } else {
    norm = norm.replace(/\/+/g, '/');
  }

  // Strip trailing slashes except for POSIX root "/" or Windows drive root "C:/".
  if (norm.length > 1 && !/^[a-zA-Z]:\/$/.test(norm)) {
    norm = norm.replace(/\/+$/, '');
  }

  // Normalize Windows drive letter casing (VS Code URIs may emit c:/ or C:/).
  norm = norm.replace(/^([A-Z]):(?=\/|$)/, (_match, drive: string) => {
    return `${drive.toLowerCase()}:`;
  });

  return norm;
}

export function computeWorkspaceId(workspacePaths: string[]): string {
  const normalized = Array.from(
    new Set(
      workspacePaths
        .map(normalizeWorkspacePath)
        .filter((p) => p.length > 0),
    ),
  ).sort();

  if (normalized.length === 0) {
    return 'global';
  }

  return shortSha1(normalized.join('\n'));
}

export function ensureRuntimeDir(ctx?: PathContext): string {
  const platform = resolvePlatform(ctx);
  const dir = getRuntimeDir(ctx);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Best-effort permission tightening on Unix.
    }
  }
  return dir;
}
