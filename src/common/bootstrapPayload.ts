import fs from 'node:fs';

/** Environment + argv reported by the hidden bootstrap stub. */
export interface BootstrapPayload {
  env: Record<string, string>;
  argv: string[];
}

export const BOOTSTRAP_FILE_MODE = 0o600;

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

/**
 * Writes the bootstrap payload with owner-only permissions. The payload can contain
 * proxy tokens and full environment state, so it must never be world-readable on Unix.
 */
export function writeBootstrapPayload(outPath: string, payload: string): void {
  fs.writeFileSync(outPath, payload, { encoding: 'utf8', mode: BOOTSTRAP_FILE_MODE });
}
