# Testing Meridian SQL

| Command                             | What it covers                                                                                                                                                                     | Needs            |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `npm test`                          | Unit tests: connection store (encryption, secret handling), tree model, Oracle connect strings, the full SQLite driver                                                             | nothing          |
| `npm run test:integration`          | The shared driver suite against real servers. PostgreSQL always runs (an embedded server is started automatically). MySQL, SQL Server and Oracle run when their variables are set. | optional: Docker |
| `npm run build && npm run test:e2e` | Drives the real Electron app with Playwright: create, test and save connections, browse the tree, filter, restart (saved password still works), wrong-password errors, delete      | nothing          |
| `npm run smoke -- shot.png`         | Launches the built app, waits for the DB worker, saves a screenshot                                                                                                                | nothing          |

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
trigger). A new check added to the suite therefore runs against every engine.
