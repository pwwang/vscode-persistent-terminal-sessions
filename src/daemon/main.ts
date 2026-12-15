import fs from 'node:fs';
import {
  ensureRuntimeDir,
  getDaemonLogPath,
  getDaemonPidPath,
} from '../common/paths.js';
import { DaemonServer } from './server.js';

function createFileLogger(logPath: string): (msg: string) => void {
  return (msg: string): void => {
    const line = `[${new Date().toISOString()}] [pid=${process.pid}] ${msg}\n`;
    try {
      fs.appendFileSync(logPath, line, 'utf8');
    } catch {
      // Ignore logging failures if runtime dir is removed externally.
    }
  };
}

function writePidFile(pidPath: string): void {
  try {
    fs.writeFileSync(pidPath, `${process.pid}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Best effort.
  }
}

function removeOwnPidFile(pidPath: string): void {
  try {
    const existing = fs.readFileSync(pidPath, 'utf8').trim();
    if (existing === String(process.pid)) {
      fs.unlinkSync(pidPath);
    }
  } catch {
    // Best effort.
  }
}

async function main(): Promise<void> {
  if (process.platform !== 'win32') {
    process.on('SIGHUP', () => {
      // Ignore SIGHUP so closing a terminal, SSH session, or VS Code never kills the daemon.
    });
    process.on('SIGPIPE', () => {
      // Ignore broken-pipe signals from abruptly disconnected clients.
    });
  }

  ensureRuntimeDir();
  const logPath = getDaemonLogPath();
  const pidPath = getDaemonPidPath();
  const log = createFileLogger(logPath);

  process.on('uncaughtException', (err) => {
    log(`UNCAUGHT_EXCEPTION: ${err.stack ?? err.message}`);
  });

  process.on('unhandledRejection', (reason) => {
    const detail =
      reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
    log(`UNHANDLED_REJECTION: ${detail}`);
  });

  let exiting = false;
  let wrotePidFile = false;
  const server = new DaemonServer({
    logger: log,
    onShutdown: () => {
      if (wrotePidFile) {
        removeOwnPidFile(pidPath);
      }
      if (!exiting) {
        exiting = true;
        log('Daemon shutdown complete, exiting.');
        const timer = setTimeout(() => {
          process.exit(0);
        }, 50);
        timer.unref?.();
        process.exitCode = 0;
      }
    },
  });

  process.on('exit', () => {
    // Only remove the pid file if THIS process wrote it; a losing duplicate startup must
    // never clobber or unlink the winning daemon's pid file.
    if (wrotePidFile) {
      removeOwnPidFile(pidPath);
    }
  });

  const handleTerminationSignal = (signal: NodeJS.Signals): void => {
    if (exiting) {
      return;
    }
    log(`Received ${signal}, shutting down cleanly...`);
    void server.shutdown({ killSessions: true }).finally(() => {
      removeOwnPidFile(pidPath);
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => handleTerminationSignal('SIGTERM'));
  process.on('SIGINT', () => handleTerminationSignal('SIGINT'));

  try {
    await server.start();
    // Write the pid file only after winning the listen race, so a duplicate daemon that
    // loses with EADDRINUSE never overwrites or deletes the winner's pid file.
    writePidFile(pidPath);
    wrotePidFile = true;
    log(`Daemon started successfully on ${server.endpoint}`);
  } catch (err) {
    if (wrotePidFile) {
      removeOwnPidFile(pidPath);
    }
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EADDRINUSE') {
      log(`FATAL: another daemon is already listening on ${server.endpoint} (EADDRINUSE)`);
    } else {
      const detail =
        err instanceof Error ? (err.stack ?? err.message) : String(err);
      log(`FATAL: failed to start daemon: ${detail}`);
    }
    process.exit(1);
  }
}

void main();
