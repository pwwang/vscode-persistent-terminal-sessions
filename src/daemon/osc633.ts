import type { Osc633State } from '../common/types.js';

export interface Osc633ApplyResult {
  changed: boolean;
  cwdChanged?: string;
}

function isHexDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

export function createInitialOsc633State(): Osc633State {
  return {
    shellIntegrationActive: false,
    inCommand: false,
    properties: {},
  };
}

export function cloneOsc633State(state: Osc633State): Osc633State {
  return {
    ...state,
    properties: { ...state.properties },
  };
}

/**
 * Unescapes VS Code OSC 633 values:
 * - `\\` -> `\`
 * - `\xNN` (2 hex digits) -> character with code point 0xNN
 */
export function unescapeOsc633Value(raw: string): string {
  if (!raw.includes('\\')) {
    return raw;
  }

  let out = '';
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === '\\') {
        out += '\\';
        i += 2;
        continue;
      }
      if (
        (next === 'x' || next === 'X') &&
        i + 3 < raw.length &&
        isHexDigit(raw[i + 2]!) &&
        isHexDigit(raw[i + 3]!)
      ) {
        const byteVal = Number.parseInt(raw.slice(i + 2, i + 4), 16);
        out += String.fromCharCode(byteVal);
        i += 4;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Escapes a value for VS Code OSC 633 payloads so `\`, `;`, and control
 * characters survive framing and round-trip cleanly through `unescapeOsc633Value`.
 */
export function escapeOsc633Value(val: string): string {
  let out = '';
  for (let i = 0; i < val.length; i += 1) {
    const ch = val[i]!;
    const code = val.charCodeAt(i);
    if (ch === '\\') {
      out += '\\\\';
    } else if (ch === ';') {
      out += '\\x3b';
    } else if (code < 0x20 || code === 0x7f) {
      out += `\\x${code.toString(16).padStart(2, '0')}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function safePercentDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw.replace(/%([0-9a-fA-F]{2})/g, (_match, hex: string) => {
      return String.fromCharCode(Number.parseInt(hex, 16));
    });
  }
}

/**
 * Parses an OSC 7 working directory payload (`file://host/path`).
 * Percent-decodes the path and strips the leading `/` before Windows drive letters
 * (e.g. `/C:/Users/dev` -> `C:\Users\dev` on `win32`, or `C:/Users/dev` on non-win32).
 */
