import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker&inline'
import * as monaco from './monaco-slim'
import { format, type SqlLanguage } from 'sql-formatter'
import type { EngineId } from '@meridian/core'

/**
 * Monaco setup: the editor worker, light/dark themes that follow the OS, and the SQL language
 * services (completion, formatting) that resolve their connection through the model's URI.
 */
self.MonacoEnvironment = { getWorker: () => new EditorWorker() }

export { monaco }

export const LANGUAGE: Record<EngineId, string> = {
  oracle: 'sql',
  postgres: 'pgsql',
  mssql: 'sql',
  mysql: 'mysql',
  sqlite: 'sql'
}

const FORMATTER_LANGUAGE: Record<EngineId, SqlLanguage> = {
  oracle: 'plsql',
  postgres: 'postgresql',
  mssql: 'transactsql',
  mysql: 'mysql',
  sqlite: 'sqlite'
}

export function formatSql(sql: string, engine: EngineId): string {
  return format(sql, {
    language: FORMATTER_LANGUAGE[engine],
    keywordCase: 'upper',
    tabWidth: 2,
    linesBetweenQueries: 1,
    // Bind placeholders written in each engine's own style.
    paramTypes:
      engine === 'oracle'
        ? { named: [':'], positional: false, numbered: [':'] }
        : engine === 'mssql'
          ? { named: ['@'] }
          : engine === 'postgres'
            ? { numbered: ['$'] }
            : engine === 'sqlite'
              ? { named: [':', '@', '$'], positional: true, numbered: ['?'] }
              : { positional: true }
  })
}

monaco.editor.defineTheme('meridian-light', {
  base: 'vs',
  inherit: true,
  rules: [],
  colors: {
    'editor.background': '#ffffff',
    'editor.lineHighlightBackground': '#f4f6fa',
    'editorLineNumber.foreground': '#a0a8b4'
  }
})
monaco.editor.defineTheme('meridian-dark', {
  base: 'vs-dark',
  inherit: true,
  rules: [],
  colors: {
    'editor.background': '#1b1f26',
    'editor.lineHighlightBackground': '#222731',
    'editorLineNumber.foreground': '#5b6472'
  }
})

const dark = window.matchMedia('(prefers-color-scheme: dark)')
const applyTheme = (): void => monaco.editor.setTheme(dark.matches ? 'meridian-dark' : 'meridian-light')
applyTheme()
dark.addEventListener('change', applyTheme)

/** Separates an object tab's id from the index of its source part in a model id. */
export const PART_SEP = '\u0002'

/** Model URI for an editor tab; language services find the tab (and its connection) from it. */
export const modelUri = (tabId: string): monaco.Uri => monaco.Uri.from({ scheme: 'meridian', path: `/editor/${tabId}` })
export const tabIdOf = (model: monaco.editor.ITextModel): string | undefined =>
  model.uri.scheme === 'meridian' ? model.uri.path.replace(/^\/editor\//, '') : undefined

const models = new Map<string, monaco.editor.ITextModel>()
const viewStates = new Map<string, monaco.editor.ICodeEditorViewState | null>()

export function createModel(tabId: string, text: string, engine: EngineId): monaco.editor.ITextModel {
  const existing = models.get(tabId)
  if (existing) return existing
  const model = monaco.editor.createModel(text, LANGUAGE[engine], modelUri(tabId))
  models.set(tabId, model)
  return model
}

export const getModel = (tabId: string): monaco.editor.ITextModel | undefined => models.get(tabId)

export function disposeModel(tabId: string): void {
  models.get(tabId)?.dispose()
  models.delete(tabId)
  viewStates.delete(tabId)
}

export const saveViewState = (tabId: string, s: monaco.editor.ICodeEditorViewState | null): void => {
  viewStates.set(tabId, s)
}
export const viewState = (tabId: string): monaco.editor.ICodeEditorViewState | null => viewStates.get(tabId) ?? null

/** The editor instance currently showing a tab, for commands that need cursor or selection. */
const editors = new Map<string, monaco.editor.IStandaloneCodeEditor>()
export const registerEditor = (tabId: string, ed: monaco.editor.IStandaloneCodeEditor | null): void => {
  if (ed) editors.set(tabId, ed)
  else editors.delete(tabId)
}
export const editorFor = (tabId: string): monaco.editor.IStandaloneCodeEditor | undefined => editors.get(tabId)
