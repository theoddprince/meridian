import { KeyRound, LoaderCircle, RefreshCw, TriangleAlert } from 'lucide-react'
import { ENGINES, ENVIRONMENTS, KIND_LABELS, type SchemaObject } from '@meridian/core'
import { key, useStore } from '../store'
import { EngineBadge, KIND_ICONS } from './icons'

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

export function ObjectView({
  connectionId,
  object
}: {
  connectionId: string
  object: SchemaObject
}): React.JSX.Element {
  const connection = useStore((s) => s.connections.find((c) => c.id === connectionId))
  const columns = useStore((s) => s.columns[key(connectionId, object.schema, object.name)])
  const loadColumns = useStore((s) => s.loadColumns)
  const Icon = KIND_ICONS[object.kind]
  const hasColumns = ['table', 'view', 'materialized_view'].includes(object.kind)

  return (
    <div className="object-view">
      <header className="object-header">
        <Icon size={22} className={`kind-${object.kind}`} />
        <div>
          <h1>
            <span className="muted">{object.schema}.</span>
            {object.name}
          </h1>
          <div className="object-meta">
            <span>{KIND_SINGULAR[object.kind]}</span>
            {object.table && <span>on {object.table}</span>}
            {object.signature !== undefined && <span>({object.signature})</span>}
            {object.status && object.status !== 'valid' && <span className={object.status}>{object.status}</span>}
            {connection && (
              <span className="conn-chip">
                <span className="env-dot" style={{ background: ENVIRONMENTS[connection.environment].color }} />
                <EngineBadge engine={connection.engine} /> {connection.name}
              </span>
            )}
          </div>
        </div>
        {hasColumns && (
          <button
            className="icon-button"
            title="Refresh"
            aria-label="Refresh columns"
            onClick={() => void loadColumns(connectionId, object.schema, object.name)}
          >
            <RefreshCw size={14} />
          </button>
        )}
      </header>

      {hasColumns ? (
        <section className="object-section">
          <h2>Columns</h2>
          {!columns || columns.status === 'loading' ? (
            <p className="muted">
              <LoaderCircle size={13} className="spin" /> Loading columns…
            </p>
          ) : columns.status === 'error' ? (
            <p className="error-text">
              <TriangleAlert size={13} /> {columns.error}
            </p>
          ) : (
            <table className="grid">
              <thead>
                <tr>
                  <th className="num">#</th>
                  <th>Column</th>
                  <th>Data type</th>
                  <th>Nullable</th>
                  <th>Default</th>
                </tr>
              </thead>
              <tbody>
                {columns.items.map((c) => (
                  <tr key={c.name}>
                    <td className="num muted">{c.position}</td>
                    <td>
                      {c.primaryKey && <KeyRound size={12} className="pk" aria-label="Primary key" />} {c.name}
                    </td>
                    <td className="mono">{c.dataType}</td>
                    <td>{c.nullable ? 'Yes' : 'No'}</td>
                    <td className="mono muted">{c.defaultValue ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      ) : (
        <section className="object-section">
          <p className="muted">
            Source, DDL and dependency views for {KIND_LABELS[object.kind].toLowerCase()} arrive in milestone M3.
          </p>
        </section>
      )}
      {connection && (
        <p className="muted small">
          {ENGINES[connection.engine].schemaNoun}: {object.schema}
        </p>
      )}
    </div>
  )
}
