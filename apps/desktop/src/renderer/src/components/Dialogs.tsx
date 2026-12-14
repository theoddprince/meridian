import { useState } from 'react'
import type { BindVariable } from '@meridian/sql-tools'
import { call, message } from '../api'
import type { BindInput } from '../editor/editors'
import { useStore } from '../store'
import { ConnectionDialog } from './ConnectionDialog'
import { Field, Modal } from './Modal'
import { ExportDialog } from '../tools/ExportDialog'
import { ImportWizard } from '../tools/ImportWizard'
import { AboutDialog, LicenseDialog, SettingsDialog } from '../app/ReleaseDialogs'

export function Dialogs(): React.JSX.Element | null {
  const dialog = useStore((s) => s.dialog)
  if (!dialog) return null
  switch (dialog.kind) {
    case 'connection':
      return <ConnectionDialog key={dialog.editing?.id ?? 'new'} editing={dialog.editing} />
    case 'password':
      return <PasswordDialog key={dialog.connection.id} {...dialog} />
    case 'confirm':
      return <ConfirmDialog {...dialog} />
    case 'choice':
      return <ChoiceDialog {...dialog} />
    case 'binds':
      return <BindsDialog {...dialog} />
    case 'value':
      return <ValueDialog {...dialog} />
    case 'snippet':
      return <SnippetDialog {...dialog} />
    case 'review':
      return <ReviewDialog {...dialog} />
    case 'export':
      return <ExportDialog connectionId={dialog.connectionId} source={dialog.source} />
    case 'import':
      return <ImportWizard connectionId={dialog.connectionId} schema={dialog.schema} table={dialog.table} />
    case 'settings':
      return <SettingsDialog />
    case 'license':
      return <LicenseDialog />
    case 'about':
      return <AboutDialog doc={dialog.doc} />
  }
}

/** Shows a generated script before it runs. */
function ReviewDialog({
  title,
  intro,
  sql,
  warning,
  confirmLabel,
  resolve
}: {
  title: string
  intro: string
  sql: string
  warning?: string
  confirmLabel: string
  resolve: (ok: boolean) => void
}): React.JSX.Element {
  const closeDialog = useStore((s) => s.closeDialog)
  const done = (ok: boolean): void => {
    closeDialog()
    resolve(ok)
  }
  return (
    <Modal
      title={title}
      width={760}
      onClose={() => done(false)}
      onSubmit={() => done(true)}
      footer={
        <>
          <button type="button" onClick={() => void navigator.clipboard.writeText(sql)}>
            Copy SQL
          </button>
          <span className="spacer" />
          <button type="button" onClick={() => done(false)}>
            Cancel
          </button>
          <button type="submit" className={warning ? 'danger-button' : 'primary'}>
            {confirmLabel}
          </button>
        </>
      }
    >
      <p>{intro}</p>
      {warning && <p className="review-warning">{warning}</p>}
      <textarea className="value-view review-sql" readOnly value={sql} rows={14} aria-label="Generated SQL" />
    </Modal>
  )
}

function ChoiceDialog({
  title,
  message: text,
  choices,
  resolve
}: {
  title: string
  message: string
  choices: { label: string; value: string; style?: 'primary' | 'danger' }[]
  resolve: (value: string | null) => void
}): React.JSX.Element {
  const closeDialog = useStore((s) => s.closeDialog)
  const done = (value: string | null): void => {
    closeDialog()
    resolve(value)
  }
  return (
    <Modal
      title={title}
      width={460}
      onClose={() => done(null)}
      footer={
        <>
          <span className="spacer" />
          <button type="button" onClick={() => done(null)}>
            Cancel
          </button>
          {choices.map((c) => (
            <button
              key={c.value}
              type="button"
              className={c.style === 'primary' ? 'primary' : c.style === 'danger' ? 'danger-button' : undefined}
              onClick={() => done(c.value)}
            >
              {c.label}
            </button>
          ))}
        </>
      }
    >
      <p>{text}</p>
    </Modal>
  )
}

