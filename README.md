# Persistent Terminal Sessions

Native-feel persistent terminals for VS Code that survive closing the tab, reloading the
window, an SSH disconnect, and quitting VS Code entirely — **without tmux, without a webview
terminal, and without any AI-agent machinery**.

Everything you see is VS Code's own terminal UI (`vscode.Pseudoterminal`), but the shell
itself lives in a small detached Node.js daemon on the workspace host.

## Key guarantees

- **Detach-only close.** Closing a terminal tab, reloading, or quitting VS Code *detaches*
  the window — it never kills the shell. Only `exit` inside the shell or an explicit **Kill**
  command ends a session.
- **Survives full quit / reload / SSH disconnect.** Real PTYs are owned by a per-user
  background daemon, not by the extension host.
- **Native terminal feel.** Real VS Code terminal tabs, split view, keybindings, shell
  integration (command decorations, CWD tracking), terminal `+` profile and Explorer
  integration. No tmux prefix keys, no status bars, no web terminal.
- **Scrollback & shell state restored on reattach.** The daemon mirrors output into
  `@xterm/headless` + `@xterm/addon-serialize`, caches OSC 633/7/0/2 properties and replays
  the screen snapshot (plus the OSC 633 state prefix) when a window reattaches.
- **Works where you work.** Local Windows/macOS/Linux, WSL, Remote-SSH and Dev Containers:
  `"extensionKind": ["workspace"]` means the extension, daemon and shells all run on the
  workspace host (the remote machine / distro / container).
- **`code`, git and the SSH agent keep working.** The daemon exposes per-workspace local IPC
  byte-forwarding proxies for `VSCODE_IPC_HOOK_CLI`, `VSCODE_GIT_IPC_HANDLE` and
  `SSH_AUTH_SOCK`, so `code`, `git push` and `ssh` inside a persistent session still talk to
  VS Code. Fresh handles from each window's terminal environment are hot-swapped into the
  daemon.

## Installation

### From the `.vsix` (local)

```bash
code --install-extension persistent-terminal-sessions-0.1.0.vsix
```

Or in VS Code: **Extensions** view → `...` menu → **Install from VSIX...** →
`persistent-terminal-sessions-0.1.0.vsix`.

### Over Remote-SSH / WSL / Dev Containers

Because the extension is a *workspace* extension, install it **on the remote side**:

- **Remote-SSH:** in the Extensions view (connected to the host), click **Install in SSH:
  `<host>`** after opening the `.vsix` (or run `code --remote ssh-remote+<host>
  --install-extension persistent-terminal-sessions-0.1.0.vsix` from a terminal that has `code`).
- **WSL:** open the distro window (e.g. *WSL: Ubuntu-24.04*) and install from VSIX there.
- **Dev Containers:** install into the container (Extensions view → **Install in Dev
  Container**).

The daemon and every shell then run on the remote host / WSL distro / container, so sessions
survive closing the window, laptop sleep, VPN drops and full VS Code quits.

> **Linux native module note.** The `.vsix` ships N-API `node-pty` prebuilds for Windows
> (x64/arm64) and macOS (x64/arm64). On Linux the daemon loads `node-pty` from VS Code's own
> bundled copy under `vscode.env.appRoot` (`node_modules/node-pty` or
> `node_modules.asar.unpacked/node-pty`), so no compiler or `node-gyp` is required on the
> remote host.

## Features & commands

### Activity Bar → Persistent Terminal Sessions (Sessions view)

A movable Activity Bar view lists every daemon session, grouped into **Current Workspace**
and **Other Sessions**:

- **Attached** (this window hosts the terminal tab) vs **attached (other window)** vs
  **detached**, shown with distinct icons and descriptions (live CWD basename + current
  foreground process).
- Inline and context actions: **Attach / Focus**, **Detach (Keep Running)**, **Reveal Workdir**
  (inline folder button), **Rename**, **Kill**, **New Persistent Terminal Here**,
  **Copy Working Directory**.
- Title bar actions: **New Persistent Terminal**, **Refresh**, **Reattach Workspace
  Sessions**, **Kill All Detached Sessions**, **Show Daemon Log**, **Stop Background Daemon**.
