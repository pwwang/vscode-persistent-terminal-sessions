import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  parseBootstrapPayload,
  type BootstrapPayload,
} from '../common/bootstrapPayload.js';
import { sweepStaleBootstrapFiles } from './tempSweep.js';

export { parseBootstrapPayload };
export type { BootstrapPayload };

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

export const BOOTSTRAP_TERMINAL_NAME = 'Persistent Terminal Sessions Bootstrap';

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_POLL_INTERVAL_MS = 100;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function tightenDirPermissions(dir: string): Promise<void> {
  if (process.platform === 'win32') {
    return;
  }
  try {
    await fs.promises.chmod(dir, 0o700);
  } catch {
    // Best-effort permission tightening.
  }
}

async function resolveScratchDir(
  context: vscode.ExtensionContext,
  override?: string,
): Promise<string> {
  const explicit = override?.trim();
  if (explicit) {
    await fs.promises.mkdir(explicit, { recursive: true, mode: 0o700 }).catch(() => undefined);
    await tightenDirPermissions(explicit);
    return explicit;
  }
  try {
    const dir = path.join(context.globalStorageUri.fsPath, 'tmp');
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    await tightenDirPermissions(dir);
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
  // Best-effort cleanup of payloads abandoned by crashed/closed windows.
  await sweepStaleBootstrapFiles(scratchDir).catch(() => 0);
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
