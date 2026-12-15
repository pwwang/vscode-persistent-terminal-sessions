import { describe, expect, it } from 'vitest';
import { findContainingFolder, isPathInsideFolder } from '../src/extension/workspacePaths.js';

describe('workspacePaths.isPathInsideFolder', () => {
  describe('POSIX paths', () => {
    it('accepts equal paths', () => {
      expect(isPathInsideFolder('/work/foo', '/work/foo', 'linux')).toBe(true);
      expect(isPathInsideFolder('/work/foo', '/work/foo', 'darwin')).toBe(true);
    });

    it('accepts nested descendants', () => {
      expect(isPathInsideFolder('/work/foo/bar', '/work/foo', 'linux')).toBe(true);
      expect(isPathInsideFolder('/work/foo/bar/baz', '/work/foo', 'linux')).toBe(true);
    });

    it('rejects the parent, siblings, and unrelated paths', () => {
      expect(isPathInsideFolder('/work', '/work/foo', 'linux')).toBe(false);
      expect(isPathInsideFolder('/work/foo', '/work/foo/bar', 'linux')).toBe(false);
      expect(isPathInsideFolder('/work/bar', '/work/foo', 'linux')).toBe(false);
      expect(isPathInsideFolder('/etc/passwd', '/work/foo', 'linux')).toBe(false);
    });

    it('rejects naive prefix matches', () => {
      expect(isPathInsideFolder('/work/foo2', '/work/foo', 'linux')).toBe(false);
      expect(isPathInsideFolder('/work/foo2/bar', '/work/foo', 'linux')).toBe(false);
      expect(isPathInsideFolder('/work/foobar', '/work/foo', 'linux')).toBe(false);
    });

    it('ignores trailing slashes on either side', () => {
      expect(isPathInsideFolder('/work/foo/', '/work/foo', 'linux')).toBe(true);
      expect(isPathInsideFolder('/work/foo', '/work/foo/', 'linux')).toBe(true);
      expect(isPathInsideFolder('/work/foo/bar///', '/work/foo/', 'linux')).toBe(true);
    });

    it('treats backslashes as separators', () => {
      expect(isPathInsideFolder('/work/foo\\bar', '/work/foo', 'linux')).toBe(true);
      expect(isPathInsideFolder('\\work\\foo\\bar', '\\work\\foo', 'linux')).toBe(true);
    });

    it('stays case-sensitive on POSIX platforms', () => {
      expect(isPathInsideFolder('/work/Foo', '/work/foo', 'linux')).toBe(false);
      expect(isPathInsideFolder('/work/foo/bar', '/work/Foo', 'darwin')).toBe(false);
    });

    it('handles the POSIX root folder', () => {
      expect(isPathInsideFolder('/', '/', 'linux')).toBe(true);
      expect(isPathInsideFolder('/work', '/', 'linux')).toBe(true);
      expect(isPathInsideFolder('/work/foo', '/', 'linux')).toBe(true);
      expect(isPathInsideFolder('relative/path', '/', 'linux')).toBe(false);
      expect(isPathInsideFolder('', '/', 'linux')).toBe(false);
    });

    it('returns false for an empty folder path', () => {
      expect(isPathInsideFolder('/work/foo', '', 'linux')).toBe(false);
    });
  });

  describe('Windows paths', () => {
    it('accepts equal paths with mixed separators and trailing slashes', () => {
      expect(isPathInsideFolder('C:\\work\\foo', 'C:\\work\\foo', 'win32')).toBe(true);
      expect(isPathInsideFolder('C:/work/foo/', 'C:\\work\\foo', 'win32')).toBe(true);
      expect(isPathInsideFolder('C:\\work\\foo\\', 'C:/work/foo/', 'win32')).toBe(true);
    });

    it('accepts nested descendants with mixed separators', () => {
      expect(isPathInsideFolder('C:\\work\\foo\\bar', 'C:/work/foo', 'win32')).toBe(true);
      expect(isPathInsideFolder('C:/work/foo/bar/baz', 'C:\\work\\foo', 'win32')).toBe(true);
    });

    it('rejects naive prefix matches', () => {
      expect(isPathInsideFolder('C:\\work\\foo2', 'C:\\work\\foo', 'win32')).toBe(false);
      expect(isPathInsideFolder('C:\\work\\foo2\\bar', 'C:\\work\\foo', 'win32')).toBe(false);
      expect(isPathInsideFolder('C:/work/foobar', 'C:/work/foo', 'win32')).toBe(false);
    });

    it('is case-insensitive for drive letters and path segments', () => {
      expect(isPathInsideFolder('c:\\work\\foo', 'C:\\Work\\Foo', 'win32')).toBe(true);
      expect(isPathInsideFolder('C:\\WORK\\FOO\\BAR', 'c:/work/foo', 'win32')).toBe(true);
      expect(isPathInsideFolder('C:\\Work\\Foo', 'c:\\work\\foo', 'win32')).toBe(true);
    });

    it('handles drive roots', () => {
      expect(isPathInsideFolder('C:\\', 'C:/', 'win32')).toBe(true);
      expect(isPathInsideFolder('C:\\work', 'C:\\', 'win32')).toBe(true);
      expect(isPathInsideFolder('c:/work/foo', 'C:\\', 'win32')).toBe(true);
      expect(isPathInsideFolder('D:\\work', 'C:\\', 'win32')).toBe(false);
      expect(isPathInsideFolder('C:\\work', 'D:\\', 'win32')).toBe(false);
    });

    it('rejects a path on a different drive sharing a string prefix', () => {
      expect(isPathInsideFolder('C:\\work', 'C:/work2', 'win32')).toBe(false);
    });
  });

  it('defaults to the current process platform', () => {
    expect(isPathInsideFolder('/work/foo', '/WORK/FOO')).toBe(process.platform === 'win32');
  });
});

