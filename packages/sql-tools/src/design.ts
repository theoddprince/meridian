import {
  columnSql,
  createTableSql,
  qualifiedName,
  quoteIdent,
  type ColumnDef,
  type EngineId,
  type TableDesign
} from '@meridian/core'

/** A column in the designer. `original` is its name in the existing table; absent for a new column. */
export interface DesignColumn extends ColumnDef {
  id: string
  original?: string
}

export interface TableDraft {
  schema: string
  name: string
  columns: DesignColumn[]
  primaryKeyName?: string
}

export interface DesignScript {
  statements: string[]
  /** Reasons the script cannot be run as designed; Apply stays disabled while there are any. */
  problems: string[]
}

const norm = (s: string | null | undefined): string => (s ?? '').trim().replace(/\s+/g, ' ').toUpperCase()
const sameDefault = (a: string | null | undefined, b: string | null | undefined): boolean =>
  (a ?? '').trim() === (b ?? '').trim()

function validate(draft: TableDraft): string[] {
  const problems: string[] = []
  if (!draft.name.trim()) problems.push('The table needs a name.')
  if (!draft.columns.length) problems.push('The table needs at least one column.')
  const seen = new Set<string>()
  draft.columns.forEach((c, i) => {
    const label = c.name.trim() || `Column ${i + 1}`
    if (!c.name.trim()) problems.push(`Column ${i + 1} needs a name.`)
    if (!c.dataType.trim() && !(c.generated && c.defaultValue)) problems.push(`${label} needs a data type.`)
    const k = c.name.trim().toLowerCase()
    if (k && seen.has(k)) problems.push(`There are two columns named ${c.name.trim()}.`)
    seen.add(k)
  })
  return problems
}

/** CREATE TABLE for a new table. */
export function createScript(engine: EngineId, draft: TableDraft): DesignScript {
  const problems = validate(draft)
  if (problems.length) return { statements: [], problems }
  const design: TableDesign = {
    schema: draft.schema,
    name: draft.name.trim(),
    columns: draft.columns.map((c) => ({ ...c, name: c.name.trim() })),
    primaryKeyName: draft.primaryKeyName
  }
  return { statements: createTableSql(engine, design), problems }
}

/** SQL Server keeps column defaults as named constraints; this drops the column's one, whatever its name. */
function mssqlDropDefault(table: string, column: string): string {
  const lit = (s: string): string => `N'${s.replaceAll("'", "''")}'`
  return (
    `DECLARE @df sysname = (SELECT dc.name FROM sys.default_constraints dc\n` +
    `  JOIN sys.columns c ON c.object_id = dc.parent_object_id AND c.column_id = dc.parent_column_id\n` +
    `  WHERE dc.parent_object_id = OBJECT_ID(${lit(table)}) AND c.name = ${lit(column)});\n` +
    `IF @df IS NOT NULL EXEC(N'ALTER TABLE ${table.replaceAll("'", "''")} DROP CONSTRAINT [' + REPLACE(@df, ']', ']]') + N']')`
  )
}

/**
 * ALTER statements that turn `before` into `draft`, in an order that keeps each step valid:
 * drop the primary key, drop columns, rename, modify, add columns, add the primary key, rename the table.
 */
