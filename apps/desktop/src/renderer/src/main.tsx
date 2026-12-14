import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { ErrorBoundary } from './ErrorBoundary'
import { reportRendererError } from './app/release'
import './styles.css'

// Errors nothing else caught; sent only if the user turned crash reports on.
window.addEventListener('error', (e) => reportRendererError('renderer', e.error ?? e.message))
window.addEventListener('unhandledrejection', (e) => reportRendererError('renderer', e.reason))

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>
)
