import { useMemo } from 'react'
import { ArrowDown, ArrowUp, LoaderCircle, Play, Plus, Trash2, TriangleAlert, Undo2 } from 'lucide-react'
import type { EngineId } from '@meridian/core'
import { alterScript, createScript, type DesignColumn, type TableDraft } from '@meridian/sql-tools'
import { designDirty, useObjects } from './objects'

/** Common types offered in the type box; any other type can be typed in. */
const TYPES: Record<EngineId, string[]> = {
  oracle: [
    'NUMBER',
    'NUMBER(10)',
    'NUMBER(19,4)',
    'VARCHAR2(100 CHAR)',
    'NVARCHAR2(100)',
    'CHAR(1)',
    'DATE',
    'TIMESTAMP',
    'TIMESTAMP WITH TIME ZONE',
    'CLOB',
    'BLOB',
    'RAW(16)',
    'BINARY_DOUBLE'
  ],
  postgres: [
    'integer',
    'bigint',
    'smallint',
    'numeric(12,2)',
    'double precision',
    'boolean',
    'text',
    'varchar(100)',
    'char(1)',
    'date',
    'timestamp',
    'timestamptz',
    'interval',
    'uuid',
    'jsonb',
    'bytea'
  ],
  mssql: [
    'int',
    'bigint',
    'smallint',
    'tinyint',
    'bit',
    'decimal(12,2)',
    'float',
    'nvarchar(100)',
    'nvarchar(max)',
    'varchar(100)',
    'char(1)',
    'date',
    'datetime2',
    'datetimeoffset',
    'uniqueidentifier',
    'varbinary(max)'
  ],
  mysql: [
    'int',
    'bigint',
    'smallint',
    'tinyint(1)',
    'decimal(12,2)',
    'double',
    'varchar(100)',
    'char(1)',
    'text',
    'longtext',
    'date',
    'datetime',
    'timestamp',
    'json',
    'blob'
  ],
  sqlite: ['INTEGER', 'REAL', 'TEXT', 'BLOB', 'NUMERIC']
}

/** The type a new column starts with. */
const TEXT_TYPE: Record<EngineId, string> = {
  oracle: 'VARCHAR2(100 CHAR)',
  postgres: 'text',
  mssql: 'nvarchar(100)',
  mysql: 'varchar(100)',
  sqlite: 'TEXT'
}

let seq = 0

