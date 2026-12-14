import type { ProxyTargets } from '../common/types.js';
import { PROXY_ENV_VARS, PROXY_KINDS } from '../daemon/ipcProxy.js';

/**
 * Pure helpers for building `ProxyTargets` from environments. No `vscode` import so they
 * can be unit-tested without an extension host.
 */

function nonEmptyTrimmed(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Collects ONLY the proxy targets whose IPC environment variable
 * (`VSCODE_IPC_HOOK_CLI`, `VSCODE_GIT_IPC_HANDLE`, `SSH_AUTH_SOCK`) is a non-empty string.
 *
 * Never emits `null` placeholders: absence of a variable in a given environment (for
 * example the extension host env, which usually lacks git's pipe) must never clear a
 * target that another environment already registered.
 */
export function collectNonEmptyProxyTargets(
  env: Readonly<Record<string, string | undefined>>,
): ProxyTargets {
  const targets: ProxyTargets = {};
  for (const kind of PROXY_KINDS) {
    const value = nonEmptyTrimmed(env[PROXY_ENV_VARS[kind]]);
    if (value !== undefined) {
      targets[kind] = value;
    }
  }
  return targets;
}

/**
 * Merges two target sets; `override` wins per key (used so bootstrap-terminal env values
 * such as a fresh `VSCODE_GIT_IPC_HANDLE` supersede stale extension-host ones). Empty or
 * absent override values never erase a base target.
 */
export function mergeProxyTargets(base: ProxyTargets, override: ProxyTargets): ProxyTargets {
  const merged: ProxyTargets = {};
  for (const kind of PROXY_KINDS) {
    const value = nonEmptyTrimmed(override[kind]) ?? nonEmptyTrimmed(base[kind]);
    if (value !== undefined) {
      merged[kind] = value;
    }
  }
  return merged;
}
