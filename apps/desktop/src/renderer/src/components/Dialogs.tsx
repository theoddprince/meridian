import { useState } from 'react'
import { useStore } from '../store'
import { ConnectionDialog } from './ConnectionDialog'
import { Field, Modal } from './Modal'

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
  }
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
      onClose={closeDialog}
      onSubmit={submit}
      footer={
        <>
          <span className="spacer" />
          <button type="button" onClick={closeDialog}>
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