export function alterScript(engine: EngineId, before: TableDesign, draft: TableDraft): DesignScript {
  const problems = validate(draft)
  if (problems.length) return { statements: [], problems }
  const q = (n: string): string => quoteIdent(n, engine)
  const T = qualifiedName(engine, before.schema, before.name)
  const out: string[] = []
  const alter = (clause: string): void => void out.push(`ALTER TABLE ${T} ${clause}`)
  const cols = draft.columns.map((c) => ({ ...c, name: c.name.trim() }))
  const byName = new Map(before.columns.map((c) => [c.name, c]))
  const kept = new Set(cols.map((c) => c.original).filter((x): x is string => Boolean(x)))
  const dropped = before.columns.filter((c) => !kept.has(c.name))

  const pkBefore = before.columns.filter((c) => c.primaryKey).map((c) => c.name)
  const pkAfter = cols.filter((c) => c.primaryKey)
  // The key changes when its columns change, but a mere rename of a key column keeps it.
  const pkChanged =
    pkBefore.length !== pkAfter.length || pkAfter.some((c, i) => !c.original || c.original !== pkBefore[i])

  if (engine === 'sqlite') {
    for (const c of cols) {
      const b = c.original ? byName.get(c.original) : undefined
      if (!b) continue
      if (
        norm(b.dataType) !== norm(c.dataType) ||
        b.nullable !== c.nullable ||
        !sameDefault(b.defaultValue, c.defaultValue) ||
        Boolean(b.identity) !== Boolean(c.identity)
      ) {
        problems.push(
          `SQLite cannot change the type, nullability or default of ${b.name} in place. Create a new table and copy the data instead.`
        )
      }
    }
    if (pkChanged) problems.push('SQLite cannot change the primary key of an existing table.')
  }
  for (const c of cols) {
    const b = c.original ? byName.get(c.original) : undefined
    if (b && Boolean(b.identity) !== Boolean(c.identity) && engine !== 'mysql') {
      problems.push(`Turning identity on or off for ${b.name} is not supported here; recreate the column instead.`)
    }
    if (b && b.generated && (norm(b.dataType) !== norm(c.dataType) || !sameDefault(b.defaultValue, c.defaultValue))) {
      problems.push(`${b.name} is a computed column; drop it and add a new one to change its expression.`)
    }
  }
  if (problems.length) return { statements: [], problems }

  // 1. Primary key.
  if (pkChanged && pkBefore.length) {
    if (engine === 'mysql') alter('DROP PRIMARY KEY')
    else if (before.primaryKeyName) alter(`DROP CONSTRAINT ${q(before.primaryKeyName)}`)
    else if (engine === 'oracle') alter('DROP PRIMARY KEY')
    else return { statements: [], problems: ['The primary key has no name, so it cannot be dropped here.'] }
  }

  // 2. Dropped columns.
  for (const c of dropped) {
    if (engine === 'mssql' && c.defaultValue) out.push(mssqlDropDefault(T, c.name))
    alter(`DROP COLUMN ${q(c.name)}`)
  }

  // 3–4. Renamed and changed columns.
  for (const c of cols) {
    const b = c.original ? byName.get(c.original) : undefined
    if (!b) continue
    const renamed = b.name !== c.name
    const typeChanged = norm(b.dataType) !== norm(c.dataType)
    const nullChanged = b.nullable !== c.nullable
    const defaultChanged = !sameDefault(b.defaultValue, c.defaultValue)
    const identityChanged = Boolean(b.identity) !== Boolean(c.identity)
    const changed = typeChanged || nullChanged || defaultChanged || identityChanged
    if (engine === 'mysql') {
      // MySQL restates the whole column; CHANGE also renames, and works on every MySQL and MariaDB version.
      if (renamed) alter(`CHANGE COLUMN ${q(b.name)} ${columnSql(engine, c)}`)
      else if (changed) alter(`MODIFY COLUMN ${columnSql(engine, c)}`)
      continue
    }
    if (renamed) {
      if (engine === 'mssql') {
        const lit = (s: string): string => `N'${s.replaceAll("'", "''")}'`
        out.push(`EXEC sp_rename ${lit(`${T}.${q(b.name)}`)}, ${lit(c.name)}, N'COLUMN'`)
      } else alter(`RENAME COLUMN ${q(b.name)} TO ${q(c.name)}`)
    }
    if (!changed) continue
    const col = q(c.name)
    const expr = c.defaultValue?.trim()
    switch (engine) {
      case 'postgres':
        if (typeChanged) alter(`ALTER COLUMN ${col} TYPE ${c.dataType.trim()} USING ${col}::${c.dataType.trim()}`)
        if (nullChanged) alter(`ALTER COLUMN ${col} ${c.nullable ? 'DROP' : 'SET'} NOT NULL`)
        if (defaultChanged) alter(expr ? `ALTER COLUMN ${col} SET DEFAULT ${expr}` : `ALTER COLUMN ${col} DROP DEFAULT`)
        break
      case 'oracle': {
        const parts = [col]
        if (typeChanged) parts.push(c.dataType.trim())
        if (defaultChanged) parts.push(`DEFAULT ${expr || 'NULL'}`)
        if (nullChanged) parts.push(c.nullable ? 'NULL' : 'NOT NULL')
        alter(`MODIFY (${parts.join(' ')})`)
        break
      }
      case 'mssql':
        if (typeChanged || nullChanged) {
          alter(`ALTER COLUMN ${col} ${c.dataType.trim()} ${c.nullable ? 'NULL' : 'NOT NULL'}`)
        }
        if (defaultChanged) {
          if (b.defaultValue) out.push(mssqlDropDefault(T, c.name))
          if (expr) alter(`ADD DEFAULT ${expr} FOR ${col}`)
        }
        break
    }
  }

  // 5. New columns.
  for (const c of cols) {
    if (c.original && byName.has(c.original)) continue
    const def = columnSql(engine, c)
    if (engine === 'oracle') alter(`ADD (${def})`)
    else if (engine === 'mssql') alter(`ADD ${def}`)
    else alter(`ADD COLUMN ${def}`)
  }

  // 6. New primary key.
  if (pkChanged && pkAfter.length) {
    const name = draft.primaryKeyName || (engine === 'mysql' ? '' : before.primaryKeyName)
    const named = name && engine !== 'mysql' ? `CONSTRAINT ${q(name)} ` : ''
    alter(`ADD ${named}PRIMARY KEY (${pkAfter.map((c) => q(c.name)).join(', ')})`)
  }

  // 7. Table name, last, so every statement above can use the old one.
  const newName = draft.name.trim()
  if (newName !== before.name) {
    if (engine === 'mysql') out.push(`RENAME TABLE ${T} TO ${qualifiedName(engine, before.schema, newName)}`)
    else if (engine === 'mssql') {
      out.push(`EXEC sp_rename N'${T.replaceAll("'", "''")}', N'${newName.replaceAll("'", "''")}'`)
    } else alter(`RENAME TO ${q(newName)}`)
  }
  return { statements: out, problems }
}
