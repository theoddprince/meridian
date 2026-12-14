import { useEffect, useRef } from 'react'
import { CircleCheck, Info, LoaderCircle, Play, RefreshCw, TriangleAlert } from 'lucide-react'
import type { EngineId } from '@meridian/core'
import { choose } from '../editor/editors'
import { getModel, monaco, registerEditor, saveViewState, viewState } from '../editor/monaco'
import { modelId, useObjects } from './objects'

const isMac = navigator.userAgent.includes('Mac')

/** Editable source of a view, routine, package or trigger, compiled back into the database. */
export function SourceEditor({ tabId, engine }: { tabId: string; engine: EngineId }): React.JSX.Element {
  const src = useObjects((s) => s.tabs[tabId]?.source)
  const hostRef = useRef<HTMLDivElement>(null)
  const part = src?.part ?? 0
  const ready = src?.status === 'ready'
  const id = modelId(tabId, part)

  useEffect(() => {
    const model = getModel(id)
    if (!ready || !hostRef.current || !model) return
    const editor = monaco.editor.create(hostRef.current, {
      model,
      automaticLayout: true,
      minimap: { enabled: false },
      fontFamily: getComputedStyle(document.body).getPropertyValue('--mono') || 'monospace',
      fontSize: 13,
      lineNumbersMinChars: 3,
      scrollBeyondLastLine: false,
      tabSize: 2,
      wordBasedSuggestions: 'off',
      quickSuggestions: { other: true, comments: false, strings: false },
      suggest: { showWords: false },
      fixedOverflowWidgets: true
    })
    const vs = viewState(id)
    if (vs) editor.restoreViewState(vs)
    registerEditor(id, editor)
    editor.addAction({
      id: 'meridian.compile',
      label: 'Compile',
      // Ctrl+S reaches the tab through the File menu's Save; F9 is the editor's own.
      keybindings: [monaco.KeyCode.F9],
      contextMenuGroupId: 'navigation',
      run: () => void useObjects.getState().compile(tabId)
    })
    const changes = model.onDidChangeContent(() => {
      useObjects.getState().markSourceDirty(tabId, part)
      // Markers refer to the text as compiled; editing makes them stale.
      if (monaco.editor.getModelMarkers({ resource: model.uri, owner: 'meridian' }).length) {
        monaco.editor.setModelMarkers(model, 'meridian', [])
      }
    })
    editor.focus()
    return () => {
      changes.dispose()
      saveViewState(id, editor.saveViewState())
      registerEditor(id, null)
      editor.dispose()
    }
  }, [id, ready, tabId, part])

  if (!src || src.status === 'loading') {
    return (
      <p className="muted pad">
        <LoaderCircle size={13} className="spin" /> Loading source…
      </p>
    )
  }
  if (src.status === 'error' || !src.source) {
    return (
      <div>
        <p className="error-text pad">
          <TriangleAlert size={13} /> {src.error}
        </p>
        <button className="pad" onClick={() => void useObjects.getState().loadSource(tabId)}>
          <RefreshCw size={13} /> Try again
        </button>
      </div>
    )
  }
  const parts = src.source.parts
  const dirty = src.dirty.some(Boolean)

  return (
    <div className="source-editor">
      <div className="view-toolbar">
        {parts.length > 1 &&
          parts.map((p, i) => (
            <button
              key={p.label}
              className={`part-button ${i === part ? 'active' : ''}`}
              aria-pressed={i === part}
              onClick={() => useObjects.getState().setPart(tabId, i)}
            >
              {p.label}
              {src.dirty[i] && <span className="dirty-dot" aria-label="unsaved" />}
            </button>
          ))}
        <button
          className="primary"
          onClick={() => void useObjects.getState().compile(tabId)}
          disabled={src.compiling}
          title={`Compile ${parts.length > 1 ? `the ${parts[part]?.label.toLowerCase()}` : 'the source'} into the database (${isMac ? '⌘' : 'Ctrl+'}S or F9)`}
        >
          {src.compiling ? <LoaderCircle size={13} className="spin" /> : <Play size={13} />} Compile
        </button>
        <button
          onClick={async () => {
            if (dirty) {
              const r = await choose('Reload source', 'Reloading discards your edits to the source.', [
                { label: 'Discard and reload', value: 'yes', style: 'danger' }
              ])
              if (r !== 'yes') return
            }
            void useObjects.getState().loadSource(tabId)
          }}
          title="Load the source from the database again"
        >
          <RefreshCw size={13} /> Reload
        </button>
        {src.outcome && (
          <span className={`compile-outcome ${src.outcome.ok ? 'ok' : 'err'}`} role="status">
            {src.outcome.ok ? <CircleCheck size={13} /> : <TriangleAlert size={13} />} {src.outcome.text}
          </span>
        )}
      </div>
      {src.source.note && (
        <p className="info-banner">
          <Info size={13} /> {src.source.note}
        </p>
      )}
      <div className="source-host" ref={hostRef} data-engine={engine} />
    </div>
  )
}
