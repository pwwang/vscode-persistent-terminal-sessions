/**
 * Pure workspace-path containment helpers (no `vscode` import).
 *
 * Used by the `persistentTerminals.revealCwd` command to decide whether a session's
 * working directory lives inside one of the current workspace folders before handing it
 * to VS Code's Explorer, with platform-aware separator/case handling.
 */

/**
 * Normalizes separators and trailing slashes for comparison, folding case on Windows.
 * Keeps root forms intact: POSIX `/` and Windows drive roots such as `C:/`.
 */
function normalizePath(value: string, platform: NodeJS.Platform): string {
  let normalized = value.trim().replace(/\\/g, '/');
  while (
    normalized.length > 1 &&
    normalized.endsWith('/') &&
    !/^[A-Za-z]:\/$/.test(normalized)
  ) {
    normalized = normalized.slice(0, -1);
  }
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Returns true when `candidatePath` equals `folderPath` or is a descendant of it.
 *
 * Handles mixed `/` and `\` separators, trailing slashes, and Windows case-insensitivity
 * without the naive-prefix trap (`/work/foo2` is NOT inside `/work/foo`).
 */
export function isPathInsideFolder(
  candidatePath: string,
  folderPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const candidate = normalizePath(candidatePath, platform);
  const folder = normalizePath(folderPath, platform);
  if (candidate.length === 0 || folder.length === 0) {
    return false;
  }
  if (candidate === folder) {
    return true;
  }
  // Root folders (`/` or `C:/`) already end with the separator; other folders need a
  // segment boundary check so sibling prefixes are rejected.
  if (folder.endsWith('/')) {
    return candidate.startsWith(folder);
  }
  return candidate.startsWith(`${folder}/`);
}

/**
 * Returns the workspace folder entry containing `candidatePath`, or undefined when none
 * matches. When nested roots overlap, the most specific (longest) folder wins.
 */
export function findContainingFolder(
  candidatePath: string,
  folderPaths: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  let bestFolder: string | undefined;
  let bestLength = -1;
  for (const folderPath of folderPaths) {
    if (!isPathInsideFolder(candidatePath, folderPath, platform)) {
      continue;
    }
    const length = normalizePath(folderPath, platform).length;
    if (length > bestLength) {
      bestFolder = folderPath;
      bestLength = length;
    }
  }
  return bestFolder;
}
