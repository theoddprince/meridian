# Meridian SQL

A professional, cross-platform database development and administration IDE for **Windows** and **macOS**.

**Supported engines:** Oracle · PostgreSQL · SQL Server · MySQL / MariaDB · SQLite

> Status: **M2 done (SQL Editor & Results)**. Next: M3 (Object Editors & Data Editing). See [docs/ROADMAP.md](docs/ROADMAP.md) for the full milestone plan.

## Architecture

| Layer            | Location                                    | Notes                                                                                                                                                                                                  |
| ---------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Main process     | `apps/desktop/src/main`                     | Windows, menus, IPC, lifecycle (later: auto-update, licensing, keychain)                                                                                                                               |
| DB worker        | `apps/desktop/src/worker`                   | Electron `utilityProcess` that hosts all drivers, so the UI never blocks; restarts automatically after a crash                                                                                         |
| Preload          | `apps/desktop/src/preload`                  | Exposes an allow-listed, typed `window.meridian` API (context isolation + sandbox)                                                                                                                     |
| Renderer         | `apps/desktop/src/renderer`                 | React 19 + TypeScript + Vite                                                                                                                                                                           |
| IPC contract     | `packages/ipc-contract`                     | Each channel and its types are declared once and shared by every process                                                                                                                               |
| Core             | `packages/core`                             | Engine-neutral types (renderer-safe); `@meridian/core/drivers` holds the Node-only adapters for Oracle (thin mode), PostgreSQL, SQL Server, MySQL/MariaDB and SQLite (`node:sqlite`), plus SSH tunnels |
| Connection store | `apps/desktop/src/main/connection-store.ts` | Saved connections; secrets are encrypted with `safeStorage` and never sent to the renderer                                                                                                             |
| SQL tools        | `packages/sql-tools`                        | Pure TypeScript: engine-aware statement splitting (PL/SQL `/`, `GO`, `DELIMITER`, `$$`), bind-variable detection, completion context, CSV/JSON/INSERT export                                           |
| App data         | `apps/desktop/src/main/app-store.ts`        | Query history and snippets in a local SQLite file (`meridian.db` in the user-data folder)                                                                                                              |
| SQL editor       | `apps/desktop/src/renderer/src/editor`      | Monaco editor, per-tab database session, streamed result grid, history and snippets panels                                                                                                             |

## SQL editor shortcuts

| Action                                  | Windows / Linux          | macOS           |
| --------------------------------------- | ------------------------ | --------------- |
| Run statement at cursor (or selection)  | Ctrl+Enter               | ⌘Enter          |
| Run script                              | F5 or Ctrl+Shift+Enter   | F5 or ⌘⇧Enter   |
| Format SQL                              | Shift+Alt+F              | ⇧⌥F             |
| New editor / open / save / save as      | Ctrl+N / O / S / Shift+S | ⌘N / O / S / ⇧S |
| Copy cells / with headers (result grid) | Ctrl+C / Ctrl+Shift+C    | ⌘C / ⌘⇧C        |

Each editor tab has its own database session, so transactions, cancel and server output are per tab.
Statements are delimited by `;`, by `/` on its own line (Oracle PL/SQL), by `GO` (SQL Server) or by a
`DELIMITER` change (MySQL). Run Statement also treats a blank line as a boundary, as Toad does.

## Development

Requires Node 24+.

```bash
npm install          # also downloads the Electron binary
npm run dev          # launch with hot reload
npm run lint && npm run typecheck && npm test
npm run build        # production bundle into apps/desktop/out
npm run smoke -- shot.png   # launch built app, verify DB worker, save screenshot
npm run test:integration   # drivers against real servers (see docs/TESTING.md)
npm run test:e2e     # drive the built app with Playwright
npm run dist         # unsigned installer (NSIS on Windows, universal DMG on macOS)
```

CI (`.github/workflows/ci.yml`) runs lint, typecheck, tests, build, the smoke test and packaging on `windows-latest` and `macos-latest`.

## License

Proprietary. © 2026 Meridian SQL. All rights reserved.
