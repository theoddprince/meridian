import { DatabaseSync } from 'node:sqlite'
import type { HistoryEntry, HistoryQuery, Snippet } from '@meridian/ipc-contract'

/** History rows kept; the oldest are pruned beyond this. */
const MAX_HISTORY = 20_000

/**
 * Local application data (query history, snippets) in a SQLite file in the user-data folder.
 * Lives in the main process: writes are small and must not depend on the DB worker.
 */
export class AppStore {
  private readonly db: DatabaseSync

  constructor(file: string) {
    this.db = new DatabaseSync(file)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS history (
        id INTEGER PRIMARY KEY,
        connection_id TEXT NOT NULL,
        connection_name TEXT NOT NULL,
        sql TEXT NOT NULL,
        executed_at INTEGER NOT NULL,
        elapsed_ms REAL NOT NULL,
        row_count INTEGER,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS ix_history_time ON history (executed_at DESC);
      CREATE TABLE IF NOT EXISTS snippets (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        body TEXT NOT NULL,
        description TEXT
      );
    `)
  }

  addHistory(e: Omit<HistoryEntry, 'id'>): void {
    this.db
      .prepare(
        `INSERT INTO history (connection_id, connection_name, sql, executed_at, elapsed_ms, row_count, error)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(e.connectionId, e.connectionName, e.sql, e.executedAt, e.elapsedMs, e.rowCount, e.error)
    this.db.prepare(`DELETE FROM history WHERE id <= (SELECT MAX(id) FROM history) - ?`).run(MAX_HISTORY)
  }

  listHistory(q: HistoryQuery): HistoryEntry[] {
    const where: string[] = []
    const params: (string | number)[] = []
    if (q.search?.trim()) {
      where.push(`sql LIKE ? ESCAPE '\\'`)
      params.push(`%${q.search.trim().replace(/[\\%_]/g, (c) => '\\' + c)}%`)
    }
    if (q.connectionId) {
      where.push('connection_id = ?')
      params.push(q.connectionId)
    }
    params.push(Math.min(Math.max(q.limit ?? 500, 1), 5000))
    const rows = this.db
      .prepare(
        `SELECT id, connection_id, connection_name, sql, executed_at, elapsed_ms, row_count, error FROM history
         ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY executed_at DESC, id DESC LIMIT ?`
      )
      .all(...params) as Record<string, unknown>[]
    return rows.map((r) => ({
      id: Number(r['id']),
      connectionId: String(r['connection_id']),
      connectionName: String(r['connection_name']),
      sql: String(r['sql']),
      executedAt: Number(r['executed_at']),
      elapsedMs: Number(r['elapsed_ms']),
      rowCount: r['row_count'] === null ? null : Number(r['row_count']),
      error: r['error'] === null ? null : String(r['error'])
    }))
  }

  deleteHistory(id: number): void {
    this.db.prepare('DELETE FROM history WHERE id = ?').run(id)
  }

  clearHistory(): void {
    this.db.exec('DELETE FROM history')
  }

  listSnippets(): Snippet[] {
    const rows = this.db
      .prepare('SELECT id, name, body, description FROM snippets ORDER BY name COLLATE NOCASE')
      .all() as Record<string, unknown>[]
    return rows.map((r) => ({
      id: Number(r['id']),
      name: String(r['name']),
      body: String(r['body']),
      description: r['description'] === null ? undefined : String(r['description'])
    }))
  }

  saveSnippet(s: Omit<Snippet, 'id'> & { id?: number }): Snippet {
    const name = s.name.trim()
    if (!name) throw new Error('A snippet needs a name')
    if (!s.body.trim()) throw new Error('A snippet needs some text')
    if (s.id) {
      this.db
        .prepare('UPDATE snippets SET name = ?, body = ?, description = ? WHERE id = ?')
        .run(name, s.body, s.description ?? null, s.id)
      return { id: s.id, name, body: s.body, description: s.description }
    }
    const r = this.db
      .prepare('INSERT INTO snippets (name, body, description) VALUES (?, ?, ?)')
      .run(name, s.body, s.description ?? null)
    return { id: Number(r.lastInsertRowid), name, body: s.body, description: s.description }
  }

  deleteSnippet(id: number): void {
    this.db.prepare('DELETE FROM snippets WHERE id = ?').run(id)
  }

  close(): void {
    this.db.close()
  }
}
