import {
  ENGINES,
  type ColumnInfo,
  type ConnectionSummary,
  type EngineId,
  type ObjectKind,
  type SchemaObject
} from '@meridian/core'
import type { Snippet } from '@meridian/ipc-contract'
import { identifierChainAt, quoteIdent, sameIdent, statementAt, tableRefs } from '@meridian/sql-tools'
import { call } from '../api'
import { key, useStore } from '../store'
import { useEditors } from './editors'
import { formatSql, monaco, PART_SEP, tabIdOf } from './monaco'

const COMMON_KEYWORDS =
  `SELECT FROM WHERE AND OR NOT IN IS NULL LIKE BETWEEN EXISTS AS ON JOIN INNER LEFT RIGHT FULL OUTER CROSS
GROUP BY ORDER HAVING DISTINCT UNION ALL INTERSECT EXCEPT INSERT INTO VALUES UPDATE SET DELETE MERGE USING MATCHED THEN
CREATE ALTER DROP TRUNCATE TABLE VIEW INDEX UNIQUE PRIMARY KEY FOREIGN REFERENCES CONSTRAINT CHECK DEFAULT
CASE WHEN ELSE END WITH RECURSIVE OVER PARTITION ROWS RANGE ASC DESC NULLS FIRST LAST COUNT SUM AVG MIN MAX COALESCE CAST
BEGIN COMMIT ROLLBACK SAVEPOINT GRANT REVOKE PROCEDURE FUNCTION TRIGGER SEQUENCE RETURN RETURNS DECLARE`.split(/\s+/)

const ENGINE_KEYWORDS: Record<EngineId, string[]> = {
  oracle: `ROWNUM ROWID SYSDATE SYSTIMESTAMP DUAL NVL NVL2 DECODE TO_CHAR TO_DATE TO_NUMBER CONNECT PRIOR START LEVEL
    FETCH NEXT ONLY OFFSET MINUS PACKAGE BODY EXCEPTION RAISE LOOP EXIT ELSIF PRAGMA VARCHAR2 NUMBER DATE TIMESTAMP CLOB BLOB
    LISTAGG REGEXP_LIKE REGEXP_REPLACE SUBSTR INSTR TRUNC ROUND DBMS_OUTPUT PUT_LINE EXECUTE IMMEDIATE BULK COLLECT FORALL`.split(
    /\s+/
  ),
  postgres:
    `LIMIT OFFSET RETURNING ILIKE SIMILAR LATERAL ARRAY JSONB JSON SERIAL BIGSERIAL TEXT BOOLEAN TIMESTAMPTZ INTERVAL
    NOW CURRENT_DATE CURRENT_TIMESTAMP STRING_AGG ARRAY_AGG GENERATE_SERIES EXTRACT DATE_TRUNC TO_CHAR NULLIF GREATEST LEAST
    DO LANGUAGE PLPGSQL VACUUM ANALYZE EXPLAIN CONFLICT NOTHING MATERIALIZED REFRESH CONCURRENTLY`.split(/\s+/),
  mssql:
    `TOP OFFSET FETCH NEXT ONLY OUTPUT INSERTED DELETED NOLOCK GETDATE SYSDATETIME ISNULL IIF CONVERT DATEADD DATEDIFF
    NVARCHAR VARCHAR INT BIGINT BIT DATETIME2 UNIQUEIDENTIFIER IDENTITY EXEC EXECUTE PRINT GO TRY CATCH TRAN TRANSACTION
    STRING_AGG ROW_NUMBER CROSS APPLY OUTER PIVOT UNPIVOT`.split(/\s+/),
  mysql:
    `LIMIT OFFSET AUTO_INCREMENT ENGINE CHARSET COLLATE IFNULL IF NOW CURDATE DATE_FORMAT DATE_ADD GROUP_CONCAT CONCAT
    VARCHAR INT BIGINT TINYINT DATETIME TEXT JSON SHOW DATABASES TABLES DESCRIBE EXPLAIN REPLACE IGNORE DUPLICATE CALL
    DELIMITER STRAIGHT_JOIN`.split(/\s+/),
  sqlite: `LIMIT OFFSET AUTOINCREMENT INTEGER TEXT REAL BLOB PRAGMA VACUUM ATTACH DETACH GLOB REPLACE IGNORE IFNULL
    DATETIME STRFTIME GROUP_CONCAT RETURNING CONFLICT ROWID WITHOUT`.split(/\s+/)
}

