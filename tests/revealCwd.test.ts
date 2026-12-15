import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { resetVscodeMock, state as vscodeState, workspace } from './helpers/vscodeMock.js';

const hoisted = vi.hoisted(() => ({
  lookupSession: vi.fn<(sessionId: string) => Promise<{ id: string; cwd: string } | undefined>>(),
}));

vi.mock('vscode', async () => await import('./helpers/vscodeMock.js'));

vi.mock('../src/extension/daemonClient.js', () => ({
  DaemonClient: class {
    public async updateProxies(): Promise<Record<string, unknown>> {
      return {};
    }
    public async list(): Promise<unknown[]> {
      return [];
    }
    public dispose(): void {
      // no-op
    }
  },
}));

vi.mock('../src/extension/terminalManager.js', () => ({
  SHUTDOWN_TIMEOUT_MS: 1000,
  TerminalManager: class {
    public registerTerminalProfileProvider(): { dispose(): void } {
      return { dispose: () => undefined };
    }
    public onDidChangeAttachments(_listener: () => void): { dispose(): void } {
      return { dispose: () => undefined };
    }
    public async refreshBootstrapEnv(): Promise<null> {
      return null;
    }
    public async autoReattach(): Promise<void> {
      // no-op
    }
    public async lookupSession(
      sessionId: string,
    ): Promise<{ id: string; cwd: string } | undefined> {
      return hoisted.lookupSession(sessionId);
    }
    public hasSession(_sessionId: string): boolean {
      return false;
    }
    public async shutdown(): Promise<void> {
      // no-op
    }
    public dispose(): void {
      // no-op
    }
  },
}));

vi.mock('../src/extension/sidebarProvider.js', () => ({
  SessionsTreeProvider: class {
    public async refresh(): Promise<void> {
      // no-op
    }
    public findSession(): undefined {
      return undefined;
    }
    public refreshLocalState(): void {
      // no-op
    }
    public dispose(): void {
      // no-op
    }
  },
  SessionItem: class {},
  SessionGroupItem: class {},
}));

vi.mock('../src/extension/tempSweep.js', () => ({
  sweepStaleTempArtifacts: vi.fn(async () => undefined),
}));

import { activate } from '../src/extension/extension.js';

function createExtensionContext(): vscode.ExtensionContext {
  return {
    subscriptions: [],
    secrets: {
      get: async () => undefined,
      store: async () => undefined,
    },
    globalStorageUri: { fsPath: path.join(os.tmpdir(), 'pt-reveal-test-storage') },
    extensionPath: process.cwd(),
  } as unknown as vscode.ExtensionContext;
}

function revealHandler(): (...args: unknown[]) => unknown {
  const handler = vscodeState.registeredCommands.get('persistentTerminals.revealCwd');
  expect(handler).toBeDefined();
  if (!handler) {
    throw new Error('revealCwd handler was not registered');
  }
  return handler;
}

describe('persistentTerminals.revealCwd', () => {
  let workspaceRoot: string;
  let cwd: string;

  beforeEach(async () => {
    resetVscodeMock();
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-reveal-ws-'));
    cwd = path.join(workspaceRoot, 'packages', 'app');
    fs.mkdirSync(cwd, { recursive: true });
    workspace.workspaceFolders = [{ uri: { fsPath: workspaceRoot } }];
    hoisted.lookupSession.mockReset();
    hoisted.lookupSession.mockResolvedValue({ id: 'session-1', cwd });
    await activate(createExtensionContext());
  });

  afterEach(() => {
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  });

  it('reveals the working directory and then expands the revealed folder', async () => {
    await revealHandler()('session-1');

    expect(vscodeState.errorMessages).toEqual([]);
    expect(vscodeState.executeCommandCalls.map((call) => call.command)).toEqual([
      'revealInExplorer',
      'list.expand',
    ]);
    const revealed = vscodeState.executeCommandCalls[0]?.args[0] as { fsPath?: string } | undefined;
    expect(revealed?.fsPath).toBe(cwd);
    expect(hoisted.lookupSession).toHaveBeenCalledWith('session-1');
  });

  it('still resolves when list.expand is unavailable', async () => {
    vscodeState.failingCommands.add('list.expand');

    await expect(revealHandler()('session-1')).resolves.toBeUndefined();

    expect(vscodeState.executeCommandCalls.map((call) => call.command)).toEqual([
      'revealInExplorer',
      'list.expand',
    ]);
    expect(vscodeState.errorMessages).toEqual([]);
    expect(vscodeState.outputLines.some((line) => line.includes('list.expand'))).toBe(true);
  });
});
