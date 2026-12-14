import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';

/** Environment + argv reported by the hidden bootstrap stub. */
export interface BootstrapPayload {
  env: Record<string, string>;
  argv: string[];
}

export interface CaptureBootstrapEnvOptions {
  /** Extension install directory (`context.extensionPath`); contains `dist/bootstrapStub.js`. */
  extensionPath: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  tmpDir?: string;
  logger?: (msg: string) => void;
  /** Test seam; defaults to `vscode.window.createTerminal`. */
  createTerminal?: (options: vscode.TerminalOptions) => vscode.Terminal;
}

export const BOOTSTRAP_TERMINAL_NAME = 'Persistent Terminals Bootstrap';

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_POLL_INTERVAL_MS = 100;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Parses the JSON written by `bootstrapStub.ts`; returns null for partial/corrupt content. */
export function parseBootstrapPayload(text: string): BootstrapPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const rawEnv = record.env;
  if (typeof rawEnv !== 'object' || rawEnv === null) {
    return null;
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawEnv as Record<string, unknown>)) {
    if (typeof value === 'string') {
      env[key] = value;
    }
  }
  const rawArgv = record.argv;
  const argv = Array.isArray(rawArgv)
    ? rawArgv.filter((entry): entry is string => typeof entry === 'string')
    : [];
  return { env, argv };
}

async function resolveScratchDir(
  context: vscode.ExtensionContext,
  override?: string,
): Promise<string> {
  const explicit = override?.trim();
  if (explicit) {
    await fs.promises.mkdir(explicit, { recursive: true }).catch(() => undefined);
    return explicit;
  }
  try {
    const dir = path.join(context.globalStorageUri.fsPath, 'tmp');
    await fs.promises.mkdir(dir, { recursive: true });
    return dir;
  } catch {
    return os.tmpdir();
  }
}

/**
 * Spawns ONE hidden transient terminal running `dist/bootstrapStub.js` and waits for it to
 * write `{ env, argv }` to disk. Returns null (and logs) when the stub cannot run, so
 * callers can fall back to the extension host's own environment.
 */
export async function captureBootstrapEnv(
  context: vscode.ExtensionContext,
  opts: CaptureBootstrapEnvOptions,
): Promise<BootstrapPayload | null> {
  const log = opts.logger ?? ((): void => undefined);
  const stubScriptPath = path.join(opts.extensionPath, 'dist', 'bootstrapStub.js');
  if (!fs.existsSync(stubScriptPath)) {
    log(`captureBootstrapEnv: bootstrap stub not found at ${stubScriptPath}`);
    return null;
  }

  const scratchDir = await resolveScratchDir(context, opts.tmpDir);
  const outFilePath = path.join(
    scratchDir,
    `pterm-bootstrap-${process.pid}-${crypto.randomBytes(4).toString('hex')}.json`,
  );

  const createTerminal =
    opts.createTerminal ??
    ((options: vscode.TerminalOptions): vscode.Terminal =>
      vscode.window.createTerminal(options));

  let terminal: vscode.Terminal | undefined;
  try {
    terminal = createTerminal({
      name: BOOTSTRAP_TERMINAL_NAME,
      isTransient: true,
      hideFromUser: true,
      shellPath: process.execPath,
      shellArgs: [stubScriptPath, outFilePath],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    });

    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      if (fs.existsSync(outFilePath)) {
        const text = await fs.promises.readFile(outFilePath, 'utf8').catch(() => '');
        const payload = parseBootstrapPayload(text);
        if (payload) {
          // The stub itself was launched with ELECTRON_RUN_AS_NODE=1; that is an artifact
          // of the capture mechanism and must not leak into user shells.
          delete payload.env.ELECTRON_RUN_AS_NODE;
          return payload;
        }
      }
      await delay(pollIntervalMs);
    }

    log(`captureBootstrapEnv: timed out after ${timeoutMs}ms waiting for ${outFilePath}`);
    return null;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`captureBootstrapEnv: failed: ${message}`);
    return null;
  } finally {
    try {
      terminal?.dispose();
    } catch {
      // Terminal may already be gone (e.g. terminal process exited).
    }
    await fs.promises.rm(outFilePath, { force: true }).catch(() => undefined);
  }
}
