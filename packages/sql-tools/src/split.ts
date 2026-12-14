import type { EngineId } from '@meridian/core'
import { isTrivia, Lexer, upperWord, type Token } from './lexer'

export interface Statement {
  /** The text sent to the server. Usually the source slice; differs for Oracle EXEC (wrapped in BEGIN … END;). */
  text: string
  /** Source range of the statement, without its delimiter. */
  start: number
  end: number
  /** Set for client-side commands that are never sent, such as SQL*Plus SET or PROMPT. */
  skipped?: string
}

export interface SplitOptions {
  /**
   * Statement-at-cursor mode: blank lines also end a plain statement (as in Toad), and for
   * SQL Server ";" ends a statement inside a GO batch.
   */
  fine?: boolean
  start?: number
  end?: number
}

const PLSQL_OBJECTS = new Set(['PROCEDURE', 'FUNCTION', 'PACKAGE', 'TRIGGER', 'TYPE', 'LIBRARY', 'JAVA'])
const CREATE_MODIFIERS = new Set([
  'OR',
  'REPLACE',
  'ALTER',
  'EDITIONABLE',
  'NONEDITIONABLE',
  'EDITIONING',
  'AND',
  'COMPILE',
  'RESOLVE',
  'NOFORCE',
  'FORCE',
  'TEMP',
  'TEMPORARY',
  'DEFINER',
  'SQL',
  'SECURITY',
  'INVOKER',
  'CONSTRAINT',
  'AGGREGATE',
  'IF',
  'NOT',
  'EXISTS'
])
const COMPOUND_OBJECTS = new Set(['PROCEDURE', 'PROC', 'FUNCTION', 'TRIGGER', 'EVENT'])
/** Words after BEGIN that mean a transaction, not a block. */
const BEGIN_NOT_BLOCK = new Set([
  'TRAN',
  'TRANSACTION',
  'WORK',
  'DISTRIBUTED',
  'DEFERRED',
  'IMMEDIATE',
  'EXCLUSIVE',
  'ISOLATION',
  'READ',
  'DIALOG',
  'CONVERSATION'
])
const END_NOT_BLOCK = new Set(['IF', 'LOOP', 'WHILE', 'REPEAT', 'FOR'])

const SQLPLUS_COMMAND =
  /^\s*(REM(ARK)?|PRO(MPT)?|SPO(OL)?|SET\s+(SERVEROUT(PUT)?|DEFINE|ECHO|FEEDBACK|TIMING|LINES(IZE)?|PAGES(IZE)?|VERIFY|HEAD(ING)?|TERMOUT|SQLBLANKLINES|TAB|TRIMSPOOL|TRIMOUT|LONG|AUTOCOMMIT|AUTOTRACE|SQLPROMPT|COLSEP|NUMWIDTH|WRAP|ARRAYSIZE|SCAN|ESCAPE)|COL(UMN)?|WHENEVER|SHO(W)?|CLEAR|BREAK|TTITLE|BTITLE|EXIT|QUIT|@@?)(\s|$|\S*$)/i
const SQLPLUS_EXEC = /^\s*EXEC(UTE)?\s+(.+?)\s*;?\s*$/i

interface Current {
  start: number
  end: number
  head: string[]
  depth: number
}

/** Oracle statements that are PL/SQL units: terminated by "/" on its own line, never by ";". */
function isPlsql(head: string[]): boolean {
  if (head[0] === 'DECLARE' || head[0] === 'BEGIN') return true
  if (head[0] !== 'CREATE') return false
  for (const w of head.slice(1)) {
    if (CREATE_MODIFIERS.has(w)) continue
    return PLSQL_OBJECTS.has(w)
  }
  return false
}

/** CREATE PROCEDURE/FUNCTION/TRIGGER/EVENT, whose BEGIN … END body contains semicolons. */
function isCompound(head: string[]): boolean {
  return head[0] === 'CREATE' && head.slice(1, 10).some((w) => COMPOUND_OBJECTS.has(w))
}

