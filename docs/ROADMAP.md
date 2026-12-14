# Meridian SQL — Professional Cross-Platform Database IDE

## Context
The goal is a commercial, Toad-class database development and administration tool that runs on Windows and macOS. It will live in a new project folder, `E:\My Projects\meridian-sql` (a new git repo, separate from burncraft).

The user has decided:
- **Stack:** Electron + React + TypeScript
- **Databases:** Oracle, PostgreSQL, SQL Server, MySQL/MariaDB, SQLite
- **Name:** **Meridian SQL**
- **Model:** commercial product

The local toolchain is already present: Node 24, npm 11 and git.

## Architecture
- **Electron, three processes:**
  - **Main process:** windows, menus, auto-update, licensing and the OS keychain.
  - **DB worker:** a Node `utilityProcess` that owns every driver and connection, so a long query never freezes the UI.
  - **Renderer:** React 19 + TypeScript + Vite.
- **IPC:** a typed, contract-first IPC layer (`packages/ipc-contract`). The preload bridge uses `contextIsolation`, with no Node access in the renderer.
- **Driver abstraction (`packages/core`):** one `DbDriver` interface for connect, query (streamed and cursor-paged), cancel, metadata/introspection, explain, transactions and DDL generation. There is one adapter per engine:
  - `oracledb` in thin mode, so no Instant Client is needed
  - `pg` with `pg-cursor`
  - `mssql` (tedious)
  - `mysql2`
  - `better-sqlite3`
- **UI building blocks:**
  - Monaco editor with SQL/PL-SQL syntax, schema-aware autocomplete and formatting (`sql-formatter`)
  - A virtualized result grid for millions of rows (AG Grid Community or TanStack Table + virtual)
  - Dockable panels (`dockview`)
  - State in Zustand; styling with CSS custom properties (design tokens) and a light/dark theme
- **Storage:**
  - Saved connections in `connections.json` in the user-data folder, written atomically
  - Passwords encrypted with Electron `safeStorage` (Windows DPAPI / macOS Keychain); they never reach the renderer
  - History, snippets and settings (M2) in a local SQLite database via the built-in `node:sqlite`
- **Repo layout (npm workspaces monorepo):**
  - `apps/desktop`: the Electron app
  - `packages/core`: the drivers
  - `packages/ipc-contract`
  - `packages/ui`: shared components
  - `packages/sql-tools`: parser, formatter and completion
- **Tooling:**
  - Build with electron-vite and electron-builder
  - Quality checks: ESLint, Prettier, Vitest and Playwright (Electron e2e)
  - Integration tests run against Docker databases (Oracle Free, Postgres, MSSQL, MySQL)

## Milestones

**M0: Foundation (week 1–2)** ✅ Done
- Create the folder and repo, set up the monorepo, the Electron + React shell, the typed IPC and CI (GitHub Actions matrix: windows-latest and macos-latest).
- Set up lint, test, the app icon and branding, and an unsigned dev build on both OSs.
- Exit criterion: the empty, themed app window launches on Windows and macOS from CI artifacts.

**M1: Connections & Object Explorer (week 3–5)** ✅ Done. MySQL, SQL Server and Oracle are checked by the CI `integration` job; SQLite and PostgreSQL also run locally.
- Connection manager: groups, colors per environment (prod = red), SSH tunnel, SSL/TLS, Oracle TNS/Easy Connect, test connection, secure password storage.
- Driver adapters for all five engines.
- Schema tree: lazy-loaded schemas, tables, views, indexes, sequences, procedures/functions/packages and triggers, with filtering and search.

**M2: SQL Editor & Results (week 6–9)** ✅ Done. Execution checks run against every engine in the CI `integration` job; SQLite and PostgreSQL also run locally, and the editor has its own end-to-end suite.
- Multi-tab Monaco editor:
  - run statement at the cursor, run script, cancel
  - bind variables
  - autocomplete for keywords and live schema objects
  - formatter, snippets, history
- Streamed, virtualized result grid with sorting/filtering, multiple result sets, execution messages/DBMS_OUTPUT, and copy-as (CSV/JSON/INSERT).
- Transaction control: auto-commit toggle, commit/rollback, and a warning when transactions are left uncommitted.

