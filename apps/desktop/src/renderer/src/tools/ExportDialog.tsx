import { useState } from 'react'
import { FolderOpen } from 'lucide-react'
import { qualifiedName } from '@meridian/core'
import type { ExportFormat } from '@meridian/ipc-contract'
import { call, message } from '../api'
import { Field, Modal } from '../components/Modal'
import { useStore } from '../store'
import { clearTask, newTaskId, progressText, useTasks } from './tasks'

const FORMATS: { id: ExportFormat; label: string; ext: string; filter: string }[] = [
  { id: 'csv', label: 'CSV', ext: 'csv', filter: 'CSV files' },
  { id: 'xlsx', label: 'Excel', ext: 'xlsx', filter: 'Excel workbooks' },
  { id: 'json', label: 'JSON', ext: 'json', filter: 'JSON files' },
  { id: 'sql', label: 'SQL INSERT', ext: 'sql', filter: 'SQL files' }
]

/** A bar with the task's progress and a line of text. */
export function TaskProgressBar({ taskId, unit }: { taskId: string; unit?: string }): React.JSX.Element {
  const p = useTasks((s) => s.progress[taskId])
  const { text, fraction } = progressText(p, unit)
  return (
    <div className="task-progress" role="status">
      <div
        className={`bar ${fraction === undefined ? 'indeterminate' : ''}`}
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={fraction === undefined ? undefined : Math.round(fraction * 100)}
      >
        <span style={fraction === undefined ? undefined : { width: `${fraction * 100}%` }} />
      </div>
      <span className="muted small">{text}</span>
    </div>
  )
}

export function ExportDialog({
  connectionId,
  source
}: {
  connectionId: string
  source: { kind: 'table'; schema: string; name: string } | { kind: 'query'; sql: string; title: string }
}): React.JSX.Element {
  const closeDialog = useStore((s) => s.closeDialog)
  const notify = useStore((s) => s.notify)
  const connection = useStore((s) => s.connections.find((c) => c.id === connectionId))
  const [format, setFormat] = useState<ExportFormat>('csv')
  const [delimiter, setDelimiter] = useState(',')
  const [path, setPath] = useState('')
  const [taskId, setTaskId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const name = source.kind === 'table' ? source.name : source.title
  const fmt = FORMATS.find((f) => f.id === format) as (typeof FORMATS)[number]

  const browse = async (): Promise<void> => {
    const chosen = await call('dialog:saveFile', {
      title: 'Export to',
      defaultPath: `${name.replace(/[^\w.-]+/g, '_') || 'export'}.${fmt.ext}`,
      filters: [{ name: fmt.filter, extensions: [fmt.ext] }]
    })
    if (chosen) setPath(chosen)
  }

  const run = async (): Promise<void> => {
    if (!connection || !path) return
    const id = newTaskId()
    setTaskId(id)
    setError(null)
    let sessionId: string | null = null
    try {
      // A session of its own: the export may take a while and must not hold up the explorer or an editor.
      sessionId = (await call('session:open', connectionId)).sessionId
      const engine = connection.engine
      const sql =
        source.kind === 'table' ? `SELECT * FROM ${qualifiedName(engine, source.schema, source.name)}` : source.sql
      const countSql =
        source.kind === 'table'
          ? `SELECT COUNT(*) FROM ${qualifiedName(engine, source.schema, source.name)}`
          : undefined
      const r = await call('tools:export', {
        sessionId,
        taskId: id,
        sql,
        countSql,
        format,
        path,
        table: source.kind === 'table' ? { schema: source.schema, name: source.name } : undefined,
        delimiter: format === 'csv' ? delimiter : undefined
      })
      closeDialog()
      notify('info', `Exported ${r.rows.toLocaleString()} ${r.rows === 1 ? 'row' : 'rows'} to ${path}.`)
    } catch (e) {
      const m = message(e)
      setError(/Cancelled/.test(m) ? 'Export cancelled; no file was written.' : m)
    } finally {
      if (sessionId) void call('session:close', sessionId).catch(() => undefined)
      setTaskId(null)
      clearTask(id)
    }
  }

  const running = taskId !== null
  return (
    <Modal
      title={`Export ${name}`}
      width={520}
      onClose={() => !running && closeDialog()}
      onSubmit={() => void run()}
      footer={
        <>
          <span className="spacer" />
          {running ? (
            <button type="button" onClick={() => taskId && void call('tools:cancel', taskId)}>
              Cancel export
            </button>
          ) : (
            <>
              <button type="button" onClick={closeDialog}>
                Close
              </button>
              <button type="submit" className="primary" disabled={!path}>
                Export
              </button>
            </>
          )}
        </>
      }
    >
      <fieldset className="format-picker" disabled={running}>
        <legend>Format</legend>
        {FORMATS.map((f) => (
          <label key={f.id}>
            <input
              type="radio"
              name="format"
              checked={format === f.id}
              onChange={() => {
                setFormat(f.id)
                setPath((p) => (p ? p.replace(/\.[^.\\/]*$/, `.${f.ext}`) : p))
              }}
            />
            {f.label}
          </label>
        ))}
      </fieldset>
      {format === 'csv' && (
        <Field label="Separator">
          <select
            value={delimiter}
            onChange={(e) => setDelimiter(e.target.value)}
            disabled={running}
            aria-label="Separator"
          >
            <option value=",">Comma ( , )</option>
            <option value=";">Semicolon ( ; )</option>
            <option value={'\t'}>Tab</option>
            <option value="|">Pipe ( | )</option>
          </select>
        </Field>
      )}
      <Field label="File" group>
        <div className="path-input">
          <input
            value={path}
            onChange={(e) => setPath(e.target.value)}
            aria-label="File path"
            disabled={running}
            spellCheck={false}
          />
          <button type="button" onClick={() => void browse()} disabled={running}>
            <FolderOpen size={13} /> Browse…
          </button>
        </div>
      </Field>
      {source.kind === 'query' && (
        <p className="muted small">
          The statement runs again on a new session, so every row is exported, not only those fetched.
        </p>
      )}
      {taskId && <TaskProgressBar taskId={taskId} />}
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
    </Modal>
  )
}
