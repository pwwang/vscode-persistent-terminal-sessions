import { Terminal } from '@xterm/headless';
import { describe, expect, it } from 'vitest';
import {
  applyOsc633Sequence,
  buildOscReplayPrefix,
  cloneOsc633State,
  createInitialOsc633State,
  escapeOsc633Value,
  parseOsc7Cwd,
  unescapeOsc633Value,
} from '../src/daemon/osc633.js';

describe('osc633', () => {
  describe('escapeOsc633Value and unescapeOsc633Value', () => {
    it('unescapes backslashes and hex escapes in a single pass', () => {
      expect(unescapeOsc633Value('hello\\x3bworld')).toBe('hello;world');
      expect(unescapeOsc633Value('line1\\x0aline2')).toBe('line1\nline2');
      expect(unescapeOsc633Value('C:\\\\Users\\\\dev')).toBe('C:\\Users\\dev');
      // Escaped backslash followed by literal x3b must NOT decode to semicolon.
      expect(unescapeOsc633Value('\\\\x3b')).toBe('\\x3b');
      expect(unescapeOsc633Value('upper\\x3Blower\\x3b')).toBe('upper;lower;');
      expect(unescapeOsc633Value('trailing\\')).toBe('trailing\\');
      expect(unescapeOsc633Value('invalid\\xZZkeep')).toBe('invalid\\xZZkeep');
    });

    it('round-trips arbitrary special strings cleanly', () => {
      const samples = [
        'C:\\Users\\alice\\my;project\\dir',
        'echo "hi"; ls\n\r\t\x07\x1b',
        '\\\\x3b\\\\x0a\\',
        'plain ascii text',
        'unicode /home/用户/项目',
      ];
      for (const sample of samples) {
        const escaped = escapeOsc633Value(sample);
        expect(escaped).not.toContain(';');
        expect(escaped).not.toContain('\x07');
        expect(escaped).not.toContain('\x1b');
        expect(escaped).not.toContain('\n');
        expect(unescapeOsc633Value(escaped)).toBe(sample);
      }
    });
  });

  describe('parseOsc7Cwd', () => {
    it('parses Unix file:// URLs with host and percent-encoding', () => {
      expect(
        parseOsc7Cwd('file://devbox/home/alice/my%20project', 'linux'),
      ).toBe('/home/alice/my project');
      expect(parseOsc7Cwd('file:///var/tmp/work%231', 'darwin')).toBe(
        '/var/tmp/work#1',
      );
    });

    it('parses Windows file:// URLs and strips leading slash before drive letters', () => {
      expect(
        parseOsc7Cwd('file://DESKTOP-01/C:/Users/alice/my%20repo', 'win32'),
      ).toBe('C:\\Users\\alice\\my repo');
      expect(parseOsc7Cwd('file:///D:/work/app', 'win32')).toBe('D:\\work\\app');
      expect(parseOsc7Cwd('file://host/C:/Users/alice', 'linux')).toBe(
        'C:/Users/alice',
      );
    });

    it('returns undefined for invalid or non-file payloads', () => {
      expect(parseOsc7Cwd('')).toBeUndefined();
      expect(parseOsc7Cwd('https://example.com/foo')).toBeUndefined();
      expect(parseOsc7Cwd('file://host-without-slash')).toBeUndefined();
    });
  });

  describe('applyOsc633Sequence', () => {
    it('tracks A/B/C/D/E/P lifecycle transitions accurately', () => {
      const state = createInitialOsc633State();

      expect(applyOsc633Sequence(state, 'A')).toEqual({ changed: true });
      expect(state.shellIntegrationActive).toBe(true);
      expect(state.inCommand).toBe(false);

      // Idempotent A reports changed: false
      expect(applyOsc633Sequence(state, 'A')).toEqual({ changed: false });

      expect(applyOsc633Sequence(state, 'B')).toEqual({ changed: false });

      expect(
        applyOsc633Sequence(state, 'E;echo hi\\x3b echo bye;nonce-123'),
      ).toEqual({ changed: true });
      expect(state.commandLine).toBe('echo hi; echo bye');

      expect(applyOsc633Sequence(state, 'C')).toEqual({ changed: true });
      expect(state.inCommand).toBe(true);

      expect(applyOsc633Sequence(state, 'D;0')).toEqual({ changed: true });
      expect(state.inCommand).toBe(false);
      expect(state.lastExitCode).toBe(0);

      expect(applyOsc633Sequence(state, 'D;127')).toEqual({ changed: true });
      expect(state.lastExitCode).toBe(127);
    });

    it('clears the tracked command line when the command finishes (633;D)', () => {
      const state = createInitialOsc633State();
      applyOsc633Sequence(state, 'E;python train.py;nonce-1');
      applyOsc633Sequence(state, 'C');
      expect(state.commandLine).toBe('python train.py');

      expect(applyOsc633Sequence(state, 'D;0')).toEqual({ changed: true });
      expect(state.commandLine).toBeUndefined();
      expect(state.inCommand).toBe(false);

      // A later C without a fresh E must not resurrect the previous command line.
      applyOsc633Sequence(state, 'C');
      expect(state.commandLine).toBeUndefined();
    });

    it('tracks P;Key=Val properties including Cwd and rich shell integration flags', () => {
      const state = createInitialOsc633State();

      expect(
        applyOsc633Sequence(state, 'P;Cwd=C:\\\\Users\\\\alice\\\\my\\x3bapp'),
      ).toEqual({
        changed: true,
        cwdChanged: 'C:\\Users\\alice\\my;app',
      });
      expect(state.cwd).toBe('C:\\Users\\alice\\my;app');
      expect(state.properties.Cwd).toBe('C:\\Users\\alice\\my;app');

      // Repeating same Cwd does not report changed
      expect(
        applyOsc633Sequence(state, 'P;Cwd=C:\\\\Users\\\\alice\\\\my\\x3bapp'),
      ).toEqual({ changed: false });

      applyOsc633Sequence(state, 'P;PromptType=pwsh');
      applyOsc633Sequence(state, 'P;IsWindows=True');
      applyOsc633Sequence(state, 'P;HasRichCommandDetection=True');
      applyOsc633Sequence(state, 'P;ContinuationPrompt=>> ');
      applyOsc633Sequence(state, 'P;Prompt=PS C:\\\\> ');

      expect(state.properties).toEqual({
        Cwd: 'C:\\Users\\alice\\my;app',
        PromptType: 'pwsh',
        IsWindows: 'True',
        HasRichCommandDetection: 'True',
        ContinuationPrompt: '>> ',
        Prompt: 'PS C:\\> ',
      });

      const cloned = cloneOsc633State(state);
      cloned.properties.PromptType = 'bash';
      expect(state.properties.PromptType).toBe('pwsh');
    });

    it('accepts 633;E when the nonce matches the expected shell integration nonce', () => {
      const state = createInitialOsc633State();
      const res = applyOsc633Sequence(state, 'E;echo hi;nonce-abc', 'nonce-abc');
      expect(res).toEqual({ changed: true });
      expect(state.commandLine).toBe('echo hi');
      expect(state.shellIntegrationActive).toBe(true);
    });

    it('ignores 633;E with a spoofed or missing nonce when one is expected', () => {
      const state = createInitialOsc633State();
      expect(
        applyOsc633Sequence(state, 'E;rm -rf /;deadbeef', 'nonce-abc'),
      ).toEqual({ changed: false });
      expect(state.commandLine).toBeUndefined();
      expect(state.inCommand).toBe(false);
      expect(state.shellIntegrationActive).toBe(false);

      // A spoofed sequence must not overwrite a previously trusted command line or
      // alter inCommand state.
      applyOsc633Sequence(state, 'E;echo hi;nonce-abc', 'nonce-abc');
      applyOsc633Sequence(state, 'C', 'nonce-abc');
      expect(state.inCommand).toBe(true);
      expect(
        applyOsc633Sequence(state, 'E;rm -rf /;deadbeef', 'nonce-abc'),
      ).toEqual({ changed: false });
      expect(state.commandLine).toBe('echo hi');
      expect(state.inCommand).toBe(true);
    });

    it('accepts 633;E with any command line when no expected nonce is configured', () => {
      const state = createInitialOsc633State();
      expect(applyOsc633Sequence(state, 'E;echo hi')).toEqual({ changed: true });
      expect(state.commandLine).toBe('echo hi');
    });

    it('ignores 633;E that omits the nonce when one is configured', () => {
      const state = createInitialOsc633State();
      expect(applyOsc633Sequence(state, 'E;echo hi;', 'nonce-abc')).toEqual({
        changed: false,
      });
      expect(applyOsc633Sequence(state, 'E;echo hi', 'nonce-abc')).toEqual({
        changed: false,
      });
      expect(state.commandLine).toBeUndefined();
      expect(state.shellIntegrationActive).toBe(false);
    });

    it('ignores 633;EnvJson when its nonce does not match', () => {
      const state = createInitialOsc633State();
      expect(
        applyOsc633Sequence(state, 'EnvJson;{"A":"B"};wrong', 'nonce-abc'),
      ).toEqual({ changed: false });
      expect(state.shellIntegrationActive).toBe(false);

      expect(
        applyOsc633Sequence(state, 'EnvJson;{"A":"B"};nonce-abc', 'nonce-abc'),
      ).toEqual({ changed: true });
      expect(state.shellIntegrationActive).toBe(true);
    });
  });

  describe('buildOscReplayPrefix', () => {
    it('round-trips properties and title through @xterm/headless', async () => {
      const original = createInitialOsc633State();
      applyOsc633Sequence(original, 'P;Cwd=/home/alice/semi\\x3bcolon');
      applyOsc633Sequence(original, 'P;PromptType=bash');
      applyOsc633Sequence(original, 'P;IsWindows=False');
      applyOsc633Sequence(original, 'P;HasRichCommandDetection=True');
      applyOsc633Sequence(original, 'P;ContinuationPrompt=> ');
      applyOsc633Sequence(original, 'P;Prompt=$ ');

      const prefix = buildOscReplayPrefix(original, 'alice@dev: ~/repo');

      const replayed = createInitialOsc633State();
      let replayedTitle = '';

      const term = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
      try {
        term.parser.registerOscHandler(633, (data) => {
          applyOsc633Sequence(replayed, data);
          return true;
        });
        term.onTitleChange((title) => {
          replayedTitle = title;
        });

        await new Promise<void>((resolve) => {
          term.write(prefix, resolve);
        });
      } finally {
        term.dispose();
      }

      expect(replayed.shellIntegrationActive).toBe(true);
      expect(replayed.cwd).toBe('/home/alice/semi;colon');
      expect(replayed.properties).toEqual(original.properties);
      expect(replayedTitle).toBe('alice@dev: ~/repo');
    });

    it('emits Cwd property even when cwd came only from OSC 7', () => {
      const state = createInitialOsc633State();
      state.cwd = '/workspace/project';
      const prefix = buildOscReplayPrefix(state);
      expect(prefix).toBe('\x1b]633;P;Cwd=/workspace/project\x07');
    });
  });
});
