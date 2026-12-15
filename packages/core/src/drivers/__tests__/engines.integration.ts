/**
 * Runs the shared driver suite against real servers.
 *
 * - PostgreSQL: uses MERIDIAN_IT_POSTGRES if set, otherwise starts an embedded server.
 * - MySQL, SQL Server, Oracle: run only when MERIDIAN_IT_MYSQL / _MSSQL / _ORACLE are set.
 *
 * Each variable is JSON: {"host":"localhost","port":5432,"user":"postgres","password":"…","database":"…"}
 * (Oracle also accepts "serviceName"). docker-compose.yml starts matching servers.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe } from 'vitest'
import type { ConnectionConfig, EngineId } from '../../index'
import { driverSuite, type DriverFixture } from './driver-suite'

interface ServerEnv {
  host: string
  port: number
  user: string
  password: string
  database?: string
  serviceName?: string
}

function env(name: string): ServerEnv | undefined {
  const raw = process.env[name]
  return raw ? (JSON.parse(raw) as ServerEnv) : undefined
}

function config(engine: EngineId, s: ServerEnv): ConnectionConfig {
  return {
    id: engine,
    name: engine,
    engine,
    environment: 'test',
    savePassword: false,
    host: s.host,
    port: s.port,
    user: s.user,
    database: s.database,
    ssl: { mode: 'disable' },
    oracle: engine === 'oracle' ? { connectionType: 'basic', serviceName: s.serviceName ?? 'FREEPDB1' } : undefined
  }
}

// ---------- PostgreSQL ----------
let stopEmbedded: (() => Promise<void>) | undefined
afterAll(async () => stopEmbedded?.())

async function postgresServer(): Promise<ServerEnv> {
  const fromEnv = env('MERIDIAN_IT_POSTGRES')
  if (fromEnv) return fromEnv
  const { default: EmbeddedPostgres } = await import('embedded-postgres')
  const dir = mkdtempSync(join(tmpdir(), 'meridian-pg-'))
  const port = 54329
  const server = new EmbeddedPostgres({
    databaseDir: join(dir, 'data'),
    user: 'postgres',
    password: 'meridian',
    port,
    persistent: false,
    onLog: () => undefined
  })
  await server.initialise()
  await server.start()
  stopEmbedded = async () => {
    await server.stop()
    rmSync(dir, { recursive: true, force: true })
  }
  return { host: 'localhost', port, user: 'postgres', password: 'meridian', database: 'postgres' }
}

driverSuite('PostgreSQL', async (): Promise<DriverFixture> => {
  const s = await postgresServer()
  const S = 'meridian_it'
  return {
    config: config('postgres', s),
    secrets: { password: s.password },
    schema: S,
    setup: [
      `DROP SCHEMA IF EXISTS ${S} CASCADE`,
      `CREATE SCHEMA ${S}`,
      `CREATE TABLE ${S}.customers (id integer PRIMARY KEY, name varchar(100) NOT NULL, email text DEFAULT 'none')`,
      `CREATE VIEW ${S}.v_customers AS SELECT id, name FROM ${S}.customers`,
      `CREATE MATERIALIZED VIEW ${S}.mv_customers AS SELECT id FROM ${S}.customers`,
      `CREATE INDEX ix_customers_name ON ${S}.customers (name)`,
      `CREATE SEQUENCE ${S}.seq_orders`,
      `CREATE FUNCTION ${S}.f_double(x integer) RETURNS integer LANGUAGE sql AS 'SELECT x * 2'`,
      `CREATE PROCEDURE ${S}.p_touch() LANGUAGE sql AS 'SELECT 1'`,
      `CREATE FUNCTION ${S}.trg_fn() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'`,
      `CREATE TRIGGER trg_customers BEFORE INSERT ON ${S}.customers FOR EACH ROW EXECUTE FUNCTION ${S}.trg_fn()`
    ],
    teardown: [`DROP SCHEMA IF EXISTS ${S} CASCADE`],
    table: 'customers',
    columns: { pk: 'id', notNull: 'name', withDefault: 'email', notNullType: /character varying\(100\)/ },
    objects: {
      table: 'customers',
      view: 'v_customers',
      materialized_view: 'mv_customers',
      index: 'ix_customers_name',
      sequence: 'seq_orders',
      function: 'f_double',
      procedure: 'p_touch',
      trigger: 'trg_customers'
    },
    indexName: 'ix_customers_name',
    selectOne: 'SELECT 1 AS one',
    exec: {
      series: (n) => `SELECT g AS n FROM generate_series(1, ${n}) g`,
      bind: { sql: 'SELECT $1::text AS v', name: '$1' },
      table: `${S}.customers`,
      sleep: 'SELECT pg_sleep(30)',
      message: `DO $$ BEGIN RAISE NOTICE 'hello'; END $$`,
      badSql: 'SELECT * FROM missing_table',
      errorOffset: 14
    }
  }
})

// ---------- MySQL / MariaDB ----------
const DIGITS =
  '(SELECT 0 d UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9)'
const mysqlEnv = env('MERIDIAN_IT_MYSQL')
if (mysqlEnv) {
  const S = 'meridian_it'
  driverSuite('MySQL', () => ({
    config: config('mysql', mysqlEnv),
    secrets: { password: mysqlEnv.password },
    schema: S,
    setup: [
      `DROP DATABASE IF EXISTS ${S}`,
      `CREATE DATABASE ${S}`,
      `CREATE TABLE ${S}.customers (id INT PRIMARY KEY, name VARCHAR(100) NOT NULL, email VARCHAR(200) DEFAULT 'none')`,
      `CREATE VIEW ${S}.v_customers AS SELECT id, name FROM ${S}.customers`,
      `CREATE INDEX ix_customers_name ON ${S}.customers (name)`,
      `CREATE FUNCTION ${S}.f_double(x INT) RETURNS INT DETERMINISTIC RETURN x * 2`,
      `CREATE PROCEDURE ${S}.p_touch() SELECT 1`,
      `CREATE TRIGGER ${S}.trg_customers BEFORE INSERT ON ${S}.customers FOR EACH ROW SET NEW.email = COALESCE(NEW.email, 'none')`
    ],
    teardown: [`DROP DATABASE IF EXISTS ${S}`],
    table: 'customers',
    columns: { pk: 'id', notNull: 'name', withDefault: 'email', notNullType: /varchar\(100\)/ },
    objects: {
      table: 'customers',
      view: 'v_customers',
      index: 'ix_customers_name',
      function: 'f_double',
      procedure: 'p_touch',
      trigger: 'trg_customers'
    },
    indexName: 'ix_customers_name',
    selectOne: 'SELECT 1 AS one',
    exec: {
      series: (n) =>
        `SELECT n FROM (SELECT a.d * 1000 + b.d * 100 + c.d * 10 + e.d + 1 AS n FROM ${DIGITS} a, ${DIGITS} b, ${DIGITS} c, ${DIGITS} e) s WHERE n <= ${n} ORDER BY n`,
      bind: { sql: 'SELECT CAST(? AS CHAR) AS v', name: '?1' },
      table: `${S}.customers`,
      sleep: 'SELECT SLEEP(30)',
      badSql: 'SELEC 1'
    }
  }))
} else describe.skip('MySQL driver (set MERIDIAN_IT_MYSQL)', () => undefined)

// ---------- SQL Server ----------
const mssqlEnv = env('MERIDIAN_IT_MSSQL')
if (mssqlEnv) {
  const S = 'meridian_it'
  const drops = [
    `DROP TRIGGER IF EXISTS ${S}.trg_customers`,
    `DROP VIEW IF EXISTS ${S}.v_customers`,
    `DROP FUNCTION IF EXISTS ${S}.f_double`,
    `DROP PROCEDURE IF EXISTS ${S}.p_touch`,
    `DROP SEQUENCE IF EXISTS ${S}.seq_orders`,
    `DROP TABLE IF EXISTS ${S}.customers`,
    `DROP SCHEMA IF EXISTS ${S}`
  ]
  driverSuite('SQL Server', () => ({
    config: config('mssql', mssqlEnv),
    secrets: { password: mssqlEnv.password },
    schema: S,
    setup: [
      ...drops,
      `CREATE SCHEMA ${S}`,
      `CREATE TABLE ${S}.customers (id int PRIMARY KEY, name nvarchar(100) NOT NULL, email nvarchar(200) DEFAULT 'none')`,
      `CREATE VIEW ${S}.v_customers AS SELECT id, name FROM ${S}.customers`,
      `CREATE INDEX ix_customers_name ON ${S}.customers (name)`,
      `CREATE SEQUENCE ${S}.seq_orders`,
      `CREATE FUNCTION ${S}.f_double(@x int) RETURNS int AS BEGIN RETURN @x * 2 END`,
      `CREATE PROCEDURE ${S}.p_touch AS SELECT 1`,
      `CREATE TRIGGER ${S}.trg_customers ON ${S}.customers AFTER INSERT AS SET NOCOUNT ON`
    ],
    teardown: drops,
    table: 'customers',
    columns: { pk: 'id', notNull: 'name', withDefault: 'email', notNullType: /nvarchar\(100\)/ },
    objects: {
      table: 'customers',
      view: 'v_customers',
      index: 'ix_customers_name',
      sequence: 'seq_orders',
      function: 'f_double',
      procedure: 'p_touch',
      trigger: 'trg_customers'
    },
    indexName: 'ix_customers_name',
    selectOne: 'SELECT 1 AS one',
    exec: {
      series: (n) =>
        `SELECT TOP (${n}) CAST(ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS int) AS n FROM sys.all_objects a CROSS JOIN sys.all_objects b`,
      bind: { sql: 'SELECT CAST(@v AS nvarchar(20)) AS v', name: '@v' },
      table: `${S}.customers`,
      sleep: "WAITFOR DELAY '00:00:30'",
      message: "PRINT 'hello'",
      twoResults: 'SELECT 1 AS a; SELECT 2 AS b',
      badSql: 'SELECT * FROM missing_table'
    }
  }))
} else describe.skip('SQL Server driver (set MERIDIAN_IT_MSSQL)', () => undefined)

// ---------- Oracle ----------
const oracleEnv = env('MERIDIAN_IT_ORACLE')
if (oracleEnv) {
  const dropAll = `
    BEGIN
      FOR o IN (SELECT object_name, object_type FROM user_objects
                WHERE object_type IN ('VIEW', 'SEQUENCE', 'PROCEDURE', 'FUNCTION', 'PACKAGE', 'TABLE')) LOOP
        BEGIN
          EXECUTE IMMEDIATE 'DROP ' || o.object_type || ' "' || o.object_name || '"' ||
            CASE WHEN o.object_type = 'TABLE' THEN ' CASCADE CONSTRAINTS PURGE' END;
        EXCEPTION WHEN OTHERS THEN NULL;
        END;
      END LOOP;
    END;`
  driverSuite('Oracle', () => ({
    config: config('oracle', oracleEnv),
    secrets: { password: oracleEnv.password },
    schema: oracleEnv.user.toUpperCase(),
    setup: [
      dropAll,
      `CREATE TABLE customers (id NUMBER(10) PRIMARY KEY, name VARCHAR2(100) NOT NULL, email VARCHAR2(200) DEFAULT 'none')`,
      `CREATE VIEW v_customers AS SELECT id, name FROM customers`,
      `CREATE INDEX ix_customers_name ON customers (name)`,
      `CREATE SEQUENCE seq_orders`,
      `CREATE FUNCTION f_double(x NUMBER) RETURN NUMBER IS BEGIN RETURN x * 2; END;`,
      `CREATE PROCEDURE p_touch IS BEGIN NULL; END;`,
      `CREATE PACKAGE pkg_util IS FUNCTION one RETURN NUMBER; END pkg_util;`,
      `CREATE PACKAGE BODY pkg_util IS FUNCTION one RETURN NUMBER IS BEGIN RETURN 1; END; END pkg_util;`,
      `CREATE TRIGGER trg_customers BEFORE INSERT ON customers FOR EACH ROW BEGIN NULL; END;`
    ],
    teardown: [dropAll],
    table: 'CUSTOMERS',
    columns: { pk: 'ID', notNull: 'NAME', withDefault: 'EMAIL', notNullType: /VARCHAR2\(100\)/ },
    objects: {
      table: 'CUSTOMERS',
      view: 'V_CUSTOMERS',
      index: 'IX_CUSTOMERS_NAME',
      sequence: 'SEQ_ORDERS',
      function: 'F_DOUBLE',
      procedure: 'P_TOUCH',
      package: 'PKG_UTIL',
      trigger: 'TRG_CUSTOMERS'
    },
    indexName: 'IX_CUSTOMERS_NAME',
    selectOne: 'SELECT 1 AS one FROM dual',
    exec: {
      series: (n) => `SELECT LEVEL AS n FROM dual CONNECT BY LEVEL <= ${n}`,
      bind: { sql: 'SELECT :v AS v FROM dual', name: ':v' },
      table: 'customers',
      sleep: 'BEGIN DBMS_SESSION.SLEEP(10); END;',
      cancelWaits: true,
      message: "BEGIN DBMS_OUTPUT.PUT_LINE('hello'); END;",
      twoResults: `DECLARE c1 SYS_REFCURSOR; c2 SYS_REFCURSOR;
BEGIN
  OPEN c1 FOR SELECT 1 AS a FROM dual; DBMS_SQL.RETURN_RESULT(c1);
  OPEN c2 FOR SELECT 2 AS b FROM dual; DBMS_SQL.RETURN_RESULT(c2);
END;`,
      badSql: 'SELECT * FROM missing_table',
      errorOffset: 14
    }
  }))
} else describe.skip('Oracle driver (set MERIDIAN_IT_ORACLE)', () => undefined)