- The view refreshes live from daemon push events (session created/updated/removed,
  process/CWD changes from background polling).

### Explorer folder → *Open in Persistent Terminal*

Right-click any folder in the Explorer → **Open in Persistent Terminal**. The new session
uses the folder's basename (`<folder>`, or `<folder>-2`, `<folder>-3`, ... when that name is
already taken by a live session in the workspace). Controlled by
`persistentTerminals.explorerFolderBehavior`:

- `create` (default): create a new session immediately.
- `pick`: quick pick listing live sessions already running in that folder (with local /
  other-window attachment state) plus *New persistent terminal*.

### Terminal `+` profile → *Persistent Terminal*

Pick **Persistent Terminal** from the terminal panel's `+` dropdown (or the terminal profile
picker) to start a new persistent session in the workspace root, owned by the daemon like any
other.

### All commands

| Command | ID | Where it appears |
| --- | --- | --- |
| New Persistent Terminal | `persistentTerminals.newSession` | Command Palette, Sessions view title, welcome view |
| Open in Persistent Terminal | `persistentTerminals.openInFolder` | Explorer folder context menu |
| Attach / Focus Session | `persistentTerminals.attachSession` | Sessions item context / inline / click |
| Detach Terminal (Keep Running) | `persistentTerminals.detachSession` | Sessions item context / inline |
| New Persistent Terminal Here | `persistentTerminals.newSessionHere` | Sessions item context |
| Rename Session | `persistentTerminals.renameSession` | Sessions item context / inline |
| Kill Session | `persistentTerminals.killSession` | Sessions item context / inline |
| Kill All Detached Sessions | `persistentTerminals.killAllDetached` | Command Palette, Sessions view title |
| Copy Working Directory | `persistentTerminals.copyCwd` | Sessions item context |
| Reveal Workdir in Explorer View | `persistentTerminals.revealCwd` | Sessions item context / inline |
| Refresh Sessions | `persistentTerminals.refresh` | Command Palette, Sessions view title |
| Reattach Workspace Sessions | `persistentTerminals.reattachAll` | Command Palette, Sessions view title |
| Show Daemon Log | `persistentTerminals.showDaemonLog` | Command Palette, Sessions view title |
| Stop Background Daemon (Kills All Sessions) | `persistentTerminals.stopDaemon` | Command Palette, Sessions view title |

## Settings

All settings live under `persistentTerminals.*`:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `persistentTerminals.autoReattachOnStartup` | boolean | `true` | Automatically reattach previously open workspace terminal sessions when VS Code starts (restores tab order and the active session tab without stealing editor focus). |
| `persistentTerminals.scrollbackLines` | number (100–100000) | `10000` | Number of scrollback lines retained by the background daemon for each persistent terminal session. |
| `persistentTerminals.shell` | string (machine) | `""` | Override the shell executable path for new persistent terminals. Leave empty to use VS Code's default shell (`vscode.env.shell`), then the platform fallback chain. |
| `persistentTerminals.shellArgs` | string[] (machine) | `[]` | Additional arguments passed to the shell when launching new persistent terminals. |
| `persistentTerminals.explorerFolderBehavior` | `"create"` \| `"pick"` | `"create"` | Controls behavior when invoking **Open in Persistent Terminal** on an Explorer folder: create immediately, or pick between existing sessions in that folder / a new one. |
| `persistentTerminals.confirmKillBusy` | boolean | `true` | Prompt for confirmation before killing a persistent terminal session that appears to be running a foreground command. |
| `persistentTerminals.enableShellIntegration` | boolean | `true` | Automatically inject VS Code shell integration scripts so CWD tracking and command decorations work across reloads. |
| `persistentTerminals.linuxSpawnStrategy` | `"auto"` \| `"systemd-run"` \| `"double-fork"` (machine) | `"auto"` | Strategy used on Linux to keep the background daemon alive after SSH logout or VS Code quit. |
| `persistentTerminals.instanceId` | string (machine) | `""` | Optional daemon instance identifier to isolate multiple independent daemon instances for the same user. |

## How it works

