# Testing Meridian SQL

| Command                             | What it covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Needs            |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------- |
| `npm test`                          | Unit tests: connection store (encryption, secret handling), tree model, Oracle connect strings, the full SQLite driver, statement splitting, bind detection, completion context, export formats, table designer (CREATE/ALTER per engine), data-edit DML                                                                                                                                                                                                                                                                                                                                                                                                                                               | nothing          |
| `npm run test:integration`          | The shared driver suite against real servers. PostgreSQL always runs (an embedded server is started automatically). MySQL, SQL Server and Oracle run when their variables are set.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | optional: Docker |
| `npm run build && npm run test:e2e` | Drives the real Electron app with Playwright: connections and the tree, plus the SQL editor (paging, sort, filter, copy, binds, script errors, completion, transactions, formatting, history, PostgreSQL notices, cancel, close guard), and object tabs (constraints, DDL, data editing with review and conflict detection, table designer, source compile with error markers), and execution plans and the server monitor (explain, analyze with rollback, live charts, a real lock conflict resolved with Kill), and the productivity tools (Excel and CSV export, CSV import into a new table, schema and data compare with their sync scripts run on a second database, ER diagram, query builder) | nothing          |
| `npm run smoke -- shot.png`         | Launches the built app, waits for the DB worker, saves a screenshot                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | nothing          |

## Running every engine locally

```bash
docker compose up -d        # PostgreSQL, MySQL, SQL Server, Oracle Free (Oracle takes ~1 min to start)
```

Then set the variables (PowerShell shown; use `export` on macOS):

```powershell
$env:MERIDIAN_IT_POSTGRES='{"host":"localhost","port":5432,"user":"postgres","password":"Meridian_dev_2026","database":"postgres"}'
$env:MERIDIAN_IT_MYSQL='{"host":"127.0.0.1","port":3306,"user":"root","password":"Meridian_dev_2026"}'
$env:MERIDIAN_IT_MSSQL='{"host":"localhost","port":1433,"user":"sa","password":"Meridian_dev_2026!","database":"master"}'
$env:MERIDIAN_IT_ORACLE='{"host":"localhost","port":1521,"user":"meridian","password":"Meridian_dev_2026","serviceName":"FREEPDB1"}'
npm run test:integration
```

CI runs the same suite against all four servers in the `integration` job (`.github/workflows/ci.yml`).

## Adding a driver check

Every engine runs the same suite (`packages/core/src/drivers/__tests__/driver-suite.ts`). Each engine supplies a
fixture that creates the same objects (table with a primary key, view, index, sequence, function, procedure,
trigger), plus an `exec` fixture with statements in its own dialect (a number series, a bind, a sleep to cancel,
a statement that prints a message). The execution checks cover paging, abandoning a half-read result, binds,
rows affected, commit and rollback, error positions, server messages, multiple result sets and cancel.
The catalog checks create a table with primary, foreign, unique and check constraints, read it back, produce DDL
for every object kind, and recompile each view, routine, package and trigger from the source Meridian shows.
The plan and monitoring checks explain a query, run EXPLAIN ANALYZE on an UPDATE and confirm it was rolled
back, end another session, and read locks, top statements and metrics. An Oracle account without V$ access
(as in CI) passes them by getting the clear "ask a DBA" message instead of data.
A new check added to the suite therefore runs against every engine.
