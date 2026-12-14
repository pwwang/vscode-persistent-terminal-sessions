# Persistent Terminals — Implementation Plan (Native Windows + Unix)

**Goal:** Build a clean, zero-tmux, zero-AI-bloat VS Code extension that gives native-feel persistent terminals surviving tab close, window reload, SSH disconnect, and full VS Code quit across Windows, macOS, Linux, WSL, Remote-SSH, and Dev Containers.

**Architecture:**
- `"extensionKind": ["workspace"]` so the extension and daemon run directly on the workspace host (local OS, SSH host, WSL distro, or Dev Container).
- Detached per-user Node.js background daemon owning real PTYs via N-API `node-pty`, mirroring output into `@xterm/headless` + `@xterm/addon-serialize` for full scrollback/screen restore, caching OSC 633/7/0/2 properties, and exposing stable local IPC byte-forwarding proxies (`VSCODE_IPC_HOOK_CLI`, `VSCODE_GIT_IPC_HANDLE`, `SSH_AUTH_SOCK`).
- Cross-platform IPC: Windows Named Pipes (`\\.\pipe\pterm-<user>-<inst>`) and Unix domain sockets (`$XDG_RUNTIME_DIR/persistent-terminals/<inst>/daemon.sock`).
- Cross-platform detached daemon spawn: Windows prefers system `node.exe` (falls back to `ELECTRON_RUN_AS_NODE=1`) with `detached: true, windowsHide: true`; Linux uses `systemd-run --user` (when logind `KillUserProcesses=yes` + linger) or double-fork; macOS uses double-fork.
- Native VS Code UI via `vscode.Pseudoterminal` (not Webview, not tmux), automatic VS Code Shell Integration via `vscode.env.appRoot` scripts (`pwsh`/`powershell`, `bash`, `zsh`, `fish`), movable Activity Bar `TreeDataProvider` sidebar, Explorer folder right-click (`explorer/context`), and terminal `+` profile provider.
- **Detach-only close lifecycle:** Closing a terminal tab, reloading, or quitting VS Code only detaches the client; only shell `exit` or explicit sidebar **Kill** ends a session.

**Tech Stack:** TypeScript, esbuild, `node-pty` (N-API v1.1+), `@xterm/headless`, `@xterm/addon-serialize`, Vitest, `@vscode/vsce`.

---

## Tasks

### Task 1: Project Scaffold, Manifest, Protocol, Paths & IPC Framing
- Repo: `F:\E\hermes-workspace\vscode-persistent-terminals`
- Create `package.json`, `tsconfig.json`, `esbuild.mjs`, `.gitignore`, `.vscodeignore`, `LICENSE`, `media/icon.svg`
- Implement `src/common/types.ts`, `src/common/protocol.ts`, `src/common/paths.ts`, `src/common/ipc.ts`
- Install dependencies (`npm install`), verify `node-pty` native addon loads on Windows x64
- Tests: `tests/protocol.test.ts`, `tests/paths.test.ts`

### Task 2: Cross-Platform Background Daemon, Session Engine, IPC Proxy & Launcher
- Implement `src/daemon/session.ts` (`node-pty` + `@xterm/headless` + `@xterm/addon-serialize` + OSC 633/7/0/2 tracking + multi-client attach/detach)
- Implement `src/daemon/processInfo.ts` (Linux `/proc`, macOS `ps`, Windows `pty.process` + OSC CWD)
- Implement `src/daemon/ipcProxy.ts` (stable Named Pipe / Unix Socket byte-forwarding proxies for VS Code CLI/Git/SSH sockets)
- Implement `src/daemon/store.ts` (atomic metadata persistence for client attached lists & custom names)
- Implement `src/daemon/server.ts` & `src/daemon/main.ts` (NDJSON RPC server, `SIGHUP`/`SIGPIPE` resilience, clean shutdown)
- Implement `src/daemon/launcher.ts` (Windows detached `node.exe`/Electron fallback, Linux `systemd-run` auto / double-fork, macOS double-fork)
- Tests: `tests/daemon.test.ts`, `tests/ipcProxy.test.ts` (real PTY persistence across client process death!)

### Task 3: VS Code Extension Host, Native Shell Integration, Sidebar & Explorer UX
- Implement `src/extension/daemonClient.ts` (lazy spawn, typed RPC, event dispatch, auto-reconnect)
- Implement `src/extension/shellIntegration.ts` (shell detection, VS Code `appRoot` script injection for pwsh/powershell/bash/zsh/fish, proxy env wiring)
- Implement `src/extension/terminalManager.ts` (`vscode.Pseudoterminal`, detach-on-close invariant, focus-or-reattach, auto-reattach on startup, terminal profile provider)
- Implement `src/extension/sidebarProvider.ts` (Current Workspace + Other Sessions tree, status icons, live CWD/process, Rename/Detach/Kill/New-Here/Copy-CWD)
- Implement `src/extension/extension.ts` (activation, workspace hash, `SecretStorage` clientId, `explorer/context` folder command, proxy updates, clean deactivate)
- Tests: `tests/shellIntegration.test.ts`, `tests/sidebarProvider.test.ts`, `tests/terminalManager.test.ts`

### Task 4: Cross-Platform Verification, Packaging & Two-Stage Review
- Compile bundle (`npm run build`), run full Vitest suite on native Windows AND real Linux PTY persistence suite in WSL Ubuntu-24.04
- Package `.vsix` with `vsce package` and verify manifest/contents
- Two-stage review (spec compliance + code quality) and address all issues
- Write `README.md` with clear install/usage guide