```
VS Code window (extension host)                    Workspace host (same machine / remote)
┌───────────────────────────────┐                 ┌─────────────────────────────────────┐
│ extension.js                  │  NDJSON RPC     │ daemon.js (detached Node process)   │
│  • PersistentTerminal (pty) ◄─┼─────────────────┼─► per-session node-pty (real PTY)   │
│  • TerminalManager            │  Named Pipe /   │   + @xterm/headless screen mirror   │
│  • Sessions view / commands   │  Unix socket    │   + OSC 633/7/0/2 state + replay    │
└───────────────────────────────┘                 │   + IpcProxyManager (cli/git/ssh)   │
                                                  └─────────────────────────────────────┘
```

- **Detached Node daemon.** One daemon per user (optionally per `instanceId`), spawned
  lazily on first use. Bundled as `dist/daemon.js`, it loads the native `node-pty` addon and
  owns every PTY, independent of any VS Code window.
  - **Windows:** spawned detached (`detached: true`, `windowsHide: true`) using system
    `node.exe` when available, else VS Code's Electron binary with `ELECTRON_RUN_AS_NODE=1`.
  - **Linux:** `systemd-run --user` with user lingering when logind kills user processes
    (`KillUserProcesses=yes`), otherwise a detached double-fork (also the macOS path).
- **IPC transport.** NDJSON-framed RPC over a Windows Named Pipe
  (`\\.\pipe\pterm-<user>-<instance>`) or a Unix domain socket
  (`$XDG_RUNTIME_DIR/persistent-terminals/<instance>/daemon.sock`, mode `0600`). The client
  lazily launches the daemon, correlates requests with timeouts, and auto-reconnects with
  backoff; after a reconnect, every open terminal re-attaches with `replay: false` so live
  I/O resumes without duplicating scrollback.
- **Scrollback + OSC 633 replay.** Each session feeds PTY output into `@xterm/headless` and
  tracks OSC 633 (shell integration: A/B/C/D/E/P, CWD, command line, in-command state),
  OSC 7 (CWD), OSC 0/2 (title). Attaching returns a serialized screen snapshot preceded by an
  OSC 633 property replay prefix, so VS Code's terminal shows the previous screen and shell
  integration state immediately.
- **Verified VS Code shell integration.** New sessions are launched with the injection plan
  for `pwsh`/`powershell`, `bash`, `zsh` and `fish` using the real scripts shipped in
  `vscode.env.appRoot/out/vs/workbench/contrib/terminal/common/scripts`. The per-session
  nonce is remembered in the daemon's in-memory session metadata, so reattached terminals
  after reload/quit/second window receive the exact matching `shellIntegrationNonce`.
- **Managed IPC proxies.** Per workspace, `IpcProxyManager` listens on stable local
  endpoints and byte-forwards to VS Code's current CLI socket, git IPC pipe/handle and SSH
  agent socket. `buildProxyEnv()` points a session's `VSCODE_IPC_HOOK_CLI`,
  `VSCODE_GIT_IPC_HANDLE` and `SSH_AUTH_SOCK` at those proxies; the extension pushes fresh
  targets from the terminal environment (via a hidden bootstrap terminal) so stale handles
  are replaced rather than left behind.
- **Detach-only lifecycle.** `PersistentTerminal.close()` (tab closed / window reload /
  extension deactivate) sends `detach` only. Client layout state (`attachedSessionIds`,
  `activeSessionId`) is persisted in the daemon's metadata store so the next activation
  reattaches the same tabs and active session.
- **Foreground command tracking.** On Linux, `/proc/<pid>/stat` (`tpgid`) identifies the
  foreground process. On Windows, `node-pty`'s static process name is combined with the
  OSC 633 command line (`633;E` + `633;C`, reverted on `633;D`) so busy-kill confirmation
  and the sidebar show the actual running command (e.g. `python`).

## Building, testing and packaging

```bash
npm install
npm run build        # dev bundles + sourcemaps into dist/
npm run build:prod   # minified production bundles into dist/
npm run typecheck    # tsc --noEmit (strict, no implicit any)
npm test             # vitest run: unit tests + real-PTY daemon E2E + live shell integration
npm run package      # build:prod && vsce package -> persistent-terminal-sessions-0.1.0.vsix
```

