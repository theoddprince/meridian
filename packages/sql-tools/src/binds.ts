import type { EngineId } from '@meridian/core'
import { isTrivia, tokenize, upperWord } from './lexer'

export interface BindVariable {
  /**
   * The placeholder as the driver expects it: ":id", "$1", "@name", ":1". Anonymous "?"
   * placeholders are numbered by occurrence: "?1", "?2", …
   */
  name: string
  /** Label shown to the user. */
  label: string
}

const ROUTINE_DEFINITION =
  /^\s*(CREATE|ALTER)\s+(OR\s+(REPLACE|ALTER)\s+)?(\w+\s+)*?(PROC|PROCEDURE|FUNCTION|TRIGGER)\b/i
const STATEMENT_STARTERS = new Set([
  'SELECT',
  'SET',
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'IF',
  'WHILE',
  'EXEC',
  'EXECUTE',
  'BEGIN',
  'PRINT',
  'RETURN',
  'WITH',
  'DECLARE',
  'OPEN',
  'FETCH',
  'CLOSE',
  'DEALLOCATE'
])

/**
 * Finds the bind variables of one statement, in order of first appearance.
 * Placeholders inside strings and comments, PostgreSQL casts (::), PL/SQL assignments (:=),
 * trigger pseudo-records (:NEW, :OLD) and SQL Server variables the batch declares are ignored.
 */
export function findBinds(sql: string, engine: EngineId): BindVariable[] {
  // Inside a routine definition, placeholders are the routine's own parameters or pseudo-records.
  if (ROUTINE_DEFINITION.test(sql) && engine !== 'sqlite') return []

  const tokens = tokenize(sql, engine).filter((t) => !isTrivia(t))
  const declared = new Set<string>()

  if (engine === 'mssql') {
    let inDeclare = false
    let parens = 0
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]
      if (!t) continue
      const text = sql.slice(t.start, t.end)
      const prev = tokens[i - 1]
      const prevText = prev ? sql.slice(prev.start, prev.end) : ''
      if (t.type === 'word') {
        const w = upperWord(sql, t)
        if (w === 'DECLARE') {
          inDeclare = true
          parens = 0
        } else if (inDeclare && parens === 0 && STATEMENT_STARTERS.has(w)) inDeclare = false
      } else if (t.type === 'punct') {
        if (text === '(') parens++
        else if (text === ')') parens--
        else if (text === ';') inDeclare = false
      } else if (t.type === 'bind' && inDeclare && parens === 0) {
        if (upperWord(sql, prev) === 'DECLARE' || prevText === ',') declared.add(text.toLowerCase())
      }
    }
  }

  const out: BindVariable[] = []
  const seen = new Set<string>()
  let anonymous = 0
  for (const t of tokens) {
    if (t.type !== 'bind') continue
    const text = sql.slice(t.start, t.end)
    if (text === '?') {
      anonymous++
      out.push({ name: `?${anonymous}`, label: `? #${anonymous}` })
      continue
    }
    if (engine === 'mssql' && declared.has(text.toLowerCase())) continue
    if (engine === 'oracle' && /^:(new|old|parent)$/i.test(text)) continue
    // Oracle and SQL Server bind names are case-insensitive.
    const k = engine === 'oracle' || engine === 'mssql' ? text.toLowerCase() : text
    if (seen.has(k)) continue
    seen.add(k)
    out.push({ name: text, label: text })
  }
  return out
}
