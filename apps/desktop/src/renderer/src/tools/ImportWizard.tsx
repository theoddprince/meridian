import { useEffect, useMemo, useState } from 'react'
import { FolderOpen, LoaderCircle } from 'lucide-react'
import { createTableSql, type ColumnDef, type ColumnInfo } from '@meridian/core'
import type { ImportFormat, ImportPreview } from '@meridian/ipc-contract'
import { columnNameFor, inferColumns } from '@meridian/sql-tools'
import { call, message } from '../api'
import { Field, Modal } from '../components/Modal'
import { openObjectAt } from '../objects/objects'
import { key, useStore } from '../store'
import { TaskProgressBar } from './ExportDialog'
import { clearTask, newTaskId } from './tasks'

type Step = 'file' | 'target' | 'run'

const formatOf = (path: string): ImportFormat =>
  /\.xlsx$/i.test(path) ? 'xlsx' : /\.json$/i.test(path) ? 'json' : 'csv'

/** Imports a CSV, Excel or JSON file into an existing table or a new one. */
export function ImportWizard({
  connectionId,
  schema,
  table: initialTable
}: {
  connectionId: string
  schema: string
  table?: string
}): React.JSX.Element {
  const st = useStore()
  const connection = st.connections.find((c) => c.id === connectionId)
  const engine = connection?.engine ?? 'sqlite'
  const [step, setStep] = useState<Step>('file')
  const [path, setPath] = useState('')
  const [loadedPath, setLoadedPath] = useState('')
  const [format, setFormat] = useState<ImportFormat>('csv')
  const [delimiter, setDelimiter] = useState('')
  const [header, setHeader] = useState(true)
  const [preview, setPreview] = useState<ImportPreview | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [mode, setMode] = useState<'existing' | 'new'>(initialTable ? 'existing' : 'new')
  const [table, setTable] = useState(initialTable ?? '')
  const [newName, setNewName] = useState('')
  const [tableColumns, setTableColumns] = useState<ColumnInfo[] | null>(null)
  const [mapping, setMapping] = useState<Record<string, number>>({})
  const [newColumns, setNewColumns] = useState<(ColumnDef & { source: number; include: boolean })[]>([])
  const [truncate, setTruncate] = useState(false)
  const [emptyAsNull, setEmptyAsNull] = useState(true)
  const [taskId, setTaskId] = useState<string | null>(null)
  const [done, setDone] = useState<{ rows: number; table: string } | null>(null)

  const tables = st.objects[key(connectionId, schema, 'table')]
  useEffect(() => {
    if (!tables) void st.loadObjects(connectionId, schema, 'table')
  }, [tables, connectionId, schema]) // eslint-disable-line react-hooks/exhaustive-deps

  const headers = useMemo(() => {
    const first = preview?.rows[0] ?? []
    return header ? first.map((h, i) => h || `column_${i + 1}`) : first.map((_, i) => `column_${i + 1}`)
  }, [preview, header])
  const dataRows = useMemo(() => (preview ? (header ? preview.rows.slice(1) : preview.rows) : []), [preview, header])

  const loadPreview = async (p: string, f: ImportFormat, d: string): Promise<void> => {
    if (!p) return
    setLoading(true)
    setError(null)
    try {
      setPreview(await call('tools:preview-import', p, f, d || undefined))
    } catch (e) {
      setPreview(null)
      setError(message(e))
    } finally {
      setLoading(false)
    }
  }

  /** Takes a path typed or chosen: the format from its extension, a table name from its file name, the preview. */
  const takePath = async (chosen: string): Promise<void> => {
    if (!chosen.trim() || (chosen === loadedPath && preview)) return
    const f = formatOf(chosen)
    setPath(chosen)
    setLoadedPath(chosen)
    setFormat(f)
    if (!newName) setNewName(columnNameFor(chosen.replace(/^.*[\\/]/, '').replace(/\.[^.]*$/, ''), 0))
    await loadPreview(chosen, f, delimiter)
  }

  const browse = async (): Promise<void> => {
    const chosen = await call('dialog:openFile', {
      title: 'Import from',
      filters: [
        { name: 'Data files', extensions: ['csv', 'txt', 'tsv', 'xlsx', 'json'] },
        { name: 'All files', extensions: ['*'] }
      ]
    })
    if (chosen) await takePath(chosen)
  }

  /** Prepares the target step: the table's columns matched to the file's by name, or inferred new columns. */
  const toTarget = async (): Promise<void> => {
    setNewColumns(inferColumns(engine, headers, dataRows).map((c, i) => ({ ...c, source: i, include: true })))
    setStep('target')
    if (mode === 'existing' && table) await loadTable(table)
  }

  const loadTable = async (name: string): Promise<void> => {
    setTable(name)
    setTableColumns(null)
    const session = st.sessions[connectionId]
    if (!session || !name) return
    try {
      const d = await call('meta:table', session.sessionId, schema, name)
      setTableColumns(d.columns)
      const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '')
      setMapping(Object.fromEntries(d.columns.map((c) => [c.name, headers.findIndex((h) => norm(h) === norm(c.name))])))
    } catch (e) {
      setError(message(e))
    }
  }

  const run = async (): Promise<void> => {
    if (!connection) return
    const target = mode === 'existing' ? table : newName.trim()
    const included = newColumns.filter((c) => c.include)
    const map =
      mode === 'existing'
        ? Object.entries(mapping)
            .filter(([, source]) => source >= 0)
            .map(([column, source]) => ({ source, column }))
        : included.map((c) => ({ source: c.source, column: c.name }))
    const create =
      mode === 'new'
        ? createTableSql(engine, {
            schema,
            name: target,
            columns: included.map((c) => ({
              name: c.name,
              dataType: c.dataType,
              nullable: c.nullable,
              primaryKey: c.primaryKey
            }))
          })
        : undefined
    const id = newTaskId()
    setStep('run')
    setTaskId(id)
    setError(null)
    let sessionId: string | null = null
    try {
      sessionId = (await call('session:open', connectionId)).sessionId
      const r = await call('tools:import', {
        sessionId,
        taskId: id,
        path,
        format,
        delimiter: delimiter || undefined,
        header,
        schema,
        table: target,
        create,
        truncate: mode === 'existing' && truncate,
        mapping: map,
        emptyAsNull
      })
      setDone({ rows: r.rows, table: target })
      void st.loadObjects(connectionId, schema, 'table')
    } catch (e) {
      const m = message(e)
      setError(/Cancelled/.test(m) ? 'Import cancelled; nothing was imported.' : m)
    } finally {
      if (sessionId) void call('session:close', sessionId).catch(() => undefined)
      setTaskId(null)
      clearTask(id)
    }
  }

  const mapped = Object.values(mapping).filter((v) => v >= 0).length
  const canRun =
    mode === 'existing'
      ? Boolean(table && tableColumns && mapped)
      : Boolean(
          newName.trim() &&
          newColumns.some((c) => c.include) &&
          newColumns.every((c) => !c.include || (c.name && c.dataType))
        )
  const running = taskId !== null

  const footer =
    step === 'file' ? (
      <>
        <span className="spacer" />
        <button type="button" onClick={st.closeDialog}>
          Cancel
        </button>
        <button type="button" className="primary" disabled={!preview || loading} onClick={() => void toTarget()}>
          Next
        </button>
      </>
    ) : step === 'target' ? (
      <>
        <button type="button" onClick={() => setStep('file')}>
          Back
        </button>
        <span className="spacer" />
        <button type="button" onClick={st.closeDialog}>
          Cancel
        </button>
        <button type="button" className="primary" disabled={!canRun} onClick={() => void run()}>
          Import {preview ? `${Math.max(0, preview.total - (header ? 1 : 0)).toLocaleString()} rows` : ''}
        </button>
      </>
    ) : (
      <>
        {!running && !done && (
          <button type="button" onClick={() => setStep('target')}>
            Back
          </button>
        )}
        <span className="spacer" />
        {running ? (
          <button type="button" onClick={() => taskId && void call('tools:cancel', taskId)}>
            Cancel import
          </button>
        ) : (
          <>
            {done && (
              <button
                type="button"
                onClick={() => {
                  st.closeDialog()
                  openObjectAt(connectionId, { schema, name: done.table, kind: 'table' }, 'data')
                }}
              >
                Open table
              </button>
            )}
            <button type="button" className="primary" onClick={st.closeDialog}>
              {done ? 'Done' : 'Close'}
            </button>
          </>
        )}
      </>
    )

  return (
    <Modal
      title={`Import data into ${schema}`}
      width={780}
      onClose={() => !running && st.closeDialog()}
      footer={footer}
    >
      <ol className="wizard-steps" aria-label="Steps">
        <li className={step === 'file' ? 'active' : ''}>1. File</li>
        <li className={step === 'target' ? 'active' : ''}>2. Table and columns</li>
        <li className={step === 'run' ? 'active' : ''}>3. Import</li>
      </ol>

      {step === 'file' && (
        <>
          <Field label="File" group>
            <div className="path-input">
              <input
                value={path}
                aria-label="File path"
                placeholder="Choose or paste a CSV, Excel or JSON file"
                spellCheck={false}
                onChange={(e) => setPath(e.target.value)}
                onBlur={() => void takePath(path)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void takePath(path)
                  }
                }}
              />
              <button type="button" onClick={() => void browse()}>
                <FolderOpen size={13} /> Browse…
              </button>
            </div>
          </Field>
          <div className="inline-fields">
            <Field label="Format">
              <select
                value={format}
                aria-label="Format"
                onChange={(e) => {
                  const f = e.target.value as ImportFormat
                  setFormat(f)
                  void loadPreview(path, f, delimiter)
                }}
              >
                <option value="csv">CSV / text</option>
                <option value="xlsx">Excel (first sheet)</option>
                <option value="json">JSON</option>
              </select>
            </Field>
            {format === 'csv' && (
              <Field label="Separator">
                <select
                  value={delimiter}
                  aria-label="Separator"
                  onChange={(e) => {
                    setDelimiter(e.target.value)
                    void loadPreview(path, format, e.target.value)
                  }}
                >
                  <option value="">Detect</option>
                  <option value=",">Comma</option>
                  <option value=";">Semicolon</option>
                  <option value={'\t'}>Tab</option>
                  <option value="|">Pipe</option>
                </select>
              </Field>
            )}
            {format !== 'json' && (
              <label className="toggle">
                <input type="checkbox" checked={header} onChange={(e) => setHeader(e.target.checked)} />
                First row holds column names
              </label>
            )}
          </div>
          {loading && (
            <p className="muted">
              <LoaderCircle size={13} className="spin" /> Reading the file…
            </p>
          )}
          {preview && (
            <PreviewTable headers={headers} rows={dataRows.slice(0, 8)} total={preview.total - (header ? 1 : 0)} />
          )}
        </>
      )}

      {step === 'target' && (
        <>
          <div className="inline-fields">
            <label className="toggle">
              <input type="radio" name="mode" checked={mode === 'new'} onChange={() => setMode('new')} /> New table
            </label>
            <label className="toggle">
              <input
                type="radio"
                name="mode"
                checked={mode === 'existing'}
                onChange={() => {
                  setMode('existing')
                  if (table) void loadTable(table)
                }}
              />{' '}
              Existing table
            </label>
          </div>
          {mode === 'new' ? (
            <>
              <Field label="Table name">
                <input
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  aria-label="Table name"
                  spellCheck={false}
                />
              </Field>
              <table className="grid mapping" aria-label="New columns">
                <thead>
                  <tr>
                    <th>Import</th>
                    <th>File column</th>
                    <th>Column</th>
                    <th>Type (inferred)</th>
                  </tr>
                </thead>
                <tbody>
                  {newColumns.map((c, i) => (
                    <tr key={i}>
                      <td className="center">
                        <input
                          type="checkbox"
                          checked={c.include}
                          aria-label={`Import ${headers[c.source]}`}
                          onChange={(e) =>
                            setNewColumns((cs) => cs.map((x, j) => (j === i ? { ...x, include: e.target.checked } : x)))
                          }
                        />
                      </td>
                      <td>{headers[c.source]}</td>
                      <td>
                        <input
                          value={c.name}
                          aria-label={`Name of column ${i + 1}`}
                          spellCheck={false}
                          onChange={(e) =>
                            setNewColumns((cs) => cs.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))
                          }
                        />
                      </td>
                      <td>
                        <input
                          className="mono"
                          value={c.dataType}
                          aria-label={`Type of column ${i + 1}`}
                          spellCheck={false}
                          onChange={(e) =>
                            setNewColumns((cs) => cs.map((x, j) => (j === i ? { ...x, dataType: e.target.value } : x)))
                          }
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          ) : (
            <>
              <Field label="Table">
                <select value={table} aria-label="Table" onChange={(e) => void loadTable(e.target.value)}>
                  <option value="">Choose a table…</option>
                  {(tables?.status === 'ready' ? tables.items : []).map((t) => (
                    <option key={t.name} value={t.name}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </Field>
              {tableColumns && (
                <table className="grid mapping" aria-label="Column mapping">
                  <thead>
                    <tr>
                      <th>Column</th>
                      <th>Type</th>
                      <th>From file column</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tableColumns.map((c) => (
                      <tr key={c.name}>
                        <td>{c.name}</td>
                        <td className="mono muted">{c.dataType}</td>
                        <td>
                          <select
                            value={mapping[c.name] ?? -1}
                            aria-label={`Source of ${c.name}`}
                            onChange={(e) => setMapping((m) => ({ ...m, [c.name]: Number(e.target.value) }))}
                          >
                            <option value={-1}>(leave to default)</option>
                            {headers.map((h, i) => (
                              <option key={i} value={i}>
                                {h}
                              </option>
                            ))}
                          </select>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <label className="toggle">
                <input type="checkbox" checked={truncate} onChange={(e) => setTruncate(e.target.checked)} />
                Delete the table’s rows first
              </label>
            </>
          )}
          <label className="toggle">
            <input type="checkbox" checked={emptyAsNull} onChange={(e) => setEmptyAsNull(e.target.checked)} />
            Import empty fields as NULL
          </label>
          <p className="muted small">The import runs in one transaction: if any row fails, nothing is imported.</p>
        </>
      )}

      {step === 'run' && (
        <>
          {taskId && <TaskProgressBar taskId={taskId} />}
          {done && (
            <p className="ok-text" role="status">
              Imported {done.rows.toLocaleString()} {done.rows === 1 ? 'row' : 'rows'} into {done.table}.
            </p>
          )}
        </>
      )}
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
    </Modal>
  )
}

function PreviewTable({
  headers,
  rows,
  total
}: {
  headers: string[]
  rows: string[][]
  total: number
}): React.JSX.Element {
  return (
    <div className="preview">
      <p className="muted small">
        {total.toLocaleString()} {total === 1 ? 'row' : 'rows'}; the first {Math.min(rows.length, total)} are shown.
      </p>
      <div className="preview-scroll">
        <table className="grid" aria-label="File preview">
          <thead>
            <tr>
              {headers.map((h, i) => (
                <th key={i}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>
                {headers.map((_, j) => (
                  <td key={j}>{r[j] ?? ''}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
