import { useEffect, useState } from 'react'
import { Copy, FileCode2, KeyRound, Link2, LoaderCircle, RefreshCw, TriangleAlert } from 'lucide-react'
import {
  ENGINES,
  ENVIRONMENTS,
  type ConstraintInfo,
  type EngineId,
  type SchemaObject,
  type TableDetails
} from '@meridian/core'
import { EngineBadge, KIND_ICONS } from '../components/icons'
import { useEditors } from '../editor/editors'
import { LANGUAGE, monaco } from '../editor/monaco'
import { useStore, type Load } from '../store'
import { DataEditor } from './DataEditor'
import { hasColumns, hasSource, isTable, pendingCount, useObjects, type SubView } from './objects'
import { SourceEditor } from './SourceEditor'
import { TableDesigner } from './TableDesigner'

const KIND_SINGULAR: Record<SchemaObject['kind'], string> = {
  table: 'Table',
  view: 'View',
  materialized_view: 'Materialized view',
  index: 'Index',
  sequence: 'Sequence',
  procedure: 'Procedure',
  function: 'Function',
  package: 'Package',
  trigger: 'Trigger'
}

const VIEW_LABELS: Record<SubView, string> = {
  columns: 'Columns',
  constraints: 'Constraints',
  indexes: 'Indexes',
  data: 'Data',
  design: 'Design',
  source: 'Source',
  ddl: 'DDL'
}

/** The sub-views an object offers, in tab order. */
export function viewsOf(o: SchemaObject): SubView[] {
  if (isTable(o)) return ['columns', 'constraints', 'indexes', 'data', 'design', 'ddl']
  const out: SubView[] = []
  if (hasColumns(o)) out.push('columns', 'data')
  if (hasSource(o)) out.push('source')
  out.push('ddl')
  return out
}

/** An object tab: a table, view, routine, package, trigger, index or sequence; or the designer for a new table. */
export function ObjectTab({ tabId }: { tabId: string }): React.JSX.Element {
  const t = useObjects((s) => s.tabs[tabId])
  const connection = useStore((s) => s.connections.find((c) => c.id === t?.connectionId))
  const isNew = useStore((s) => s.tabs.find((x) => x.id === tabId)?.kind === 'design')

  useEffect(() => useObjects.getState().init(tabId), [tabId])

  if (!t || !connection) {
    return (
      <div className="object-view">
        <p className="muted">
          <LoaderCircle size={13} className="spin" /> Loading…
        </p>
      </div>
    )
  }
  const o = t.object
  const Icon = KIND_ICONS[o.kind]
  const views = isNew ? (['design'] as SubView[]) : viewsOf(o)
  const pending = pendingCount(t.data)
  const engine = connection.engine

  return (
    <div className="object-tab">
      <header className="object-header">
        <Icon size={22} className={`kind-${o.kind}`} />
        <div>
          <h1>
            <span className="muted">{o.schema}.</span>
            {isNew ? <span className="muted">new table</span> : o.name}
          </h1>
          <div className="object-meta">
            <span>
              {isNew ? `New table in ${ENGINES[engine].schemaNoun.toLowerCase()} ${o.schema}` : KIND_SINGULAR[o.kind]}
            </span>
            {o.table && <span>on {o.table}</span>}
            {o.signature !== undefined && <span>({o.signature})</span>}
            {o.status && o.status !== 'valid' && <span className={o.status}>{o.status}</span>}
            <span className="conn-chip">
              <span className="env-dot" style={{ background: ENVIRONMENTS[connection.environment].color }} />
              <EngineBadge engine={engine} /> {connection.name}
            </span>
          </div>
        </div>
      </header>
      {views.length > 1 && (
        <div className="subtabs" role="tablist" aria-label="Object views">
          {views.map((v) => (
            <button
              key={v}
              role="tab"
              aria-selected={t.view === v}
              className={t.view === v ? 'active' : ''}
              onClick={() => useObjects.getState().setView(tabId, v)}
            >
              {VIEW_LABELS[v]}
              {v === 'data' && pending > 0 && <span className="badge">{pending}</span>}
              {v === 'source' && t.source?.dirty.some(Boolean) && <span className="dirty-dot" aria-label="unsaved" />}
            </button>
          ))}
        </div>
      )}
      <div className="object-body">
        {t.view === 'columns' && <ColumnsView tabId={tabId} details={t.details} />}
        {t.view === 'constraints' && <ConstraintsView tabId={tabId} details={t.details} />}
        {t.view === 'indexes' && <IndexesView tabId={tabId} details={t.details} />}
        {t.view === 'ddl' && <DdlView tabId={tabId} ddl={t.ddl} engine={engine} connectionId={t.connectionId} />}
        {t.view === 'data' && <DataEditor tabId={tabId} engine={engine} />}
        {t.view === 'design' && <TableDesigner tabId={tabId} engine={engine} />}
        {t.view === 'source' && <SourceEditor tabId={tabId} engine={engine} />}
      </div>
    </div>
  )
}