/** Snippets every editor offers; users add their own in the Snippets panel. */
const BUILTIN_SNIPPETS: Record<EngineId | 'all', { name: string; body: string; description: string }[]> = {
  all: [
    { name: 'sel', body: 'SELECT ${1:*}\nFROM ${2:table}\nWHERE ${3:condition}', description: 'SELECT … FROM … WHERE' },
    { name: 'selc', body: 'SELECT COUNT(*)\nFROM ${1:table}', description: 'Count rows' },
    {
      name: 'ins',
      body: 'INSERT INTO ${1:table} (${2:columns})\nVALUES (${3:values})',
      description: 'INSERT … VALUES'
    },
    {
      name: 'upd',
      body: 'UPDATE ${1:table}\nSET ${2:column} = ${3:value}\nWHERE ${4:condition}',
      description: 'UPDATE … SET'
    },
    { name: 'del', body: 'DELETE FROM ${1:table}\nWHERE ${2:condition}', description: 'DELETE … WHERE' },
    { name: 'join', body: 'JOIN ${1:table} ${2:t} ON ${2:t}.${3:id} = ${4:other}.${5:id}', description: 'JOIN … ON' },
    {
      name: 'case',
      body: 'CASE\n  WHEN ${1:condition} THEN ${2:result}\n  ELSE ${3:other}\nEND',
      description: 'CASE expression'
    },
    {
      name: 'cte',
      body: 'WITH ${1:name} AS (\n  ${2:SELECT 1}\n)\nSELECT *\nFROM ${1:name}',
      description: 'Common table expression'
    }
  ],
  oracle: [
    {
      name: 'plsql',
      body: 'DECLARE\n  ${1:v_x} NUMBER;\nBEGIN\n  ${2:NULL;}\nEXCEPTION\n  WHEN OTHERS THEN\n    RAISE;\nEND;\n/',
      description: 'Anonymous PL/SQL block'
    },
    { name: 'out', body: "DBMS_OUTPUT.PUT_LINE(${1:'text'});", description: 'DBMS_OUTPUT.PUT_LINE' },
    { name: 'top', body: 'SELECT *\nFROM ${1:table}\nFETCH FIRST ${2:10} ROWS ONLY', description: 'First n rows' }
  ],
  postgres: [
    {
      name: 'do',
      body: "DO \\$\\$\nBEGIN\n  ${1:RAISE NOTICE 'hello';}\nEND\n\\$\\$;",
      description: 'Anonymous code block'
    },
    { name: 'top', body: 'SELECT *\nFROM ${1:table}\nLIMIT ${2:10}', description: 'First n rows' }
  ],
  mssql: [
    { name: 'top', body: 'SELECT TOP (${2:10}) *\nFROM ${1:table}', description: 'First n rows' },
    {
      name: 'try',
      body: 'BEGIN TRY\n  ${1:-- statements}\nEND TRY\nBEGIN CATCH\n  THROW;\nEND CATCH',
      description: 'TRY … CATCH'
    }
  ],
  mysql: [{ name: 'top', body: 'SELECT *\nFROM ${1:table}\nLIMIT ${2:10}', description: 'First n rows' }],
  sqlite: [{ name: 'top', body: 'SELECT *\nFROM ${1:table}\nLIMIT ${2:10}', description: 'First n rows' }]
}

export function builtinSnippets(engine: EngineId): { name: string; body: string; description: string }[] {
  return [...BUILTIN_SNIPPETS.all, ...BUILTIN_SNIPPETS[engine]]
}

let userSnippets: Snippet[] = []
export async function reloadSnippets(): Promise<Snippet[]> {
  userSnippets = await call('snippets:list').catch(() => userSnippets)
  return userSnippets
}

const OBJECT_KINDS: ObjectKind[] = ['table', 'view', 'materialized_view']
const ROUTINE_KINDS: ObjectKind[] = ['function', 'procedure', 'package', 'sequence']

function contextOf(
  model: monaco.editor.ITextModel
): { connection: ConnectionSummary; sessionReady: boolean } | undefined {
  const tabId = tabIdOf(model)
  const st = useStore.getState()
  // A SQL editor, or an object tab's source editor (model id "<tab id><PART_SEP><part>").
  const connectionId =
    (tabId && useEditors.getState().editors[tabId]?.connectionId) ??
    st.tabs.flatMap((t) => (t.kind !== 'welcome' && t.id === tabId?.split(PART_SEP)[0] ? [t.connectionId] : []))[0]
  const connection = connectionId ? st.connections.find((c) => c.id === connectionId) : undefined
  return connection ? { connection, sessionReady: Boolean(st.sessions[connection.id]) } : undefined
}

