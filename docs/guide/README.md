# Meridian SQL user guide

Meridian SQL is one desktop app for Oracle, PostgreSQL, SQL Server, MySQL/MariaDB and SQLite. It runs
on Windows and macOS.

- [Getting started](#getting-started)
- [Connections](#connections)
- [SQL editor](#sql-editor)
- [Tables and other objects](#tables-and-other-objects)
- [Performance and monitoring](#performance-and-monitoring)
- [Import, export, compare, diagrams and the query builder](#productivity-tools)
- [License, updates and privacy](#license-updates-and-privacy)
- [Keyboard and accessibility](#keyboard-and-accessibility)
- [Troubleshooting](#troubleshooting)

## Getting started

1. Install Meridian SQL with the installer for your system (Windows: `.exe`, macOS: `.dmg`).
2. Click **New Connection** and pick the database type.
3. Fill in the server details, then **Test Connection** and **Save & Connect**.
4. Open a **SQL Editor** from the toolbar (Ctrl+N, or ⌘N on macOS) and run a statement with
   Ctrl+Enter.

New installations start a 14-day trial with every feature available.

## Connections

The connection dialog takes host, port, database or service, user and password. It also offers:

- SSL options;
- an SSH tunnel;
- for Oracle, a TNS alias or a full connect string.

Passwords are encrypted by your operating system's keychain. If you would rather not save one,
leave **Save password** off and you are asked each time you connect.

Each connection has an **environment**: Development, Test, Staging or Production. A Production
connection gets a red line under the title bar. Generated scripts ask for confirmation before they run against it.

Right-click a connection to connect, disconnect, edit, duplicate or delete it, or to open the server
monitor.

## SQL editor

| Action                          | Shortcut               |
| ------------------------------- | ---------------------- |
| Run the statement at the cursor | Ctrl+Enter             |
| Run the whole script            | F5 or Ctrl+Shift+Enter |
| Explain plan / analyze          | Ctrl+E / Ctrl+Shift+E  |
| Format the SQL                  | Shift+Alt+F            |
| Filter the object tree          | Ctrl+Shift+F           |

On macOS, use ⌘ instead of Ctrl.

**Results**

- Rows stream into a grid that pages on as you scroll. **Cancel** stops a running statement.
- You can sort, filter and copy as CSV, JSON or INSERT statements.
- **Export…** writes every row to a file.

**Binds**

- Bind variables (`:name`, `?`, `$1`, `@name`) open a dialog for their values.

**Transactions**

- **Auto-commit** is on by default. Turn it off to work in a transaction, then **Commit** or **Roll back**.
- Closing an editor with an open transaction asks first.

**History and snippets**

- Every statement you run is kept in **History**.
- Save reusable SQL as **Snippets**.

## Tables and other objects

Double-click a table in the tree to open it. The sub-tabs are:

- **Columns**, **Constraints**, **Indexes** and **DDL**.
- **Data**: edit cells, add rows and delete rows. **Save** shows the generated statements for review
  before they run in one transaction. Tables need a primary key or a unique key to be editable.
- **Design**: change columns, keys and indexes. Meridian SQL generates the ALTER script for you to
  review.

Views, procedures, functions, packages and triggers open in a source editor.

- **Compile** saves the object.
- Compile errors appear as markers in the code.

To create a table, right-click a schema and choose **New Table**.

## Performance and monitoring

- **Explain** shows the execution plan as a tree with costs and row estimates.
- **Analyze** runs the statement and shows the actual figures. Data-changing statements are rolled
  back afterwards.
- **Server Monitor** (right-click a connection) has four views:
  - **Dashboard**: live charts.
  - **Sessions**: with Cancel query and Kill session.
  - **Locks**: who blocks whom.
  - **Top SQL**: the statements using the most time.

## Productivity tools

- **Export** (right-click a table or view, or **Export…** on a result) writes CSV, Excel, JSON or SQL
  INSERT statements.
- **Import** (right-click a schema or table, or **File → Import Data…**):
  - Reads CSV, Excel or JSON into a new or existing table.
  - Everything is imported in one transaction: if one row fails, nothing is imported, and the error
    names the line.
- **Compare Schema**:
  - Lists what is missing, extra or different between two schemas, which can be on different
    servers.
  - **Generate sync script** opens the script for review.
  - **Compare data** generates the INSERT, UPDATE and DELETE statements that make a table match.
- **ER Diagram**: tables and their relationships. Drag tables, zoom, and export as SVG or PNG.
- **Query Builder**: pick tables, and they are joined through their foreign keys. Choose columns,
  totals, filters and sorting, then **Run**.

## License, updates and privacy

**Help → License** shows the trial or license state.

- To activate, enter your key and click **Activate**. This needs the internet once.
- Meridian SQL then works offline for up to 14 days between checks.
- To move a license to another computer, click **Deactivate on this computer** first.
- When the trial ends, your connections, scripts and history are kept. Only connecting is paused
  until you activate a license.

**Settings** (File → Settings, or Meridian SQL → Settings on macOS; Ctrl+, / ⌘,):

- **Updates** are checked automatically and downloaded in the background. They install when you quit,
  or when you click **Restart to update**. You can turn automatic checks off and use **Check now**.
- **Crash reports** are off unless you turn them on. Reports contain the error and the app and system
  versions. They never contain your queries, data, connection details, file names or user name.

**Help → About** shows the version, the License Agreement, the Privacy notice and the open-source
notices.

## Keyboard and accessibility

- Every control can be reached with the keyboard:
  - Tab moves between controls; Shift+Tab goes back.
  - In the object tree, the arrow keys move, Enter opens, and the Menu key or Shift+F10 shows the context
    menu, whose items you move through with ↑/↓.
  - In the tab strip, ←/→ switch tabs and Delete closes the current one.
  - Dialogs keep focus inside until they close. Esc closes them.
- Meridian SQL follows the system light/dark theme. It meets WCAG 2.1 AA contrast in both, and it
  supports Windows high-contrast themes.
- With "reduce motion" turned on in the system, animations are turned off.

## Troubleshooting

- **"The database worker stopped"**: the process that talks to databases restarted. Reconnect. If
  you turned crash reports on, a report was sent.
- **Cannot connect**:
  - Use **Test Connection** to see the server's own error message.
  - For Oracle, check the service name or TNS alias.
  - For SQL Server, check that TCP is enabled on the server.
- **"Could not reach the licensing server"**: activation needs the internet. An activated license keeps
  working offline for 14 days.
- **Where is my data?** The app data folder:
  - Windows: `%APPDATA%\Meridian SQL`
  - macOS: `~/Library/Application Support/Meridian SQL`

  It contains connections (passwords encrypted), history, snippets and settings.
