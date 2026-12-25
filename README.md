# CodeScope

English | [简体中文](README.zh-CN.md)

Local-first, read-only semantic code reviewer for C++, GLSL, TypeScript/JavaScript, and Python.

## Quick Start (Windows)

Install Node.js 24 and run `pnpm install && pnpm build` after cloning. Double-click **`CodeScope.vbs`** to launch with the console hidden, or **`CodeScope.cmd`** to keep it visible. Missing build outputs are rebuilt automatically, and startup failures are written to `%LOCALAPPDATA%\codescope\launch.log`.

CodeScope restores your last opened workspace or displays the workspace picker. Browse via the native folder dialog, explore directories in-browser, paste a path, or switch from Recent Workspaces at any time via the toolbar.

## Features

- **Read-only & zero repo pollution.** Binds strictly to `127.0.0.1` with a per-session bearer token, Host validation, and `realpath` repository sandboxing. Settings, caches, notes, and optional tags are stored under `%LOCALAPPDATA%\codescope` without touching target repositories.
- **Source & Git review.** Eight VS Code Shiki themes with contrast calibration, virtualized rendering, AST outlines, Skeleton/Diff/Full folding, clean raw-source copy across folded blocks, resizable panes, and bilingual UI (`中文` / `English`). Review Working Tree, Staged, HEAD, Branch, or any commit from the Git commit graph inline or side by side, with whitespace filtering and semantic risk badges.
- **Symbol relations, Peek & ego graphs.** `Ctrl+Click` opens inline definition Peek (`Exact` / `Candidate`). Clicking functions, structs, enums, fields, or parameters displays declared types, callers/users, and callees/dependencies alongside Calls, Types, and Files ego graphs with Diff blast-radius highlights.
- **Accuracy-first Explain & Sidecar.** Copy local AST context (with cross-file callees) without an API key. Stream Fast or Deep explanations from any OpenAI-compatible provider (with optional proxy URL, auto-detected system/env proxy, connection test, cloud approval gate, Local Only mode, and prompt-hash cache). Deep review incorporates repository conventions (`AGENTS.md`, `CLAUDE.md`, `.cursorrules`). Import Sidecar JSON for guided walkthroughs with zero-latency intent, tradeoffs, and risks.
- **Diagnostics, notes & tags.** Six built-in AST rules, explicitly allowlisted external checkers, optional commit/file/symbol tags (quiet by default), snippet-reanchored review notes (`open` / `verify` / `resolved`), IDE handoff (`vscode://` / `cursor://` / `windsurf://`), and Markdown prompt export with Since Export filtering.

## CLI Usage

```bash
pnpm install && pnpm build
pnpm start
pnpm start C:\path\to\repo
```

- `--cwd`: Open the current working directory explicitly.
- `--sidecar <filePath>`: Load a Sidecar JSON into the initial workspace.
- `--port <n>`: Set the loopback port (defaults to `4317`, automatically falls back to a free port if busy; `0` picks an ephemeral port immediately).
- `--no-open`: Print the session URL without opening a browser.

## Shortcuts

- `Ctrl+K`: Jump to file or symbol
- `Ctrl+F` / `Ctrl+G`: Find in file / Go to line
- `Alt+↑` / `Alt+↓`: Jump to previous or next diff hunk
- `Alt+←` / `Alt+→`: Navigate browser history
- `Ctrl+Click`: Peek definition inline
- `E`: Explain current selection
- `Z`: Toggle clean view
- `[` / `]`: Toggle navigation / inspector panes
- `Esc`: Dismiss topmost modal, find bar, Peek, action bar, or selection

## Build Check

```bash
pnpm typecheck
pnpm build
```