/** Waits for a metadata entry, loading it through the explorer's session when missing. */
async function objects(connectionId: string, schema: string, kind: ObjectKind): Promise<SchemaObject[]> {
  const st = useStore.getState()
  const k = key(connectionId, schema, kind)
  if (st.objects[k]?.status !== 'ready') await st.loadObjects(connectionId, schema, kind)
  const entry = useStore.getState().objects[k]
  return entry?.status === 'ready' ? entry.items : []
}

async function columns(connectionId: string, schema: string, table: string): Promise<ColumnInfo[]> {
  const st = useStore.getState()
  const k = key(connectionId, schema, table)
  if (st.columns[k]?.status !== 'ready') await st.loadColumns(connectionId, schema, table)
  const entry = useStore.getState().columns[k]
  return entry?.status === 'ready' ? entry.items : []
}

async function schemaNames(connectionId: string): Promise<{ names: string[]; current?: string }> {
  const st = useStore.getState()
  if (st.schemas[connectionId]?.status !== 'ready') await st.loadSchemas(connectionId)
  const entry = useStore.getState().schemas[connectionId]
  if (entry?.status !== 'ready') return { names: [] }
  return { names: entry.items.map((s) => s.name), current: entry.items.find((s) => s.isDefault)?.name }
}

/** Finds a table or view by name, case-insensitively, in the given or default schema. */
async function resolveTable(
  c: ConnectionSummary,
  schema: string | undefined,
  name: string,
  current: string | undefined
): Promise<{ schema: string; name: string } | undefined> {
  const s = schema ?? current
  if (!s) return undefined
  for (const kind of OBJECT_KINDS) {
    if (!ENGINES[c.engine].kinds.includes(kind)) continue
    const found = (await objects(c.id, s, kind)).find((o) => sameIdent(o.name, name))
    if (found) return { schema: found.schema, name: found.name }
  }
  return undefined
}

const KIND_ICON: Partial<Record<ObjectKind, monaco.languages.CompletionItemKind>> = {
  table: monaco.languages.CompletionItemKind.Class,
  view: monaco.languages.CompletionItemKind.Interface,
  materialized_view: monaco.languages.CompletionItemKind.Interface,
  function: monaco.languages.CompletionItemKind.Function,
  procedure: monaco.languages.CompletionItemKind.Method,
  package: monaco.languages.CompletionItemKind.Module,
  sequence: monaco.languages.CompletionItemKind.Constant
}

