import { useEffect, useRef } from 'react'
import { X } from 'lucide-react'

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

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

  // Focus moves into the dialog on open and back to where it was on close.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const form = ref.current
    const first =
      form?.querySelector<HTMLElement>('input:not([type=hidden]):not([disabled]), select, textarea') ??
      form?.querySelector<HTMLElement>('.modal-body button, .modal-footer button.primary')
    first?.focus()
    return () => {
      if (previous?.isConnected) previous.focus()
    }
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
      // Tab cycles inside the dialog instead of wandering into the window behind it.
      if (e.key === 'Tab' && ref.current) {
        const items = [...ref.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null)
        if (!items.length) return
        const first = items[0]!
        const last = items[items.length - 1]!
        const inside = ref.current.contains(document.activeElement)
        if (e.shiftKey && (document.activeElement === first || !inside)) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && (document.activeElement === last || !inside)) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKey)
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