function BindsDialog({
  binds,
  initial,
  resolve
}: {
  binds: BindVariable[]
  initial: Record<string, BindInput>
  resolve: (values: Record<string, BindInput> | null) => void
}): React.JSX.Element {
  const closeDialog = useStore((s) => s.closeDialog)
  // Keyed by placeholder name; `initial` already holds the remembered value for each.
  const keyOf = (b: BindVariable): string => b.name
  const [values, setValues] = useState<Record<string, BindInput>>(() =>
    Object.fromEntries(binds.map((b) => [b.name, initial[b.name] ?? { type: 'text', value: '' }]))
  )
  const bad = binds.filter((b) => {
    const v = values[keyOf(b)]
    return v?.type === 'number' && (v.value.trim() === '' || Number.isNaN(Number(v.value)))
  })
  const close = (): void => {
    closeDialog()
    resolve(null)
  }
  return (
    <Modal
      title="Bind variables"
      width={520}
      onClose={close}
      onSubmit={() => {
        if (bad.length) return
        closeDialog()
        resolve(values)
      }}
      footer={
        <>
          <span className="spacer" />
          <button type="button" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={bad.length > 0}>
            Run
          </button>
        </>
      }
    >
      <table className="binds-table">
        <thead>
          <tr>
            <th>Variable</th>
            <th>Type</th>
            <th>Value</th>
          </tr>
        </thead>
        <tbody>
          {binds.map((b) => {
            const k = keyOf(b)
            const v = values[k] ?? { type: 'text', value: '' }
            const set = (p: Partial<BindInput>): void => setValues((x) => ({ ...x, [k]: { ...v, ...p } }))
            return (
              <tr key={k}>
                <td className="mono">{b.label}</td>
                <td>
                  <select
                    value={v.type}
                    aria-label={`Type of ${b.label}`}
                    onChange={(e) => set({ type: e.target.value as BindInput['type'] })}
                  >
                    <option value="text">Text</option>
                    <option value="number">Number</option>
                    <option value="null">NULL</option>
                  </select>
                </td>
                <td>
                  <input
                    aria-label={`Value of ${b.label}`}
                    value={v.type === 'null' ? '' : v.value}
                    disabled={v.type === 'null'}
                    placeholder={v.type === 'null' ? 'NULL' : ''}
                    className={bad.includes(b) ? 'invalid' : undefined}
                    onChange={(e) => set({ value: e.target.value })}
                  />
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
      <p className="note">Values are remembered for this connection until the app closes.</p>
    </Modal>
  )
}

function ValueDialog({ title, value }: { title: string; value: string }): React.JSX.Element {
  const closeDialog = useStore((s) => s.closeDialog)
  return (
    <Modal
      title={title}
      width={720}
      onClose={closeDialog}
      footer={
        <>
          <span className="muted small">{value.length.toLocaleString()} characters</span>
          <span className="spacer" />
          <button type="button" onClick={() => void navigator.clipboard.writeText(value)}>
            Copy
          </button>
          <button type="button" className="primary" onClick={closeDialog}>
            Close
          </button>
        </>
      }
    >
      <textarea className="value-view" readOnly value={value} rows={18} />
    </Modal>
  )
}

function SnippetDialog({
  id,
  name: initialName,
  body: initialBody,
  description: initialDescription,
  onSaved
}: {
  id?: number
  name: string
  body: string
  description?: string
  onSaved?: () => void
}): React.JSX.Element {
  const closeDialog = useStore((s) => s.closeDialog)
  const [name, setName] = useState(initialName)
  const [body, setBody] = useState(initialBody)
  const [description, setDescription] = useState(initialDescription ?? '')
  const [error, setError] = useState<string | null>(null)
  const save = async (): Promise<void> => {
    try {
      await call('snippets:save', { id, name, body, description: description || undefined })
      closeDialog()
      onSaved?.()
    } catch (e) {
      setError(message(e))
    }
  }
  return (
    <Modal
      title={id ? 'Edit snippet' : 'New snippet'}
      width={560}
      onClose={closeDialog}
      onSubmit={() => void save()}
      footer={
        <>
          {error && <span className="error-text">{error}</span>}
          <span className="spacer" />
          <button type="button" onClick={closeDialog}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={!name.trim() || !body.trim()}>
            Save
          </button>
        </>
      }
    >
      <div className="form-grid single">
        <Field label="Name" hint="Type this name in the editor to insert the snippet.">
          <input value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Description">
          <input value={description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
        <Field label="Text" hint="Use ${1:placeholder} for fields to fill in; Tab moves between them.">
          <textarea rows={8} value={body} onChange={(e) => setBody(e.target.value)} />
        </Field>
      </div>
    </Modal>
  )
}

function PasswordDialog({
  connection,
  needPassword,
  needSshPassword
}: {
  connection: { id: string; name: string; user?: string }
  needPassword: boolean
  needSshPassword: boolean
}): React.JSX.Element {
  const closeDialog = useStore((s) => s.closeDialog)
  const connect = useStore((s) => s.connect)
  const cancel = (): void => {
    useStore.setState({ pendingEditor: null })
    closeDialog()
  }
  const [password, setPassword] = useState('')
  const [sshPassword, setSshPassword] = useState('')

  const submit = (): void => {
    closeDialog()
    void connect(connection.id, {
      password: needPassword ? password : undefined,
      sshPassword: needSshPassword ? sshPassword : undefined
    })
  }

  return (
    <Modal
      title={`Connect to ${connection.name}`}
      width={400}
      onClose={cancel}
      onSubmit={submit}
      footer={
        <>
          <span className="spacer" />
          <button type="button" onClick={cancel}>
            Cancel
          </button>
          <button type="submit" className="primary">
            Connect
          </button>
        </>
      }
    >
      <div className="form-grid single">
        {needPassword && (
          <Field label={`Password${connection.user ? ` for ${connection.user}` : ''}`}>
            <input type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} />
          </Field>
        )}
        {needSshPassword && (
          <Field label="SSH password">
            <input
              type="password"
              autoComplete="off"
              value={sshPassword}
              onChange={(e) => setSshPassword(e.target.value)}
            />
          </Field>
        )}
        <p className="note">The password is used for this session only and is not saved.</p>
      </div>
    </Modal>
  )
}

function ConfirmDialog({
  title,
  message,
  confirmLabel,
  onConfirm
}: {
  title: string
  message: string
  confirmLabel: string
  onConfirm: () => void
}): React.JSX.Element {
  const closeDialog = useStore((s) => s.closeDialog)
  return (
    <Modal
      title={title}
      width={420}
      onClose={closeDialog}
      onSubmit={() => {
        closeDialog()
        onConfirm()
      }}
      footer={
        <>
          <span className="spacer" />
          <button type="button" onClick={closeDialog}>
            Cancel
          </button>
          <button type="submit" className="danger-button">
            {confirmLabel}
          </button>
        </>
      }
    >
      <p>{message}</p>
    </Modal>
  )
}
