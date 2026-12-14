# Meridian SQL

A professional, cross-platform database development and administration IDE for **Windows** and **macOS**.

**Supported engines:** Oracle · PostgreSQL · SQL Server · MySQL / MariaDB · SQLite

> Status: **M5 done (Productivity Power Features)**. Next: M6 (Commercial Readiness). See [docs/ROADMAP.md](docs/ROADMAP.md) for the full milestone plan.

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
| SQL tools        | `packages/sql-tools`                        | Pure TypeScript: engine-aware statement splitting (PL/SQL `/`, `GO`, `DELIMITER`, `$$`), bind-variable detection, completion context, CSV/JSON/INSERT export, ALTER/CREATE TABLE and DML generation    |
| App data         | `apps/desktop/src/main/app-store.ts`        | Query history and snippets in a local SQLite file (`meridian.db` in the user-data folder)                                                                                                              |
| SQL editor       | `apps/desktop/src/renderer/src/editor`      | Monaco editor, per-tab database session, streamed result grid, history and snippets panels                                                                                                             |
| Object tabs      | `apps/desktop/src/renderer/src/objects`     | Table details (columns, constraints, indexes, DDL), data editing, table designer and source editors; each tab opens its own session when it reads data or runs a change script                         |

## SQL editor shortcuts

| Action                                  | Windows / Linux          | macOS           |
| --------------------------------------- | ------------------------ | --------------- |
| Run statement at cursor (or selection)  | Ctrl+Enter               | ⌘Enter          |
| Run script                              | F5 or Ctrl+Shift+Enter   | F5 or ⌘⇧Enter   |
| Explain plan / Explain Analyze          | Ctrl+E / Ctrl+Shift+E    | ⌘E / ⌘⇧E        |
| Format SQL                              | Shift+Alt+F              | ⇧⌥F             |
| New editor / open / save / save as      | Ctrl+N / O / S / Shift+S | ⌘N / O / S / ⇧S |
| Copy cells / with headers (result grid) | Ctrl+C / Ctrl+Shift+C    | ⌘C / ⌘⇧C        |

Each editor tab has its own database session, so transactions, cancel and server output are per tab.
Statements are delimited by `;`, by `/` on its own line (Oracle PL/SQL), by `GO` (SQL Server) or by a
`DELIMITER` change (MySQL). Run Statement also treats a blank line as a boundary, as Toad does.

## Object tabs

Open an object from the tree (double-click, or right-click for **Edit Data**, **Design Table**, **Edit Source**
and **New Table…**).

- **Data**: double-click, F2 or start typing to edit a cell; Ctrl+Delete deletes the selected rows; right-click
  sets NULL. Changes stay pending until **Save** (Ctrl+S), which shows the generated SQL and runs it in one
  transaction. Each UPDATE and DELETE must touch exactly one row, so a row that someone else changed in the
  meantime makes the whole save roll back. Rows are identified by the primary key (or a unique key on NOT NULL
  columns); tables without one, and views, are read-only.
- **Design**: add, rename, retype and drop columns, change nullability, defaults and the primary key, or rename
  the table. The SQL preview updates as you type. SQLite can only add, rename and drop columns in place.
- **Source**: views, procedures, functions, packages (Oracle specification and body) and triggers. **Compile**
  (Ctrl+S or F9) replaces the object; errors are marked in the editor, including Oracle's stored compile errors.
- **DDL**: the definition as a script, ready to copy or open in a SQL editor.

Oracle sessions use ISO date formats (`YYYY-MM-DD HH24:MI:SS`), so dates read from the grid can be written back
exactly.

## Performance and DBA tools

- **Explain** (Ctrl+E) shows the estimated plan of the statement at the cursor as a tree: operation, object,
  conditions, cost, estimated rows, and each step's own share of the cost. **Analyze** (Ctrl+Shift+E; PostgreSQL,
  SQL Server, MySQL 8.0.18+) runs the statement to add actual rows, loops and time, flags estimates that are off
  by 10× or more, and rolls back anything the statement changed. **Raw** shows the engine's own output
  (JSON, tree text, showplan XML or DBMS_XPLAN).
- **Server Monitor** (toolbar, or right-click a connection) opens on its own session:
  - **Dashboard**: live statistics every 2 seconds over the last 3 minutes (sessions, commits, rows, reads, …);
    counters are shown as rates per second. A table view lists the same values.
  - **Sessions**: who is connected and what they run, which session blocks which, and Cancel / Kill
    (SQL Server can only end whole sessions).
  - **Locks**: locks held and awaited by other sessions.
  - **Top SQL**: statements by total time (PostgreSQL needs the `pg_stat_statements` extension; Oracle
    needs access to the V$ views).

## Productivity tools

Right-click a schema for **Query Builder**, **ER Diagram**, **Compare Schema…** and **Import Data…**; right-click a
table or view for **Export Data…**; query results have an **Export…** button; the File menu has Import Data and
Compare Schemas.

- **Export** writes CSV, Excel (.xlsx), JSON or SQL INSERT statements, streaming page by page with progress and
  Cancel. A result grid's export runs the statement again on its own session, so every row is written.
- **Import** reads CSV (separator detected), Excel (first sheet) or JSON into a new table (types inferred from
  the data, editable) or an existing one (columns matched by name, editable). It runs in one transaction: a
  failing row reports its line and nothing is imported.
- **Schema compare** shows what the target lacks, has extra or has differently (tables down to columns,
  constraints and indexes; views, routines, packages, triggers and sequences by definition), with a line diff.
  **Generate sync script** opens the script in a SQL editor on the target to review and run; dropping objects
  is opt-in. **Compare data** matches a table's rows on the primary key and generates INSERT / UPDATE / DELETE.
- **ER diagram** lays out a schema's tables with their foreign keys; drag, pan, zoom, and export SVG or PNG.
- **Query builder** joins tables through their foreign keys, with columns, aggregates, filters, sorting and a
  limit, and shows the SQL for the connection's dialect as you build.

## Licensing, updates and crash reports

- **Licensing** (Help → License): a 14-day trial, then a license key activated through Keygen. Activation
  registers an anonymous hash of the computer and checks out a signed certificate that keeps the app working
  offline for 14 days; it renews at each start. When the trial or license ends, only connecting to databases
  is paused. Builds made without a Keygen account have licensing off.
- **Updates** come from GitHub Releases: checked at start-up and every six hours (can be turned off in
  Settings), downloaded in the background, installed on quit or with **Restart to update**.
- **Crash reports** (Sentry) are off unless the user turns them on in Settings. Reports carry the error and
  versions only: no breadcrumbs, queries, data, connection details, file paths or user names.
- **Help → About** has the EULA, the privacy notice and the third-party notices (generated at build time).

User documentation: [docs/guide](docs/guide/README.md). Releasing and signing: [docs/RELEASING.md](docs/RELEASING.md).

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
npm run dist         # installer (NSIS on Windows, universal DMG + ZIP on macOS); signed when credentials are set
```

CI (`.github/workflows/ci.yml`) runs lint, typecheck, tests, build, the smoke test, end-to-end tests and unsigned
packaging on `windows-latest` and `macos-latest`. Pushing a `v*` tag runs `.github/workflows/release.yml`, which
builds, signs and uploads to a draft GitHub release (see [docs/RELEASING.md](docs/RELEASING.md)).

## License

Proprietary. © 2026 Meridian SQL. All rights reserved.
