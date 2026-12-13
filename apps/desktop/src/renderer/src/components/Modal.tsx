import { useEffect, useRef } from 'react'
import { X } from 'lucide-react'

export function Modal({
  title,
  onClose,
  children,
  footer,
  width = 560,
  onSubmit
}: {
  title: string
  onClose: () => void
  children: React.ReactNode
  footer: React.ReactNode
  width?: number
  onSubmit?: () => void
}): React.JSX.Element {
  const ref = useRef<HTMLFormElement>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    // Focus the first field.
    ref.current?.querySelector<HTMLElement>('input:not([type=hidden]):not([disabled]), select, textarea')?.focus()
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form
        ref={ref}
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        style={{ width }}
        onSubmit={(e) => {
          e.preventDefault()
          onSubmit?.()
        }}
      >
        <header className="modal-header">
          <h2>{title}</h2>
          <button type="button" className="icon-button" aria-label="Close" onClick={onClose}>
            <X size={16} />
          </button>
        </header>
        <div className="modal-body">{children}</div>
        <footer className="modal-footer">{footer}</footer>
      </form>
    </div>
  )
}

export function Field({
  label,
  children,
  hint,
  wide,
  group
}: {
  label: string
  children: React.ReactNode
  hint?: string
  wide?: boolean
  /** For a set of buttons: a labelled group instead of a <label>, which would hijack clicks and names. */
  group?: boolean
}): React.JSX.Element {
  const content = (
    <>
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="field-hint">{hint}</span>}
    </>
  )
  const className = `field ${wide ? 'wide' : ''}`
  return group ? (
    <div className={className} role="group" aria-label={label}>
      {content}
    </div>
  ) : (
    <label className={className}>{content}</label>
  )
}
