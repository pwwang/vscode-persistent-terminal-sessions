import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type * as NodePty from 'node-pty';

export const VSCODE_APP_ROOT_ENV_KEY = 'PERSISTENT_TERMINALS_VSCODE_APP_ROOT';

export type PtyModule = Pick<typeof NodePty, 'spawn'>;
export type IPty = NodePty.IPty;
export type IPtyForkOptions = NodePty.IPtyForkOptions;
export type IWindowsPtyForkOptions = NodePty.IWindowsPtyForkOptions;

export interface LoadNodePtyOptions {
  appRoot?: string;
  requireFn?: (id: string) => unknown;
}

function getDefaultRequire(): (id: string) => unknown {
  if (typeof __filename === 'string' && __filename.length > 0) {
    return createRequire(__filename);
  }
  return createRequire(pathToFileURL(path.join(process.cwd(), 'package.json')).href);
}

function isPtyModule(value: unknown): value is PtyModule {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  return typeof (value as Record<string, unknown>).spawn === 'function';
}

function formatError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

export function loadNodePty(options?: LoadNodePtyOptions): PtyModule {
  const req = options?.requireFn ?? getDefaultRequire();
  const appRoot = (options?.appRoot ?? process.env[VSCODE_APP_ROOT_ENV_KEY])?.trim();

  const candidates: string[] = ['node-pty'];
  if (appRoot && appRoot.length > 0) {
    candidates.push(
      path.join(appRoot, 'node_modules', 'node-pty'),
      path.join(appRoot, 'node_modules.asar.unpacked', 'node-pty'),
    );
  }

  const failures: string[] = [];

  for (const candidate of candidates) {
    try {
      const loaded: unknown = req(candidate);
      if (isPtyModule(loaded)) {
        return loaded;
      }
      failures.push(`${candidate}: loaded module does not export spawn()`);
    } catch (err) {
      failures.push(`${candidate}: ${formatError(err)}`);
    }
  }

  throw new Error(
    `Failed to load native node-pty module. Tried locations:\n${failures
      .map((entry) => `  - ${entry}`)
      .join('\n')}`,
  );
}
