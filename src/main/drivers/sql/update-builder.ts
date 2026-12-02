import type { RowEdit } from '../../../shared/query'

export type SqlDialect = 'postgres' | 'mysql'

interface BuiltUpdate {
  sql: string
  params: unknown[]
}

function quoteIdent(dialect: SqlDialect, ident: string): string {
  if (dialect === 'postgres') return `"${ident.replace(/"/g, '""')}"`
  return `\`${ident.replace(/`/g, '``')}\``
}

function qualified(dialect: SqlDialect, table: { schema: string | null; name: string }): string {
  const name = quoteIdent(dialect, table.name)
  return table.schema ? `${quoteIdent(dialect, table.schema)}.${name}` : name
}

/** Build a single parameterized UPDATE for one row. Placeholders are $n (postgres) or
 *  ? (mysql); a null key value becomes `IS NULL` (no param); a null SET value is bound
 *  as a parameter. Throws when there are no SET columns or no key columns. */
export function buildUpdate(
  dialect: SqlDialect,
  table: { schema: string | null; name: string },
  edit: RowEdit
): BuiltUpdate {
  const setCols = Object.keys(edit.set)
  const keyCols = Object.keys(edit.key)
  if (setCols.length === 0) throw new Error('buildUpdate: no columns to set')
  if (keyCols.length === 0) throw new Error('buildUpdate: no key columns to match')

  const params: unknown[] = []
  const ph = (): string => (dialect === 'postgres' ? `$${params.length}` : '?')

  const setSql = setCols
    .map((c) => {
      params.push(edit.set[c])
      return `${quoteIdent(dialect, c)} = ${ph()}`
    })
    .join(', ')

  const whereSql = keyCols
    .map((c) => {
      const v = edit.key[c]
      if (v === null || v === undefined) return `${quoteIdent(dialect, c)} IS NULL`
      params.push(v)
      return `${quoteIdent(dialect, c)} = ${ph()}`
    })
    .join(' AND ')

  return { sql: `UPDATE ${qualified(dialect, table)} SET ${setSql} WHERE ${whereSql}`, params }
}

/** A value as the driver should bind it. mysql2 expands a plain object into `key = value`
 *  pairs, so a JSON column's object/array (as a duplicated row carries it) goes as JSON text. */
function bindable(dialect: SqlDialect, v: unknown): unknown {
  if (dialect !== 'mysql' || v === null || typeof v !== 'object') return v
  if (v instanceof Date || Buffer.isBuffer(v)) return v
  return JSON.stringify(v)
}

/** Build a parameterized INSERT for one new row. Only the given columns are named, so the
 *  rest take their defaults; with none given the row is all defaults. */
export function buildInsert(
  dialect: SqlDialect,
  table: { schema: string | null; name: string },
  values: Record<string, unknown>
): BuiltUpdate {
  const cols = Object.keys(values)
  const target = qualified(dialect, table)
  if (cols.length === 0) {
    return { sql: dialect === 'postgres' ? `INSERT INTO ${target} DEFAULT VALUES` : `INSERT INTO ${target} () VALUES ()`, params: [] }
  }
  const params = cols.map((c) => bindable(dialect, values[c]))
  const marks = cols.map((_, i) => (dialect === 'postgres' ? `$${i + 1}` : '?')).join(', ')
  return { sql: `INSERT INTO ${target} (${cols.map((c) => quoteIdent(dialect, c)).join(', ')}) VALUES (${marks})`, params }
}

/** Build a parameterized DELETE for the row with this key. A null key value becomes
 *  `IS NULL`. Throws without key columns — a DELETE must never run unqualified. */
export function buildDelete(
  dialect: SqlDialect,
  table: { schema: string | null; name: string },
  key: Record<string, unknown>
): BuiltUpdate {
  const keyCols = Object.keys(key)
  if (keyCols.length === 0) throw new Error('buildDelete: no key columns to match')
  const params: unknown[] = []
  const whereSql = keyCols
    .map((c) => {
      const v = key[c]
      if (v === null || v === undefined) return `${quoteIdent(dialect, c)} IS NULL`
      params.push(v)
      return `${quoteIdent(dialect, c)} = ${dialect === 'postgres' ? `$${params.length}` : '?'}`
    })
    .join(' AND ')
  return { sql: `DELETE FROM ${qualified(dialect, table)} WHERE ${whereSql}`, params }
}
