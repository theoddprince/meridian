# Meridian SQL

A professional, cross-platform database development and administration IDE for **Windows** and **macOS**.

**Supported engines:** Oracle · PostgreSQL · SQL Server · MySQL / MariaDB · SQLite

> Status: **Milestone M0 (Foundation)**. See [docs/ROADMAP.md](docs/ROADMAP.md) for the full milestone plan.

## Architecture

| Layer        | Location                    | Notes                                                                                                          |
| ------------ | --------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Main process | `apps/desktop/src/main`     | Windows, menus, IPC, lifecycle (later: auto-update, licensing, keychain)                                       |
| DB worker    | `apps/desktop/src/worker`   | Electron `utilityProcess` that hosts all drivers, so the UI never blocks; restarts automatically after a crash |
| Preload      | `apps/desktop/src/preload`  | Exposes an allow-listed, typed `window.meridian` API (context isolation + sandbox)                             |
| Renderer     | `apps/desktop/src/renderer` | React 19 + TypeScript + Vite                                                                                   |
| IPC contract | `packages/ipc-contract`     | Each channel and its types are declared once and shared by every process                                       |
| Core         | `packages/core`             | `DbDriver` / `DbSession` abstraction, engine registry                                                          |

## Development

Requires Node 24+.

```bash
npm install          # also downloads the Electron binary
npm run dev          # launch with hot reload
npm run lint && npm run typecheck && npm test
npm run build        # production bundle into apps/desktop/out
npm run smoke -- shot.png   # launch built app, verify DB worker, save screenshot
npm run dist         # unsigned installer (NSIS on Windows, universal DMG on macOS)
```

CI (`.github/workflows/ci.yml`) runs lint, typecheck, tests, build, the smoke test and packaging on `windows-latest` and `macos-latest`.

## License

Proprietary. © 2026 Meridian SQL. All rights reserved.