**M3: Object Editors & Data Editing (week 10–13)** ✅ Done. SQLite and PostgreSQL are verified locally (driver suite and end-to-end); the same catalog and source round-trip checks cover MySQL, SQL Server and Oracle in the CI `integration` job.
- Table viewer/editor: columns, constraints, indexes, DDL tab, and inline data editing with pending-changes review → generated DML.
- Visual "create/alter table" designers that generate previewable DDL.
- Source editors for views, procedures and packages (Oracle spec/body), with compile and error markers.

**M4: Performance & DBA Tools (week 14–17)** ✅ Done. Plan parsing is unit-tested for every engine's format; PostgreSQL and SQLite are verified locally end to end; the driver suite covers explain, sessions, kill, locks, top SQL and metrics on MySQL, SQL Server and Oracle in the CI `integration` job.
- Explain plan rendered as a tree/graph for each engine (Oracle `EXPLAIN PLAN`/`DBMS_XPLAN`, PG `EXPLAIN ANALYZE`, MSSQL showplan, MySQL `EXPLAIN FORMAT=JSON`).
- Session browser with a kill-session action, locks, and a top-SQL view.
- Server dashboard (a live charts panel).

**M5: Productivity Power Features (week 18–21)** ✅ Done, except the PL/SQL debugger (a stretch goal; it needs Oracle's DBMS_DEBUG_JDWP and a debugger client, and stays open). Compare, sync scripts, query building and the file formats are unit-tested; export, import, schema and data compare with sync, the diagram and the builder are tested end to end on SQLite.
- Schema compare and data compare, with sync script generation.
- Import/export: CSV, Excel, JSON and SQL inserts, with a wizard and progress.
- ER diagram from existing schema.
- Query builder (visual).
- PL/SQL debugger: stretch goal, Oracle only.

**M6: Commercial Readiness (week 22–25)** ✅ Built; the accounts it plugs into are still to be set up (Azure Trusted Signing, an Apple Developer ID, Keygen, Sentry; see docs/RELEASING.md). Everything switches on when their settings are present. Licensing, updates and crash reports are unit-tested and tested end to end against local fakes of Keygen and Sentry; accessibility is checked with axe-core (WCAG 2.1 AA) in both themes plus keyboard tests; the unsigned Windows installer was built and launched with its security fuses. Not done: MSI (electron-updater only updates NSIS installs, see RELEASING.md), a hosted docs site (the guide is in docs/guide), and legal review of the EULA and privacy notice. The trademark check found conflicting "Meridian" marks (docs/TRADEMARK.md): an attorney's clearance is needed.
- Code signing:
  - Windows: an EV/OV certificate via Azure Trusted Signing
  - macOS: a Developer ID certificate plus notarization
- Installers: NSIS/MSI for Windows, DMG (universal arm64/x64) for macOS.
- Auto-update via `electron-updater`.
- Licensing: trial plus license-key activation (Keygen.sh or LemonSqueezy), with an offline grace period.
- Opt-in crash reporting (Sentry), accessibility pass, docs site and EULA.
- Trademark check on the name "Meridian SQL".

**M7: Beta → 1.0 (week 26+)**
- Private beta, performance hardening (1M-row grids, 50+ tabs) and a security review.
- Then the 1.0 release, with a pricing page.

## First implementation step (after approval)
1. Create `E:\My Projects\meridian-sql`, run `git init`, set up the workspace skeleton, and add `README.md` and `docs/ROADMAP.md` (this milestone plan).
2. Scaffold electron-vite + React + TS in `apps/desktop`, plus the typed IPC contract and the DB worker process.
3. Implement M0 and stop for review before starting M1.

## Verification
- `npm run dev` launches the app on Windows. The CI matrix produces runnable Windows and macOS builds. The user tests on macOS, as no Mac is available locally.
- `npm test` runs the Vitest unit tests.
- `npm run test:integration` runs the drivers against `docker compose up` databases.
- Playwright e2e covers: connect → run a query → see the rows in the grid → cancel a long query.