describe('workspacePaths.findContainingFolder', () => {
  it('returns undefined when no workspace folder contains the path', () => {
    expect(findContainingFolder('/elsewhere/project', ['/work/foo', '/work/bar'], 'linux')).toBeUndefined();
    expect(findContainingFolder('/work/foo2', ['/work/foo'], 'linux')).toBeUndefined();
  });

  it('returns undefined for an empty workspace folder list', () => {
    expect(findContainingFolder('/work/foo', [], 'linux')).toBeUndefined();
  });

  it('picks the matching folder among several workspace roots', () => {
    const roots = ['/work/alpha', '/work/beta', '/work/gamma'];
    expect(findContainingFolder('/work/beta/src/index.ts', roots, 'linux')).toBe('/work/beta');
    expect(findContainingFolder('/work/gamma', roots, 'linux')).toBe('/work/gamma');
    expect(findContainingFolder('/work/alpha/deep/nested', roots, 'linux')).toBe('/work/alpha');
  });

  it('prefers the most specific folder when workspace roots are nested', () => {
    const roots = ['/work', '/work/project', '/work/project/packages/app'];
    expect(findContainingFolder('/work/project/packages/app/src', roots, 'linux')).toBe(
      '/work/project/packages/app',
    );
    expect(findContainingFolder('/work/project/docs', roots, 'linux')).toBe('/work/project');
    expect(findContainingFolder('/work/other', roots, 'linux')).toBe('/work');
  });

  it('matches Windows paths case-insensitively and returns the original entry', () => {
    const roots = ['C:\\Work\\Alpha', 'C:/Work/Beta/'];
    expect(findContainingFolder('c:\\work\\beta\\src\\main.ts', roots, 'win32')).toBe(
      'C:/Work/Beta/',
    );
    expect(findContainingFolder('C:\\work\\alpha', roots, 'win32')).toBe('C:\\Work\\Alpha');
    expect(findContainingFolder('D:\\work\\alpha', roots, 'win32')).toBeUndefined();
  });

  it('matches descendant paths when the containing folder is a POSIX root', () => {
    expect(findContainingFolder('/work/file', ['/', '/work'], 'linux')).toBe('/work');
    expect(findContainingFolder('/etc/hosts', ['/'], 'linux')).toBe('/');
  });
});
