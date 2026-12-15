# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-14

First public release.

### Added

- Native `vscode.Pseudoterminal` sessions backed by a detached Node.js daemon that owns every
  real PTY, so terminals look and feel like VS Code's built-in terminal.
- Detach-only lifecycle: closing a tab, reloading the window, an SSH disconnect or a full
  VS Code quit detaches the view and leaves the shell running; only `exit` or an explicit
  Kill ends a session.
- Scrollback and shell state replay on reattach via `@xterm/headless` + `@xterm/addon-serialize`,
  including OSC 633 shell integration properties and OSC 7/0/2 (CWD, title) state.
- Verified shell integration for `pwsh`, `powershell`, `bash`, `zsh` and `fish` using the real
  scripts shipped with VS Code, with the per-session nonce preserved across reattach.
- Managed local IPC proxies for `code` (`VSCODE_IPC_HOOK_CLI`), git (`VSCODE_GIT_IPC_HANDLE`)
  and the SSH agent (`SSH_AUTH_SOCK`), hot-swapped from each window's terminal environment.
- **Sessions** Activity Bar view with workspace grouping, attachment/process/CWD status,
  inline **Reveal Workdir**, rename, detach and kill actions, plus title-bar actions for
  refresh, reattach-all, kill-all-detached, daemon log and stopping the daemon.
- Explorer folder context action **Open in Persistent Terminal** (create or pick behavior).
- Terminal `+` profile **Persistent Terminal**.
- Workspace-host operation over Remote-SSH, WSL and Dev Containers via
  `"extensionKind": ["workspace"]`.
- Linux daemon launch through `systemd-run --user` when available, falling back to a detached
  double-fork.
- Settings: `persistentTerminals.autoReattachOnStartup`, `scrollbackLines`, `shell`,
  `shellArgs`, `explorerFolderBehavior`, `confirmKillBusy`, `enableShellIntegration`,
  `linuxSpawnStrategy`, `instanceId`.

[0.1.0]: https://github.com/pwwang/vscode-persistent-terminal-sessions/releases/tag/v0.1.0
