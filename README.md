# CodeScope

Local-first read-only semantic code reviewer for C++, GLSL, TypeScript/JavaScript, and Python.

## Launch on Windows

Install Node.js 24 and run `pnpm install && pnpm build` from a fresh checkout. Double-click **`CodeScope.vbs`** to launch with the console hidden, or **`CodeScope.cmd`** to keep it visible. The launcher rebuilds if any package output is missing. Startup errors are logged to `%LOCALAPPDATA%\codescope\launch.log`.

CodeScope restores your last available workspace. On the welcome screen, browse for a folder, paste its path, or choose a recent workspace. Click the workspace name in the toolbar to switch at any time.

## Features

- **Read-only repository viewer.** CodeScope binds to `127.0.0.1` with a per-session bearer token, a Host check, and repository-scoped file access. Settings, review data, and caches live in local user data (`%LOCALAPPDATA%\codescope` on Windows).
- **Source and Git review.** Eight Shiki themes, AST outlines, Skeleton/Diff/Full folding, and raw-source copy across folded blocks. Review Working, Staged, HEAD, or Branch changes inline or side by side, with whitespace filtering and semantic diff badges.
- **Navigation and diagnostics.** Ctrl+Click opens inline definition Peek. Calls, Types, and Files ego graphs show changed and impacted nodes. Six built-in AST rules and explicitly approved external checkers surface diagnostics in the gutter and Inspector.
- **Explain and Sidecar.** Copy local AST context with cross-file callees without an API key. Fast and Deep explanations stream from an OpenAI-compatible provider with a cloud approval gate, a Local Only option, and a prompt cache. Deep review includes repository conventions such as `AGENTS.md`. Import a Sidecar JSON to populate the Guide with curated symbol intent, tradeoffs, and risks.
- **Review notes and tags.** Optional commit, file, and symbol tags, snippet-anchored notes with `open`/`verify`/`resolved` status, IDE links, and Markdown prompt export with a Since Export diff filter.

## Usage

```bash
pnpm install && pnpm build
pnpm start
pnpm start C:\path\to\repo
```

- `--cwd` opens the current directory explicitly.
- `--sidecar <filePath>` loads a Sidecar JSON into the first workspace opened in the session.
- `--port <n>` sets the loopback port. With the flag omitted, CodeScope tries `4317` and uses an available port if it is busy. Use `0` to choose an available port immediately.
- `--no-open` prints the session URL without opening a browser.

## Shortcuts

- `Ctrl+K`: Jump to file or symbol
- `Ctrl+F` / `Ctrl+G`: Find in file / Go to line
- `Alt+↑` / `Alt+↓`: Jump to the previous or next diff hunk
- `Ctrl+Click`: Peek at a definition
- `E`: Explain current selection
- `Z`: Toggle clean view
- `[` / `]`: Toggle navigation / inspector panes
- `Esc`: Dismiss the topmost modal, search, Peek, action bar, or selection

## Verification

The test suites in `packages/*/test/` are local and gitignored.

```bash
pnpm typecheck
pnpm build
pnpm test
```
