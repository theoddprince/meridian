import type { EngineId } from '@meridian/core'

/**
 * A small, engine-aware SQL lexer. It does not parse SQL; it only knows enough to tell
 * code from strings, quoted identifiers and comments, so that statement splitting,
 * bind-variable detection and completion never look inside a string or a comment.
 */
export type TokenType =
  | 'word' // keyword or unquoted identifier
  | 'qid' // quoted identifier: "x", `x`, [x]
  | 'str' // string literal, including dollar-quoted and Oracle q'[...]'
  | 'comment'
  | 'ws' // whitespace; never spans a line break: a newline ends the token
  | 'num'
  | 'bind' // :name, :1, $1, ?, @name (meaning depends on the engine)
  | 'punct'

export interface Token {
  type: TokenType
  start: number
  end: number
}

const isWordStart = (c: string): boolean => /[A-Za-z_\u0080-￿]/.test(c)
const isWordPart = (c: string): boolean => /[\w$#\u0080-￿]/.test(c)

export class Lexer {
  pos: number

  constructor(
    readonly src: string,
    readonly engine: EngineId,
    start = 0,
    readonly end = src.length
  ) {
    this.pos = start
  }

  /** True when `pos` is at the start of a line. */
  atLineStart(pos = this.pos): boolean {
    return pos === 0 || this.src[pos - 1] === '\n'
  }

  /** The rest of the current line from `pos`, without the line break. */
  restOfLine(pos = this.pos): string {
    const nl = this.src.indexOf('\n', pos)
    return this.src.slice(pos, nl < 0 || nl > this.end ? this.end : nl).replace(/\r$/, '')
  }

  /** Moves past the end of the current line, including its line break. */
  skipLine(): void {
    const nl = this.src.indexOf('\n', this.pos)
    this.pos = nl < 0 || nl >= this.end ? this.end : nl + 1
  }

  next(): Token | null {
    const { src, engine } = this
    const start = this.pos
    if (start >= this.end) return null
    const c = src[start] as string
    const c2 = src[start + 1] ?? ''
    const tok = (type: TokenType, end: number): Token => {
      this.pos = Math.min(end, this.end)
      return { type, start, end: this.pos }
    }

    // Whitespace, split at line breaks so line-oriented commands (/, GO, DELIMITER) are easy to find.
    if (c === '\n') return tok('ws', start + 1)
    if (/\s/.test(c)) {
      let i = start + 1
      while (i < this.end && src[i] !== '\n' && /\s/.test(src[i] as string)) i++
      if (src[i] === '\n') i++
      return tok('ws', i)
    }

    // Comments
    if ((c === '-' && c2 === '-') || (c === '#' && engine === 'mysql')) {
      const nl = src.indexOf('\n', start)
      return tok('comment', nl < 0 ? this.end : nl)
    }
    if (c === '/' && c2 === '*') {
      // PostgreSQL block comments nest.
      let depth = 1
      let i = start + 2
      while (i < this.end && depth > 0) {
        if (src[i] === '*' && src[i + 1] === '/') {
          depth--
          i += 2
        } else if (engine === 'postgres' && src[i] === '/' && src[i + 1] === '*') {
          depth++
          i += 2
        } else i++
      }
      return tok('comment', i)
    }

    // Strings
    if (c === "'") return tok('str', this.quoted(start, "'", engine === 'mysql'))
    if ((c === 'E' || c === 'e') && c2 === "'" && engine === 'postgres') {
      return tok('str', this.quoted(start + 1, "'", true))
    }
    if ((c === 'N' || c === 'n') && c2 === "'") return tok('str', this.quoted(start + 1, "'", engine === 'mysql'))
    if (engine === 'oracle') {
      const q = /^[Nn]?[Qq]'/.exec(src.slice(start, start + 3))
      if (q) {
        const open = src[start + q[0].length]
        if (open) {
          const close = { '[': ']', '(': ')', '{': '}', '<': '>' }[open] ?? open
          const endIdx = src.indexOf(close + "'", start + q[0].length + 1)
          return tok('str', endIdx < 0 ? this.end : endIdx + 2)
        }
      }
    }
    if (c === '$' && engine === 'postgres') {
      const m = /^\$([A-Za-z_][\w]*)?\$/.exec(src.slice(start, start + 64))
      if (m) {
        const endIdx = src.indexOf(m[0], start + m[0].length)
        return tok('str', endIdx < 0 ? this.end : endIdx + m[0].length)
      }
    }

    // Quoted identifiers (MySQL treats "..." as a string by default; both are skipped the same way).
    if (c === '"') return tok(engine === 'mysql' ? 'str' : 'qid', this.quoted(start, '"', engine === 'mysql'))
    if (c === '`' && (engine === 'mysql' || engine === 'sqlite')) return tok('qid', this.quoted(start, '`', false))
    if (c === '[' && (engine === 'mssql' || engine === 'sqlite')) return tok('qid', this.quoted(start, ']', false))

    // Bind variables and parameters
    if (c === ':' && c2 === ':') return tok('punct', start + 2) // PostgreSQL cast
    if (c === ':' && c2 === '=') return tok('punct', start + 2) // PL/SQL assignment
    if (c === ':' && (engine === 'oracle' || engine === 'sqlite') && (isWordStart(c2) || /\d/.test(c2))) {
      return tok('bind', this.wordEnd(start + 2))
    }
    if (c === '$' && /\d/.test(c2) && engine === 'postgres') return tok('bind', this.digitsEnd(start + 1))
    if (c === '$' && isWordStart(c2) && engine === 'sqlite') return tok('bind', this.wordEnd(start + 2))
    if (c === '?' && (engine === 'mysql' || engine === 'sqlite')) {
      return tok('bind', /\d/.test(c2) && engine === 'sqlite' ? this.digitsEnd(start + 1) : start + 1)
    }
    if (c === '@' && (engine === 'mssql' || engine === 'sqlite')) {
      if (c2 === '@') return tok('word', this.wordEnd(start + 2)) // @@ROWCOUNT etc.
      if (isWordStart(c2)) return tok('bind', this.wordEnd(start + 2))
    }

    // Words, numbers, punctuation
    if (isWordStart(c) || (engine === 'mssql' && c === '#' && isWordStart(c2))) {
      return tok('word', this.wordEnd(start + 1))
    }
    if (/\d/.test(c) || (c === '.' && /\d/.test(c2))) {
      const m = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(start, start + 64))
      return tok('num', start + (m?.[0].length ?? 1))
    }
    return tok('punct', start + 1)
  }

  private quoted(start: number, close: string, backslash: boolean): number {
    const { src } = this
    let i = start + 1
    while (i < this.end) {
      const ch = src[i]
      if (backslash && ch === '\\') i += 2
      else if (ch === close) {
        if (src[i + 1] === close) i += 2
        else return i + 1
      } else i++
    }
    return this.end
  }

  private wordEnd(i: number): number {
    while (i < this.end && isWordPart(this.src[i] as string)) i++
    return i
  }

  private digitsEnd(i: number): number {
    while (i < this.end && /\d/.test(this.src[i] as string)) i++
    return i
  }
}

export function tokenize(src: string, engine: EngineId, start = 0, end = src.length): Token[] {
  const lx = new Lexer(src, engine, start, end)
  const out: Token[] = []
  for (let t = lx.next(); t; t = lx.next()) out.push(t)
  return out
}

/** True for tokens that carry no meaning for statement structure. */
export const isTrivia = (t: Token): boolean => t.type === 'ws' || t.type === 'comment'

export function upperWord(src: string, t: Token | undefined): string {
  return t && t.type === 'word' ? src.slice(t.start, t.end).toUpperCase() : ''
}

/** The text of an identifier token without its quotes. */
export function identText(src: string, t: Token): string {
  const raw = src.slice(t.start, t.end)
  if (t.type !== 'qid') return raw
  const q = raw[0] === '[' ? ']' : (raw[0] as string)
  return raw.slice(1, -1).replaceAll(q + q, q)
}
