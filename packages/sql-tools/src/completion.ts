import type { EngineId } from '@meridian/core'
import { identText, isTrivia, tokenize, upperWord, type Token } from './lexer'

export interface IdentifierChain {
  /** Qualifiers before the identifier being typed: `sales.orders.` gives ["sales", "orders"]. */
  qualifiers: string[]
  /** The partial identifier being typed. */
  prefix: string
  /** Offset where the partial identifier starts (the range to replace). */
  prefixStart: number
}

const IDENT_PART = String.raw`(?:"(?:[^"]|"")*"|\x60(?:[^\x60]|\x60\x60)*\x60|\[(?:[^\]]|\]\])*\]|[\p{L}_][\p{L}\p{N}_$#]*)`

/** Reads the dotted identifier chain that ends at `offset`, e.g. for `SELECT o.na|`. */
export function identifierChainAt(text: string, offset: number): IdentifierChain {
  const before = text.slice(Math.max(0, offset - 500), offset)
  const prefixMatch = /[\p{L}\p{N}_$#]*$/u.exec(before)
  const prefix = prefixMatch?.[0] ?? ''
  const head = before.slice(0, before.length - prefix.length)
  const chain = new RegExp(String.raw`(?:${IDENT_PART}\s*\.\s*)+$`, 'u').exec(head)
  const qualifiers: string[] = []
  if (chain) {
    const part = new RegExp(IDENT_PART, 'gu')
    for (const m of chain[0].matchAll(part)) qualifiers.push(unquote(m[0]))
  }
  return { qualifiers, prefix, prefixStart: offset - prefix.length }
}

function unquote(s: string): string {
  const q = s[0]
  if (q === '"' || q === '`') return s.slice(1, -1).replaceAll(q + q, q)
  if (q === '[') return s.slice(1, -1).replaceAll(']]', ']')
  return s
}

export interface TableRef {
  schema?: string
  name: string
  alias?: string
}

/** Words that can follow a table reference and are therefore never its alias. */
const NOT_ALIAS = new Set([
  'WHERE',
  'JOIN',
  'INNER',
  'LEFT',
  'RIGHT',
  'FULL',
  'OUTER',
  'CROSS',
  'NATURAL',
  'ON',
  'USING',
  'GROUP',
  'ORDER',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'FETCH',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'MINUS',
  'WINDOW',
  'SET',
  'VALUES',
  'SELECT',
  'RETURNING',
  'FOR',
  'CONNECT',
  'START',
  'PIVOT',
  'UNPIVOT',
  'WITH',
  'AS',
  'OUTPUT',
  'DEFAULT',
  'LATERAL',
  'APPLY',
  'OPTION',
  'PARTITION',
  'TABLESAMPLE',
  'QUALIFY',
  'MODEL',
  'SAMPLE',
  'STRAIGHT_JOIN',
  'FORCE',
  'IGNORE',
  'USE'
])
const TABLE_KEYWORDS = new Set(['FROM', 'JOIN', 'UPDATE', 'INTO', 'APPLY', 'STRAIGHT_JOIN'])

/** Table references in a statement (FROM, JOIN, UPDATE, INSERT INTO), with their aliases. */
export function tableRefs(sql: string, engine: EngineId): TableRef[] {
  const toks = tokenize(sql, engine).filter((t) => !isTrivia(t))
  const refs: TableRef[] = []
  const text = (t: Token | undefined): string => (t ? sql.slice(t.start, t.end) : '')
  const isIdent = (t: Token | undefined): boolean =>
    Boolean(t && (t.type === 'qid' || (t.type === 'word' && !NOT_ALIAS.has(upperWord(sql, t)))))

  let i = 0
  const readRef = (keyword = 'FROM'): boolean => {
    const first = toks[i]
    if (!first || !(first.type === 'word' || first.type === 'qid')) return false
    const parts = [identText(sql, first)]
    i++
    while (text(toks[i]) === '.' && (toks[i + 1]?.type === 'word' || toks[i + 1]?.type === 'qid')) {
      parts.push(identText(sql, toks[i + 1] as Token))
      i += 2
    }
    // A function call (table function) is not a table; INSERT INTO t (a, b) is.
    if (text(toks[i]) === '(' && keyword !== 'INTO') return false
    const name = parts[parts.length - 1] as string
    const schema = parts.length > 1 ? parts[parts.length - 2] : undefined
    let alias: string | undefined
    if (upperWord(sql, toks[i]) === 'AS') i++
    if (isIdent(toks[i])) {
      alias = identText(sql, toks[i] as Token)
      i++
    }
    refs.push({ schema, name, alias })
    return true
  }

  // Parenthesis depths at which a FROM clause is open, so "FROM a JOIN b ON …, c" also finds c.
  const fromAt = new Set<number>()
  let depth = 0
  while (i < toks.length) {
    const t = toks[i]
    const w = upperWord(sql, t)
    const p = t?.type === 'punct' ? text(t) : ''
    i++
    if (p === '(') depth++
    else if (p === ')') {
      fromAt.delete(depth)
      depth = Math.max(0, depth - 1)
    } else if (p === ';') fromAt.clear()
    else if (p === ',' && fromAt.has(depth)) readRef()
    else if (FROM_ENDS.has(w)) fromAt.delete(depth)
    else if (TABLE_KEYWORDS.has(w)) {
      if (w === 'FROM') fromAt.add(depth)
      readRef(w)
    }
  }
  return refs
}

const FROM_ENDS = new Set([
  'WHERE',
  'GROUP',
  'ORDER',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'FETCH',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'MINUS',
  'WINDOW',
  'RETURNING',
  'FOR',
  'SELECT',
  'CONNECT',
  'START',
  'QUALIFY'
])

/** Case-insensitive identifier comparison, as most engines resolve unquoted names. */
export function sameIdent(a: string, b: string): boolean {
  return a.localeCompare(b, undefined, { sensitivity: 'accent' }) === 0
}
