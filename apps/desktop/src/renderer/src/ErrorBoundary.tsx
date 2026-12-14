import { Component, type ErrorInfo, type ReactNode } from 'react'
import { reportRendererError } from './app/release'

/**
 * Last line of defence for rendering errors: shows what went wrong and how to recover, instead of
 * leaving an empty window. Open connections and editor text live outside React and survive a reload
 * only as far as the server is concerned (uncommitted work is rolled back when sessions close).
 */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[renderer] unhandled render error:', error, info.componentStack)
    reportRendererError('render', error)
  }

  render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children
    return (
      <div className="crash" role="alert">
        <h1>Something went wrong</h1>
        <p>Meridian SQL hit an unexpected error and cannot show this window. You can try again or reload.</p>
        <pre>{error.message}</pre>
        <div className="crash-actions">
          <button onClick={() => this.setState({ error: null })}>Try again</button>
          <button className="primary" onClick={() => window.location.reload()}>
            Reload window
          </button>
        </div>
        <p className="muted small">
          Reloading closes open SQL editors; the database rolls back their uncommitted work. You can also close the
          window normally.
        </p>
      </div>
    )
  }
}