The test suite includes:

- pure unit tests (`protocol`, `paths`, `ipc`, `osc633`, `shellLaunch`, `sessionTreeModel`,
  `processInfo`, `proxyTargets`, `ipcProxy`),
- in-process `ManagedSession` tests with a fake PTY (`tests/session.test.ts`),
- `TerminalManager` tests against an in-memory `vscode` mock (`tests/terminalManager.test.ts`),
- real daemon E2E over a live socket with a real PTY (`tests/daemon.test.ts`,
  `tests/daemonClient.test.ts`),
- live shell-integration probes using the real VS Code scripts (`tests/shellIntegrationLive.test.ts`).

On Linux/WSL, point the tests at a Linux-built/copied `node-pty` outside the repo instead of
building into the repo's `node_modules/node-pty/build/`:

```bash
# /tmp/pterm-wsl-approot/node_modules/node-pty contains a Linux node-pty build
PERSISTENT_TERMINALS_VSCODE_APP_ROOT=/tmp/pterm-wsl-approot npx vitest run
```

The packaged `.vsix` is intentionally slim: bundled extension/daemon/stub JS, the icon,
README/LICENSE, and only `node-pty`'s runtime `lib/` + N-API `prebuilds/` (no `.pdb`, `.map`,
source, or build artifacts).

## Releasing

```bash
# 1. Update CHANGELOG.md and bump "version" in package.json
# 2. Commit the release prep
git commit -am "chore(release): v0.1.1"
# 3. Tag and push; the tag triggers .github/workflows/publish.yml
git tag v0.1.1
git push origin main --tags
```

Pushing a `v*` tag runs `.github/workflows/publish.yml` (typecheck → test → build:prod →
`npx vsce publish --oidc`), which publishes through **Marketplace Trusted Publishing**: no PAT
is stored anywhere. The publisher `pwwang` needs a Trusted Publishing policy with repository
owner `pwwang`, repository `vscode-persistent-terminal-sessions`, workflow `publish.yml`, and an empty
environment. To publish by hand instead, run `vsce package` on Linux/WSL, then upload the
`.vsix` at <https://marketplace.visualstudio.com/manage>.

> **Build on Linux/WSL, not Windows.** Packaging on Windows drops the POSIX `+x` bit on
> `node_modules/node-pty/prebuilds/darwin-*/spawn-helper`, so the macOS prebuilds in the
> `.vsix` would not be executable on macOS. That is why the publish workflow runs on
> `ubuntu-latest`.

## Troubleshooting

- **Show Daemon Log** (`persistentTerminals.showDaemonLog`) opens the daemon log (`daemon.log`
  in the runtime directory). The extension's own activation/command messages go to the
  **Persistent Terminal Sessions** output channel.
- **Stop Background Daemon** (`persistentTerminals.stopDaemon`) shuts the daemon down and
  kills **all** persistent sessions (including ones opened from other windows). The next
  explicit command starts a fresh daemon.
- After an intentional **Stop Background Daemon**, affected terminal tabs show
  `[persistent-terminals] daemon stopped`; use **Reattach Workspace Sessions** or create a new
  session after the next daemon starts.
- Runtime directory: `%LOCALAPPDATA%\persistent-terminals\<instance>\` on Windows;
  `$XDG_RUNTIME_DIR/persistent-terminals/<instance>/` on Linux (falling back to
  `/tmp/persistent-terminals-<uid>/<instance>/` when `XDG_RUNTIME_DIR` is unset).
- **Kill busy confirmation**: if killing a session prompts that it appears to be running a
  command, that is `confirmKillBusy` guarding a live foreground process; disable the setting
  to skip the prompt.
- Two independent daemons for the same user (e.g. separate environments) can be isolated by
  setting a different `persistentTerminals.instanceId`.
- On Windows, make sure `node.exe` is on `PATH` for the cleanest daemon launch; otherwise the
  extension falls back to VS Code's Electron binary with `ELECTRON_RUN_AS_NODE=1`.