export function parseOsc7Cwd(
  data: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (!/^file:\/\//i.test(data)) {
    return undefined;
  }

  const slashIdx = data.indexOf('/', 7);
  if (slashIdx === -1) {
    return undefined;
  }

  const rawPath = data.slice(slashIdx);
  if (rawPath.length === 0) {
    return undefined;
  }

  const decoded = safePercentDecode(rawPath);
  if (decoded.length === 0) {
    return undefined;
  }

  if (/^\/[a-zA-Z]:(?:[\\/]|$)/.test(decoded)) {
    const stripped = decoded.slice(1);
    return platform === 'win32' ? stripped.replace(/\//g, '\\') : stripped;
  }

  return decoded;
}

/**
 * Applies a single parsed OSC 633 payload (without `\x1b]633;` prefix or terminator)
 * onto `state` in place, returning whether any tracked field changed.
 */
export function applyOsc633Sequence(
  state: Osc633State,
  data: string,
  expectedNonce?: string,
): Osc633ApplyResult {
  if (data.length === 0) {
    return { changed: false };
  }

  const parts = data.split(';');
  const code = parts[0];
  const nonce =
    expectedNonce !== undefined && expectedNonce.length > 0 ? expectedNonce : undefined;
  let changed = false;
  let cwdChanged: string | undefined;

  const markActive = (): void => {
    if (!state.shellIntegrationActive) {
      state.shellIntegrationActive = true;
      changed = true;
    }
  };

  switch (code) {
    case 'A':
    case 'B': {
      markActive();
      if (state.inCommand) {
        state.inCommand = false;
        changed = true;
      }
      break;
    }

    case 'C': {
      markActive();
      if (!state.inCommand) {
        state.inCommand = true;
        changed = true;
      }
      break;
    }

    case 'D': {
      markActive();
      if (state.inCommand) {
        state.inCommand = false;
        changed = true;
      }
      // The command finished: drop its command line so a later `633;C` without a fresh
      // `633;E` can never be attributed to the previous command.
      if (state.commandLine !== undefined) {
        state.commandLine = undefined;
        changed = true;
      }
      const exitArg = parts[1];
      if (exitArg !== undefined && exitArg.length > 0) {
        const parsedExit = Number.parseInt(exitArg, 10);
        if (!Number.isNaN(parsedExit) && state.lastExitCode !== parsedExit) {
          state.lastExitCode = parsedExit;
          changed = true;
        }
      }
      break;
    }

    case 'E': {
      // When the shell was launched with a nonce, `633;E;<cmdline>;<nonce>` must carry
      // that exact nonce. A spoofed/forged sequence is ignored entirely (no markActive,
      // no commandLine update, no inCommand change). A/B/C/D/P and EnvSingle* do not
      // require a nonce (VS Code's own scripts emit e.g. `633;P;Cwd=` without one).
      // Note: fish's bundled shell integration script omits the nonce on `633;E`; with a
      // configured nonce that E is legitimately rejected, matching VS Code's
      // ShellIntegrationAddon behavior.
      if (nonce !== undefined && parts[2] !== nonce) {
        return { changed: false };
      }
      markActive();
      const cmdRaw = parts[1];
      if (cmdRaw !== undefined) {
        const cmd = unescapeOsc633Value(cmdRaw);
        if (state.commandLine !== cmd) {
          state.commandLine = cmd;
          changed = true;
        }
      }
      break;
    }

    case 'EnvJson': {
      // Environment reports carry the nonce as their final field; ignore entirely on
      // mismatch. We do not track env-var reports, so a trusted report only marks the
      // shell integration stream as active.
      if (nonce !== undefined && parts[parts.length - 1] !== nonce) {
        return { changed: false };
      }
      markActive();
      break;
    }

    case 'P': {
      markActive();
      const propRaw = parts.slice(1).join(';');
      const eqIdx = propRaw.indexOf('=');
      if (eqIdx > 0) {
        const key = propRaw.slice(0, eqIdx);
        const val = unescapeOsc633Value(propRaw.slice(eqIdx + 1));
        if (state.properties[key] !== val) {
          state.properties[key] = val;
          changed = true;
        }
        if (key === 'Cwd' && val.length > 0 && state.cwd !== val) {
          state.cwd = val;
          cwdChanged = val;
          changed = true;
        }
      }
      break;
    }

    case 'F':
    case 'G':
    case 'SetMark': {
      markActive();
      break;
    }

    default:
      break;
  }

  return cwdChanged !== undefined ? { changed, cwdChanged } : { changed };
}

function sanitizeOscKey(key: string): string {
  return key.replace(/[\x00-\x1f\x7f;=]/g, '');
}

function sanitizeOscTitle(title: string): string {
  return title.replace(/[\x00-\x1f\x7f]/g, '');
}

/**
 * Serializes cached OSC 633 properties and optional window title into an OSC
 * prefix prepended ahead of the xterm screen snapshot on reattach.
 */
export function buildOscReplayPrefix(
  state: Osc633State,
  title?: string,
): string {
  let prefix = '';
  let emittedCwd = false;

  for (const [rawKey, val] of Object.entries(state.properties)) {
    const key = sanitizeOscKey(rawKey);
    if (key.length === 0) {
      continue;
    }
    if (key === 'Cwd') {
      emittedCwd = true;
      const effectiveCwd = state.cwd ?? val;
      if (effectiveCwd.length > 0) {
        prefix += `\x1b]633;P;Cwd=${escapeOsc633Value(effectiveCwd)}\x07`;
      }
      continue;
    }
    prefix += `\x1b]633;P;${key}=${escapeOsc633Value(val)}\x07`;
  }

  if (!emittedCwd && state.cwd && state.cwd.length > 0) {
    prefix += `\x1b]633;P;Cwd=${escapeOsc633Value(state.cwd)}\x07`;
  }

  const resolvedTitle = title ?? state.title;
  if (resolvedTitle && resolvedTitle.length > 0) {
    const safeTitle = sanitizeOscTitle(resolvedTitle);
    if (safeTitle.length > 0) {
      prefix += `\x1b]0;${safeTitle}\x07`;
    }
  }

  return prefix;
}
