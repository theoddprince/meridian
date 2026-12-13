/**
 * Database driver abstraction. Every engine (Oracle, PostgreSQL, SQL Server,
 * MySQL/MariaDB, SQLite) implements DbDriver. Adapters arrive in milestone M1.
 */
export type EngineId = 'oracle' | 'postgres' | 'mssql' | 'mysql' | 'sqlite'

export const ENGINES: Record<EngineId, { label: string; defaultPort?: number }> = {
  oracle: { label: 'Oracle', defaultPort: 1521 },
  postgres: { label: 'PostgreSQL', defaultPort: 5432 },
  mssql: { label: 'SQL Server', defaultPort: 1433 },
  mysql: { label: 'MySQL / MariaDB', defaultPort: 3306 },
  sqlite: { label: 'SQLite' }
}

export interface ConnectionConfig {
  id: string
  name: string
  engine: EngineId
  host?: string
  port?: number
  database?: string
  user?: string
  /** Never persisted in plain text; resolved from the OS keychain at connect time. */
  password?: string
  filePath?: string
  environment?: 'dev' | 'test' | 'prod'
}

export interface ColumnMeta {
  name: string
  dataType: string
  nullable?: boolean
}

export interface QueryResult {
  columns: ColumnMeta[]
  rows: unknown[][]
  rowsAffected?: number
  hasMore: boolean
  elapsedMs: number
}

export interface SchemaObject {
  schema: string
  name: string
  kind: 'table' | 'view' | 'index' | 'sequence' | 'procedure' | 'function' | 'package' | 'trigger'
}

export interface DbSession {
  query(sql: string, binds?: unknown[], opts?: { pageSize?: number }): Promise<QueryResult>
  fetchMore(): Promise<QueryResult>
  cancel(): Promise<void>
  commit(): Promise<void>
  rollback(): Promise<void>
  listSchemas(): Promise<string[]>
  listObjects(schema: string, kind?: SchemaObject['kind']): Promise<SchemaObject[]>
  getDdl(obj: SchemaObject): Promise<string>
  explain(sql: string): Promise<unknown>
  close(): Promise<void>
}

export interface DbDriver {
  readonly engine: EngineId
  connect(config: ConnectionConfig): Promise<DbSession>
  testConnection(config: ConnectionConfig): Promise<{ ok: boolean; serverVersion?: string; error?: string }>
}

export function engineLabel(engine: EngineId): string {
  return ENGINES[engine].label
}
