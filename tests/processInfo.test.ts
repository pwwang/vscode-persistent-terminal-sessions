import { describe, expect, it } from 'vitest';
import {
  extractCommandProcessName,
  inspectProcess,
  parseLinuxProcStat,
} from '../src/daemon/processInfo.js';

describe('processInfo', () => {
  describe('parseLinuxProcStat', () => {
    it('parses standard /proc/<pid>/stat lines', () => {
      const stat =
        '1234 (bash) S 1000 1234 1234 34816 5678 4194304 100 0 0 0 1 2 0 0 20 0 1 0 12345';
      expect(parseLinuxProcStat(stat)).toEqual({
        comm: 'bash',
        tpgid: 5678,
      });
    });

    it('handles comm names containing spaces and nested parentheses', () => {
      const withSpaces =
        '42 (Web Content) S 1 42 42 0 99 4194304 0 0';
      expect(parseLinuxProcStat(withSpaces)).toEqual({
        comm: 'Web Content',
        tpgid: 99,
      });

      const withParens =
        '77 (node (worker 1)) R 10 77 77 34817 888 4194304 0 0';
      expect(parseLinuxProcStat(withParens)).toEqual({
        comm: 'node (worker 1)',
        tpgid: 888,
      });
    });

    it('handles negative tpgid and rejects malformed input', () => {
      const noTty = '500 (systemd) S 1 500 500 0 -1 4194304';
      expect(parseLinuxProcStat(noTty)).toEqual({
        comm: 'systemd',
        tpgid: -1,
      });

      expect(parseLinuxProcStat('')).toBeNull();
      expect(parseLinuxProcStat('1234 bash S 1 2 3 4 5')).toBeNull();
      expect(parseLinuxProcStat('1234 (bash) S 1 2')).toBeNull();
      expect(parseLinuxProcStat('1234 (bash) S 1 2 3 4 notanumber')).toBeNull();
    });
  });

  describe('inspectProcess', () => {
    it('passes through cleaned basename on Windows without spawning processes', async () => {
      await expect(
        inspectProcess(4321, 'C:\\Windows\\System32\\cmd.exe', 'win32'),
      ).resolves.toEqual({ processName: 'cmd.exe' });

      await expect(
        inspectProcess(4321, 'pwsh.exe', 'win32'),
      ).resolves.toEqual({ processName: 'pwsh.exe' });

      await expect(inspectProcess(4321, '', 'win32')).resolves.toEqual({});
    });

    it('ignores xterm TERM placeholders as process names on Windows', async () => {
      await expect(inspectProcess(4321, 'xterm-256color', 'win32')).resolves.toEqual({});
      await expect(inspectProcess(4321, 'xterm', 'win32')).resolves.toEqual({});
      await expect(inspectProcess(0, 'xterm-256color', 'win32')).resolves.toEqual({});
      await expect(inspectProcess(4321, 'XTERM-256COLOR', 'win32')).resolves.toEqual({});
      // Non-Windows platforms keep the fallback untouched.
      await expect(inspectProcess(0, 'xterm-256color', 'linux')).resolves.toEqual({
        processName: 'xterm-256color',
      });
    });

    it('passes through cleaned basename on macOS safely', async () => {
      await expect(
        inspectProcess(9999, '/bin/zsh', 'darwin'),
      ).resolves.toEqual({ processName: 'zsh' });
    });

    it('handles invalid pids gracefully', async () => {
      await expect(inspectProcess(0, 'bash', 'linux')).resolves.toEqual({
        processName: 'bash',
      });
      await expect(inspectProcess(-5, undefined, 'win32')).resolves.toEqual({});
    });

    it.runIf(process.platform === 'linux')(
      'inspects the current Linux process via /proc without child processes',
      async () => {
        const result = await inspectProcess(process.pid, 'fallback', 'linux');
        expect(result.cwd).toBeTruthy();
        expect(result.cwd!.startsWith('/')).toBe(true);
        expect(result.processName).toBeTruthy();
      },
    );
  });

  describe('extractCommandProcessName', () => {
    it('extracts the first command token from a plain command line', () => {
      expect(extractCommandProcessName('python train.py')).toBe('python');
      expect(extractCommandProcessName('  npm   test  ')).toBe('npm');
      expect(extractCommandProcessName('vim')).toBe('vim');
    });

    it('strips surrounding quotes around a path containing spaces', () => {
      expect(extractCommandProcessName('"C:\\Program Files\\Python311\\python.exe" -m pytest')).toBe(
        'python.exe',
      );
      expect(extractCommandProcessName("'C:\\Program Files\\Git\\bin\\git.exe' status")).toBe(
        'git.exe',
      );
    });

    it('strips leading PowerShell call operators and quotes', () => {
      expect(extractCommandProcessName('& "C:\\Program Files\\Python311\\python.exe" train.py')).toBe(
        'python.exe',
      );
      expect(extractCommandProcessName("& 'C:\\Program Files\\Git\\bin\\git.exe' status")).toBe(
        'git.exe',
      );
      expect(extractCommandProcessName('&  ./run.ps1')).toBe('run.ps1');
      expect(extractCommandProcessName('&"C:\\Tools\\node.exe" app.js')).toBe('node.exe');
    });

    it('skips leading environment assignments (bash and PowerShell forms)', () => {
      expect(extractCommandProcessName('FOO=bar python train.py')).toBe('python');
      expect(extractCommandProcessName('FOO="bar baz" BAR=1 npm test')).toBe('npm');
      expect(extractCommandProcessName('$env:PATH="C:\\Python;C:\\Windows"; python train.py')).toBe(
        'python',
      );
      expect(extractCommandProcessName('PATH=/usr/bin:/bin node server.js')).toBe('node');
    });

    it('strips directory prefixes (POSIX and Windows) down to the executable basename', () => {
      expect(extractCommandProcessName('C:/Users/alice/venv/Scripts/python.exe script.py')).toBe(
        'python.exe',
      );
      expect(extractCommandProcessName('C:\\Python311\\python.exe train.py')).toBe('python.exe');
      expect(extractCommandProcessName('./scripts/run.sh --flag')).toBe('run.sh');
      expect(extractCommandProcessName('/usr/local/bin/node app.js')).toBe('node');
      expect(extractCommandProcessName('.\\venv\\Scripts\\python.exe train.py')).toBe('python.exe');
    });

    it('returns undefined when there is no command token (empty, whitespace, only assignments/operators)', () => {
      expect(extractCommandProcessName('')).toBeUndefined();
      expect(extractCommandProcessName('   ')).toBeUndefined();
      expect(extractCommandProcessName('FOO=bar')).toBeUndefined();
      expect(extractCommandProcessName('&')).toBeUndefined();
      expect(extractCommandProcessName('& && ;')).toBeUndefined();
    });

    it('stops at shell control operators so later commands are not mistaken for the first token', () => {
      expect(extractCommandProcessName('cd /tmp && python train.py')).toBe('cd');
      expect(extractCommandProcessName('echo hi; ls')).toBe('echo');
    });
  });
});
