import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  parseBootstrapPayload,
  writeBootstrapPayload,
} from '../src/common/bootstrapPayload.js';

describe('bootstrapPayload', () => {
  it('parses valid payloads and filters non-string env/argv entries', () => {
    const text = JSON.stringify({
      env: { PATH: '/usr/bin', NUM: 42, EMTPY: null },
      argv: ['--flag', 7, 'value'],
    });
    expect(parseBootstrapPayload(text)).toEqual({
      env: { PATH: '/usr/bin' },
      argv: ['--flag', 'value'],
    });
  });

  it('returns null for partial or corrupt JSON payloads', () => {
    expect(parseBootstrapPayload('')).toBeNull();
    expect(parseBootstrapPayload('{"env":')).toBeNull();
    expect(parseBootstrapPayload('null')).toBeNull();
    expect(parseBootstrapPayload('{"env":"not-object","argv":[]}')).toBeNull();
  });

  it('writes payloads that parse back cleanly', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pterm-boot-payload-'));
    try {
      const outPath = path.join(dir, 'payload.json');
      const payload = JSON.stringify({ env: { FOO: 'bar' }, argv: ['a'] });
      writeBootstrapPayload(outPath, payload);
      expect(parseBootstrapPayload(fs.readFileSync(outPath, 'utf8'))).toEqual({
        env: { FOO: 'bar' },
        argv: ['a'],
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform !== 'win32')(
    'writes the bootstrap payload with owner-only 0o600 permissions',
    () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pterm-boot-mode-'));
      try {
        const outPath = path.join(dir, 'secret.json');
        writeBootstrapPayload(outPath, JSON.stringify({ env: {}, argv: [] }));
        const stat = fs.statSync(outPath);
        expect(stat.mode & 0o777).toBe(0o600);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