async function provideCompletions(
  model: monaco.editor.ITextModel,
  position: monaco.Position
): Promise<monaco.languages.CompletionList> {
  const ctx = contextOf(model)
  if (!ctx) return { suggestions: [] }
  const c = ctx.connection
  const text = model.getValue()
  const offset = model.getOffsetAt(position)
  const chain = identifierChainAt(text, offset)
  const start = model.getPositionAt(chain.prefixStart)
  const range = new monaco.Range(start.lineNumber, start.column, position.lineNumber, position.column)
  const statement = statementAt(text, offset, c.engine)
  const refs = statement ? tableRefs(statement.text, c.engine) : []
  const suggestions: monaco.languages.CompletionItem[] = []
  const ident = (name: string): string => quoteIdent(name, c.engine)

  // Metadata comes from the explorer's session; without one, offer keywords and snippets only.
  const meta = ctx.sessionReady
  const { names: schemas, current } = meta ? await schemaNames(c.id) : { names: [] as string[], current: undefined }

  const addColumns = async (schema: string | undefined, table: string, sortPrefix: string): Promise<void> => {
    const t = await resolveTable(c, schema, table, current)
    if (!t) return
    for (const col of await columns(c.id, t.schema, t.name)) {
      suggestions.push({
        label: { label: col.name, description: col.dataType, detail: col.primaryKey ? ' PK' : undefined },
        kind: monaco.languages.CompletionItemKind.Field,
        insertText: ident(col.name),
        detail: `${t.name}.${col.name} ${col.dataType}`,
        sortText: `${sortPrefix}${String(col.position).padStart(4, '0')}`,
        range
      })
    }
  }

  if (chain.qualifiers.length && meta) {
    const q = chain.qualifiers[chain.qualifiers.length - 1] as string
    if (chain.qualifiers.length >= 2) {
      await addColumns(chain.qualifiers[chain.qualifiers.length - 2], q, '0')
    } else {
      // alias.column, table.column, or schema.object
      const ref = refs.find((r) => (r.alias && sameIdent(r.alias, q)) || (!r.alias && sameIdent(r.name, q)))
      if (ref) await addColumns(ref.schema, ref.name, '0')
      const schema = schemas.find((s) => sameIdent(s, q))
      if (schema) {
        for (const kind of [...OBJECT_KINDS, ...ROUTINE_KINDS]) {
          if (!ENGINES[c.engine].kinds.includes(kind)) continue
          for (const o of await objects(c.id, schema, kind)) {
            suggestions.push({
              label: { label: o.name, description: kind.replace('_', ' ') },
              kind: KIND_ICON[kind] ?? monaco.languages.CompletionItemKind.Value,
              insertText: ident(o.name),
              sortText: `1${o.name}`,
              range
            })
          }
        }
      }
      if (!ref && !schema) {
        // An unaliased table name that is not in the FROM clause yet.
        await addColumns(undefined, q, '0')
      }
    }
    return { suggestions }
  }

  // Columns of the tables the statement uses come first.
  if (meta) {
    for (const r of refs) await addColumns(r.schema, r.name, '0')
    if (current) {
      for (const kind of OBJECT_KINDS) {
        if (!ENGINES[c.engine].kinds.includes(kind)) continue
        for (const o of await objects(c.id, current, kind)) {
          suggestions.push({
            label: { label: o.name, description: kind.replace('_', ' ') },
            kind: KIND_ICON[kind] ?? monaco.languages.CompletionItemKind.Class,
            insertText: ident(o.name),
            sortText: `2${o.name}`,
            range
          })
        }
      }
    }
    for (const s of schemas) {
      suggestions.push({
        label: { label: s, description: 'schema' },
        kind: monaco.languages.CompletionItemKind.Module,
        insertText: ident(s),
        sortText: `3${s}`,
        range
      })
    }
  }
  const keywords = new Set([...COMMON_KEYWORDS, ...ENGINE_KEYWORDS[c.engine]].filter(Boolean))
  for (const kw of keywords) {
    suggestions.push({
      label: kw,
      kind: monaco.languages.CompletionItemKind.Keyword,
      insertText: kw,
      sortText: `4${kw}`,
      range
    })
  }
  for (const sn of [...builtinSnippets(c.engine), ...userSnippets]) {
    suggestions.push({
      label: { label: sn.name, description: sn.description ?? 'snippet' },
      kind: monaco.languages.CompletionItemKind.Snippet,
      insertText: sn.body,
      insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
      documentation: { value: '```sql\n' + sn.body.replace(/\$\{\d+:([^}]*)\}/g, '$1') + '\n```' },
      sortText: `5${sn.name}`,
      range
    })
  }
  return { suggestions }
}

let registered = false

/** Registers completion and formatting for the SQL languages once. */
export function registerSqlLanguageServices(): void {
  if (registered) return
  registered = true
  void reloadSnippets()
  for (const lang of ['sql', 'pgsql', 'mysql']) {
    monaco.languages.registerCompletionItemProvider(lang, {
      triggerCharacters: ['.', ' '],
      provideCompletionItems: (model, position, context) => {
        // A space only triggers completion right after FROM/JOIN/INTO/UPDATE, where a table name follows.
        if (context.triggerCharacter === ' ') {
          const before = model.getLineContent(position.lineNumber).slice(0, position.column - 1)
          if (!/\b(FROM|JOIN|INTO|UPDATE|TABLE)\s$/i.test(before)) return { suggestions: [] }
        }
        return provideCompletions(model, position)
      }
    })
    const formatter = (model: monaco.editor.ITextModel, range: monaco.IRange): monaco.languages.TextEdit[] => {
      const ctx = contextOf(model)
      if (!ctx) return []
      try {
        return [{ range, text: formatSql(model.getValueInRange(range), ctx.connection.engine) }]
      } catch (e) {
        useStore
          .getState()
          .notify('error', `Could not format: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`)
        return []
      }
    }
    monaco.languages.registerDocumentFormattingEditProvider(lang, {
      provideDocumentFormattingEdits: (model) => formatter(model, model.getFullModelRange())
    })
    monaco.languages.registerDocumentRangeFormattingEditProvider(lang, {
      provideDocumentRangeFormattingEdits: (model, range) => formatter(model, range)
    })
  }
}