function Loading<T>({
  load,
  what,
  children
}: {
  load: Load<T> | null
  what: string
  children: (items: T) => React.ReactNode
}): React.JSX.Element {
  if (!load || load.status === 'loading') {
    return (
      <p className="muted pad">
        <LoaderCircle size={13} className="spin" /> Loading {what}…
      </p>
    )
  }
  if (load.status === 'error') {
    return (
      <p className="error-text pad">
        <TriangleAlert size={13} /> {load.error}
      </p>
    )
  }
  return <>{children(load.items)}</>
}

function RefreshBar({ onRefresh, children }: { onRefresh: () => void; children?: React.ReactNode }): React.JSX.Element {
  return (
    <div className="view-toolbar">
      {children}
      <span className="spacer" />
      <button className="icon-button" title="Refresh" aria-label="Refresh" onClick={onRefresh}>
        <RefreshCw size={14} />
      </button>
    </div>
  )
}

function ColumnsView({ tabId, details }: { tabId: string; details: Load<TableDetails> | null }): React.JSX.Element {
  return (
    <div className="object-scroll">
      <RefreshBar onRefresh={() => void useObjects.getState().loadDetails(tabId)} />
      <Loading load={details} what="columns">
        {(d) => (
          <>
            {d.comment && <p className="object-comment">{d.comment}</p>}
            <table className="grid" aria-label="Columns">
              <thead>
                <tr>
                  <th className="num">#</th>
                  <th>Column</th>
                  <th>Data type</th>
                  <th>Nullable</th>
                  <th>Default</th>
                  <th>Comment</th>
                </tr>
              </thead>
              <tbody>
                {d.columns.map((c) => (
                  <tr key={c.name}>
                    <td className="num muted">{c.position}</td>
                    <td>
                      {c.primaryKey && <KeyRound size={12} className="pk" aria-label="Primary key" />} {c.name}
                      {c.identity && (
                        <span className="tag" title="Filled in by the database">
                          identity
                        </span>
                      )}
                      {c.generated && <span className="tag">computed</span>}
                    </td>
                    <td className="mono">{c.dataType}</td>
                    <td>{c.nullable ? 'Yes' : 'No'}</td>
                    <td className="mono muted">{c.defaultValue ?? ''}</td>
                    <td className="muted">{c.comment ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </Loading>
    </div>
  )
}

const CONSTRAINT_LABEL: Record<ConstraintInfo['type'], string> = {
  primary: 'Primary key',
  unique: 'Unique',
  foreign: 'Foreign key',
  check: 'Check'
}

function ConstraintsView({ tabId, details }: { tabId: string; details: Load<TableDetails> | null }): React.JSX.Element {
  const t = useObjects((s) => s.tabs[tabId])
  return (
    <div className="object-scroll">
      <RefreshBar onRefresh={() => void useObjects.getState().loadDetails(tabId)} />
      <Loading load={details} what="constraints">
        {(d) =>
          d.constraints.length === 0 ? (
            <p className="muted pad">No constraints.</p>
          ) : (
            <table className="grid" aria-label="Constraints">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Type</th>
                  <th>Columns</th>
                  <th>Definition</th>
                </tr>
              </thead>
              <tbody>
                {d.constraints.map((k, i) => (
                  <tr key={`${k.name}${i}`}>
                    <td>{k.name || <span className="muted">(unnamed)</span>}</td>
                    <td>
                      {k.type === 'primary' && <KeyRound size={12} className="pk" />}
                      {k.type === 'foreign' && <Link2 size={12} className="muted" />} {CONSTRAINT_LABEL[k.type]}
                    </td>
                    <td className="mono">{k.columns.join(', ')}</td>
                    <td className="mono">
                      {k.type === 'foreign' ? (
                        <>
                          <button
                            className="link"
                            title="Open the referenced table"
                            onClick={() =>
                              t &&
                              useStore.getState().openObject(t.connectionId, {
                                schema: k.refSchema ?? t.object.schema,
                                name: k.refTable ?? '',
                                kind: 'table'
                              })
                            }
                          >
                            {k.refSchema && k.refSchema !== t?.object.schema ? `${k.refSchema}.` : ''}
                            {k.refTable}
                          </button>
                          {k.refColumns?.some(Boolean) && ` (${k.refColumns.join(', ')})`}
                          {k.onDelete && k.onDelete !== 'NO ACTION' && ` ON DELETE ${k.onDelete}`}
                          {k.onUpdate && k.onUpdate !== 'NO ACTION' && ` ON UPDATE ${k.onUpdate}`}
                        </>
                      ) : (
                        (k.definition ?? '')
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        }
      </Loading>
    </div>
  )
}

function IndexesView({ tabId, details }: { tabId: string; details: Load<TableDetails> | null }): React.JSX.Element {
  return (
    <div className="object-scroll">
      <RefreshBar onRefresh={() => void useObjects.getState().loadDetails(tabId)} />
      <Loading load={details} what="indexes">
        {(d) =>
          d.indexes.length === 0 ? (
            <p className="muted pad">No indexes.</p>
          ) : (
            <table className="grid" aria-label="Indexes">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Columns</th>
                  <th>Unique</th>
                  <th>Type</th>
                </tr>
              </thead>
              <tbody>
                {d.indexes.map((ix) => (
                  <tr key={ix.name}>
                    <td>
                      {ix.primary && <KeyRound size={12} className="pk" aria-label="Primary key" />} {ix.name}
                    </td>
                    <td className="mono">{ix.columns.join(', ')}</td>
                    <td>{ix.unique ? 'Yes' : 'No'}</td>
                    <td className="muted">{ix.type ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        }
      </Loading>
    </div>
  )
}

function DdlView({
  tabId,
  ddl,
  engine,
  connectionId
}: {
  tabId: string
  ddl: Load<string> | null
  engine: EngineId
  connectionId: string
}): React.JSX.Element {
  const [colored, setColored] = useState<{ text: string; html: string } | null>(null)
  const text = ddl?.status === 'ready' ? ddl.items : null
  // Highlighted HTML for the current text only; plain text shows until it is ready.
  const html = colored && colored.text === text ? colored.html : null
  useEffect(() => {
    if (text === null) return
    let live = true
    void monaco.editor
      .colorize(text, LANGUAGE[engine], { tabSize: 2 })
      .then((h) => live && setColored({ text, html: h }))
    return () => {
      live = false
    }
  }, [text, engine])
  const notify = useStore((s) => s.notify)
  return (
    <div className="object-scroll">
      <RefreshBar onRefresh={() => void useObjects.getState().loadDdl(tabId)}>
        <button
          disabled={text === null}
          onClick={() =>
            text !== null && void navigator.clipboard.writeText(text).then(() => notify('info', 'Copied the DDL.'))
          }
        >
          <Copy size={13} /> Copy
        </button>
        <button
          disabled={text === null}
          title="Open the DDL in a new SQL editor"
          onClick={() => text !== null && useEditors.getState().newEditor(connectionId, { text })}
        >
          <FileCode2 size={13} /> Open in SQL Editor
        </button>
      </RefreshBar>
      <Loading load={ddl} what="DDL">
        {(t) =>
          html ? (
            // Monaco's colorizer escapes the text; the HTML holds only its own spans.
            <pre className="ddl" data-testid="ddl" dangerouslySetInnerHTML={{ __html: html }} />
          ) : (
            <pre className="ddl" data-testid="ddl">
              {t}
            </pre>
          )
        }
      </Loading>
    </div>
  )
}