/** Splits a script into statements, the way the engine's own command-line tool would. */
export function splitStatements(src: string, engine: EngineId, opts: SplitOptions = {}): Statement[] {
  const from = opts.start ?? 0
  const to = opts.end ?? src.length
  const fine = Boolean(opts.fine)
  const lx = new Lexer(src, engine, from, to)
  const out: Statement[] = []
  let delimiter = ';'
  let cur: Current | null = null

  const finish = (): void => {
    if (cur && cur.end > cur.start) out.push({ text: src.slice(cur.start, cur.end), start: cur.start, end: cur.end })
    cur = null
  }

  /** Next significant token after the lexer position, without consuming it. */
  const peek = (): Token | null => {
    const save = lx.pos
    let t = lx.next()
    while (t && isTrivia(t)) t = lx.next()
    lx.pos = save
    return t
  }

  while (lx.pos < to) {
    if (lx.atLineStart()) {
      const line = lx.restOfLine()
      if (engine === 'oracle' && /^\s*\/\s*$/.test(line)) {
        finish()
        lx.skipLine()
        continue
      }
      if (engine === 'mssql' && /^\s*go(\s+\d+)?\s*(--.*)?$/i.test(line)) {
        finish()
        lx.skipLine()
        continue
      }
      if (engine === 'mysql') {
        const m = /^\s*delimiter\s+(\S+)/i.exec(line)
        if (m?.[1]) {
          finish()
          delimiter = m[1]
          lx.skipLine()
          continue
        }
      }
      if (engine === 'oracle' && !cur) {
        const lineStart = lx.pos + (/^\s*/.exec(line)?.[0].length ?? 0)
        const lineEnd = lx.pos + line.trimEnd().length
        const exec = SQLPLUS_EXEC.exec(line)
        if (exec?.[2] && !/^\s*EXECUTE\s+IMMEDIATE\b/i.test(line)) {
          out.push({ text: `BEGIN ${exec[2].replace(/;$/, '')}; END;`, start: lineStart, end: lineEnd })
          lx.skipLine()
          continue
        }
        if (SQLPLUS_COMMAND.test(line)) {
          out.push({ text: line.trim(), start: lineStart, end: lineEnd, skipped: 'SQL*Plus command' })
          lx.skipLine()
          continue
        }
      }
    }

    // MySQL client-side delimiter (DELIMITER //)
    if (delimiter !== ';' && src.startsWith(delimiter, lx.pos)) {
      finish()
      lx.pos += delimiter.length
      continue
    }

    const t = lx.next()
    if (!t) break

    if (isTrivia(t)) {
      // A blank line (a line holding only whitespace) ends a plain statement in fine mode.
      const blank = t.type === 'ws' && lx.atLineStart(t.start) && src[t.end - 1] === '\n'
      if (fine && blank && cur && cur.depth === 0 && !(engine === 'oracle' && isPlsql(cur.head))) {
        if (!isCompound(cur.head) || engine === 'mssql') finish()
      }
      continue
    }

    if (!cur) cur = { start: t.start, end: t.end, head: [], depth: 0 }
    const c: Current = cur
    c.end = t.end

    if (t.type === 'punct' && src[t.start] === ';' && delimiter === ';') {
      if (engine === 'oracle') {
        if (isPlsql(c.head)) continue
        c.end = t.start
        finish()
        continue
      }
      if (engine === 'mssql') {
        // In a script, ";" never ends a T-SQL batch; in fine mode it ends a statement outside BEGIN … END.
        if (!fine || c.depth > 0) continue
      } else if (c.depth > 0 && isCompound(c.head)) continue
      c.end = t.start
      finish()
      continue
    }

    if (t.type === 'word') {
      const w = upperWord(src, t)
      if (c.head.length < 12) c.head.push(w)
      if (engine === 'oracle') continue
      if (w === 'BEGIN') {
        const n = peek()
        const isTxn = !n || (n.type === 'punct' && src[n.start] === ';') || BEGIN_NOT_BLOCK.has(upperWord(src, n))
        if (!isTxn) c.depth++
      } else if (w === 'CASE') {
        c.depth++
      } else if (w === 'END') {
        const n = peek()
        const nw = upperWord(src, n ?? undefined)
        if (END_NOT_BLOCK.has(nw)) continue
        if (nw === 'CASE' && n) {
          // END CASE closes a CASE statement; consume CASE so it does not open a new level.
          lx.pos = n.end
          c.end = n.end
        }
        c.depth = Math.max(0, c.depth - 1)
      }
    }
  }
  finish()
  return out
}

const MSSQL_MODULE = /^\s*(CREATE|ALTER)\s+(OR\s+ALTER\s+)?(PROC|PROCEDURE|FUNCTION|TRIGGER|VIEW)\b/i

/** Picks the statement under, or on the same line as, the cursor. */
function pick(src: string, statements: Statement[], offset: number): Statement | undefined {
  let prev: Statement | undefined
  let next: Statement | undefined
  for (const s of statements) {
    if (s.start <= offset) prev = s
    else {
      next = s
      break
    }
  }
  if (prev && offset <= prev.end) return prev
  if (prev && !src.slice(prev.end, offset).includes('\n')) return prev
  if (next && !src.slice(offset, next.start).includes('\n')) return next
  return undefined
}

/**
 * The statement to run for "Execute statement" (Ctrl+Enter): delimited by ";", "/" or GO,
 * and also by blank lines outside PL/SQL and BEGIN … END blocks.
 */
export function statementAt(src: string, offset: number, engine: EngineId): Statement | undefined {
  if (engine !== 'mssql') return pick(src, splitStatements(src, engine, { fine: true }), offset)
  // SQL Server: a module definition or a batch that declares variables must run as one batch.
  const batch = pick(src, splitStatements(src, engine), offset)
  if (!batch) return undefined
  if (MSSQL_MODULE.test(batch.text) || /\bDECLARE\s+@/i.test(batch.text)) return batch
  return pick(src, splitStatements(src, engine, { fine: true, start: batch.start, end: batch.end }), offset) ?? batch
}