export function TableDesigner({ tabId, engine }: { tabId: string; engine: EngineId }): React.JSX.Element {
  const d = useObjects((s) => s.tabs[tabId]?.design)
  const actions = useObjects.getState()

  const script = useMemo(() => {
    if (!d) return null
    return d.before ? alterScript(engine, d.before, d.draft) : createScript(engine, d.draft)
  }, [d, engine])

  if (!d || !script) {
    return (
      <p className="muted pad">
        <LoaderCircle size={13} className="spin" /> Loading the table…
      </p>
    )
  }

  const update = (fn: (draft: TableDraft) => TableDraft): void => actions.updateDraft(tabId, fn)
  const setColumn = (id: string, p: Partial<DesignColumn>): void =>
    update((draft) => ({
      ...draft,
      columns: draft.columns.map((c) => {
        if (c.id !== id) return c
        const next = { ...c, ...p }
        // Primary-key columns cannot hold NULL.
        if (next.primaryKey) next.nullable = false
        return next
      })
    }))
  const move = (index: number, by: number): void =>
    update((draft) => {
      const columns = [...draft.columns]
      const [c] = columns.splice(index, 1)
      if (c) columns.splice(Math.max(0, Math.min(columns.length, index + by)), 0, c)
      return { ...draft, columns }
    })
  const dirty = designDirty(d)
  // Existing columns keep their position: only new columns can be reordered.
  const isNew = !d.before
  const listId = `types-${tabId}`
  const sql = script.statements.map((s) => `${s};`).join('\n\n')

  return (
    <div className="designer">
      <div className="designer-form">
        <label className="designer-name">
          <span>Table name</span>
          <input
            value={d.draft.name}
            placeholder="new_table"
            aria-label="Table name"
            spellCheck={false}
            autoFocus={isNew}
            onChange={(e) => update((draft) => ({ ...draft, name: e.target.value }))}
          />
        </label>
        <table className="grid designer-grid" aria-label="Columns">
          <thead>
            <tr>
              <th />
              <th>Column</th>
              <th>Data type</th>
              <th title="Allows NULL">Null</th>
              <th>Default</th>
              <th title="Primary key">PK</th>
              <th title="Filled in by the database (identity / auto-increment)">Identity</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {d.draft.columns.map((c, i) => {
              const computed = Boolean(c.generated)
              return (
                <tr key={c.id} className={c.original ? '' : 'new-column'}>
                  <td className="move">
                    {(isNew || !c.original) && (
                      <>
                        <button
                          className="icon-button"
                          aria-label="Move up"
                          disabled={i === 0}
                          onClick={() => move(i, -1)}
                        >
                          <ArrowUp size={12} />
                        </button>
                        <button
                          className="icon-button"
                          aria-label="Move down"
                          disabled={i === d.draft.columns.length - 1}
                          onClick={() => move(i, 1)}
                        >
                          <ArrowDown size={12} />
                        </button>
                      </>
                    )}
                  </td>
                  <td>
                    <input
                      value={c.name}
                      aria-label={`Column ${i + 1} name`}
                      spellCheck={false}
                      onChange={(e) => setColumn(c.id, { name: e.target.value })}
                    />
                    {computed && <span className="tag">computed</span>}
                  </td>
                  <td>
                    <input
                      className="mono"
                      list={listId}
                      value={c.dataType}
                      aria-label={`Column ${i + 1} type`}
                      spellCheck={false}
                      disabled={computed}
                      onChange={(e) => setColumn(c.id, { dataType: e.target.value })}
                    />
                  </td>
                  <td className="center">
                    <input
                      type="checkbox"
                      checked={c.nullable}
                      aria-label={`Column ${i + 1} allows NULL`}
                      disabled={c.primaryKey || computed}
                      onChange={(e) => setColumn(c.id, { nullable: e.target.checked })}
                    />
                  </td>
                  <td>
                    <input
                      className="mono"
                      value={c.defaultValue ?? ''}
                      placeholder={c.identity ? '(identity)' : ''}
                      aria-label={`Column ${i + 1} default`}
                      spellCheck={false}
                      disabled={computed || Boolean(c.identity)}
                      title="An SQL expression, e.g. 0, 'text' or CURRENT_TIMESTAMP"
                      onChange={(e) => setColumn(c.id, { defaultValue: e.target.value || null })}
                    />
                  </td>
                  <td className="center">
                    <input
                      type="checkbox"
                      checked={c.primaryKey}
                      aria-label={`Column ${i + 1} primary key`}
                      disabled={computed}
                      onChange={(e) => setColumn(c.id, { primaryKey: e.target.checked })}
                    />
                  </td>
                  <td className="center">
                    <input
                      type="checkbox"
                      checked={Boolean(c.identity)}
                      aria-label={`Column ${i + 1} identity`}
                      disabled={computed || (Boolean(c.original) && engine !== 'mysql')}
                      onChange={(e) => setColumn(c.id, { identity: e.target.checked })}
                    />
                  </td>
                  <td>
                    <button
                      className="icon-button"
                      aria-label={`Remove column ${c.name || i + 1}`}
                      title={c.original ? 'Drop this column' : 'Remove this column'}
                      onClick={() =>
                        update((draft) => ({ ...draft, columns: draft.columns.filter((x) => x.id !== c.id) }))
                      }
                    >
                      <Trash2 size={13} />
                    </button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
        <datalist id={listId}>
          {TYPES[engine].map((t) => (
            <option key={t} value={t} />
          ))}
        </datalist>
        <div className="designer-actions">
          <button
            onClick={() =>
              update((draft) => ({
                ...draft,
                columns: [
                  ...draft.columns,
                  {
                    id: `new${++seq}`,
                    name: '',
                    dataType: TEXT_TYPE[engine],
                    nullable: true,
                    primaryKey: false
                  }
                ]
              }))
            }
          >
            <Plus size={13} /> Add column
          </button>
          <span className="spacer" />
          <button onClick={() => actions.resetDesign(tabId)} disabled={!dirty || d.applying}>
            <Undo2 size={13} /> Revert
          </button>
          <button
            className="primary"
            onClick={() => void actions.applyDesign(tabId)}
            disabled={d.applying || script.problems.length > 0 || !script.statements.length}
            title="Review the generated SQL and run it"
          >
            {d.applying ? <LoaderCircle size={13} className="spin" /> : <Play size={13} />}{' '}
            {isNew ? 'Create table' : 'Apply changes'}
          </button>
        </div>
        {d.error && (
          <p className="error-text" role="alert">
            <TriangleAlert size={13} /> {d.error}
          </p>
        )}
      </div>
      <section className="designer-preview" aria-label="SQL preview">
        <h2>SQL preview</h2>
        {script.problems.length > 0 ? (
          <ul className="problems">
            {script.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        ) : sql ? (
          <pre className="ddl" data-testid="design-sql">
            {sql}
          </pre>
        ) : (
          <p className="muted">No changes yet.</p>
        )}
      </section>
    </div>
  )
}
