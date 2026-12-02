import type { ColumnMeta, EditableResult, RowEdit } from '@shared/query'
import { parseEditKey, getAtPath, isKeyPath, editKey } from './doc-path'
import { cellText } from './grid-text'

export { editKey } from './doc-path'

/** Did the user actually change the value? Compares the editor's output (a typed string, or `null`
 *  from the ∅ button) against what `EditingCell` SEEDS for the original value — `''` for a
 *  null/undefined cell, else `cellText(original)`. So opening a field and pressing Enter without
 *  typing, or editing a value back to its original, is a no-op rather than a staged "change". */
export function editChangesValue(editorValue: unknown, original: unknown): boolean {
  const nullish = (v: unknown): boolean => v === null || v === undefined
  if (nullish(editorValue)) return !nullish(original) // ∅ button: a change only if it wasn't already null
  const seeded = nullish(original) ? '' : cellText(original)
  return editorValue !== seeded
}

/** Whether a result column can be edited: the result maps to one table, the connection isn't
 *  read-only, the column comes from a real table column (not an expression/join), and it isn't a
 *  key column — we never edit the PK / `_id`. Shared by the grid and the row inspector so they
 *  agree on which fields are editable. */
export function columnEditable(
  editable: EditableResult | null | undefined,
  readOnly: boolean | undefined,
  colIndex: number
): boolean {
  if (readOnly || !editable) return false
  const src = editable.columnSources[colIndex]
  return src !== null && !editable.keyColumns.includes(src)
}

/** The staged-edit key for a top-level column edit (`row<SEP>columnName`), or null when the column
 *  has no editable source. Keyed by field path so the grid, the tree and the inspector share one
 *  staged change per field. */
export function columnEditKey(
  editable: EditableResult | null | undefined,
  rowIndex: number,
  colIndex: number
): string | null {
  const path = editable?.columnSources[colIndex]
  return path ? editKey(rowIndex, path) : null
}

/** Turn the staged edits (keyed `row<SEP>fieldPath`) into per-row edits. The set is keyed
 *  by field path — a flat column name for SQL/top-level, a dotted path for nested Mongo
 *  (`address.city`, `tags.0`). Each row's key columns are read from its cells; edits on a
 *  key column are ignored. */
export function buildRowEdits(
  dirty: Record<string, unknown>,
  rows: unknown[][],
  editable: EditableResult
): RowEdit[] {
  const byRow = new Map<number, RowEdit>()
  for (const [k, value] of Object.entries(dirty)) {
    const { rowIndex, path } = parseEditKey(k)
    if (isKeyPath(path, editable.keyColumns)) continue // never edit a key column
    let edit = byRow.get(rowIndex)
    if (!edit) {
      const key: Record<string, unknown> = {}
      for (const kc of editable.keyColumns) key[kc] = rows[rowIndex][editable.columnSources.indexOf(kc)]
      edit = { key, set: {} }
      byRow.set(rowIndex, edit)
    }
    edit.set[path] = value
  }
  return [...byRow.values()]
}

/** A row staged for insertion. `values` holds only the columns the user has set (by source
 *  column name); the rest are left to the table's defaults. */
export interface NewRow {
  id: number
  values: Record<string, unknown>
}

/** The key (WHERE) of one result row, read from its key cells. */
export function rowKey(row: unknown[], editable: EditableResult): Record<string, unknown> {
  const key: Record<string, unknown> = {}
  for (const kc of editable.keyColumns) key[kc] = row[editable.columnSources.indexOf(kc)]
  return key
}

/** Keys of the rows staged for deletion (indexes with no loaded row are skipped). */
export function buildRowDeletes(deleted: number[], rows: unknown[][], editable: EditableResult): Record<string, unknown>[] {
  return deleted.filter((i) => rows[i]).map((i) => rowKey(rows[i], editable))
}

/** The values a copy of this row starts with: every real column except the key, which the
 *  database assigns (or the user fills in). A Mongo document is copied whole, so fields the
 *  table view doesn't show a column for travel with it. */
export function duplicateValues(
  row: unknown[],
  document: Record<string, unknown> | undefined,
  editable: EditableResult
): Record<string, unknown> {
  const values: Record<string, unknown> = {}
  if (document) {
    for (const [k, v] of Object.entries(document)) if (!editable.keyColumns.includes(k)) values[k] = v
    return values
  }
  editable.columnSources.forEach((src, i) => {
    if (src === null || editable.keyColumns.includes(src) || row[i] === undefined) return
    values[src] = row[i]
  })
  return values
}

/** Drop staged cell edits that belong to rows staged for deletion — the delete wins. */
export function editsOutsideRows(dirty: Record<string, unknown>, deleted: number[]): Record<string, unknown> {
  if (deleted.length === 0) return dirty
  const gone = new Set(deleted)
  return Object.fromEntries(Object.entries(dirty).filter(([k]) => !gone.has(parseEditKey(k).rowIndex)))
}

/** How many separate changes are staged: edited cells (outside deleted rows), new rows and
 *  deleted rows. */
export function pendingChangeCount(dirty: Record<string, unknown>, newRows: NewRow[], deleted: number[]): number {
  return Object.keys(editsOutsideRows(dirty, deleted)).length + newRows.length + deleted.length
}

/** A single staged change, for the commit-confirmation review list. */
export interface EditChange {
  /** Display name of the edited table (schema-qualified when there's a schema). */
  table: string
  /** Primary-key / _id values identifying the row. */
  key: Record<string, unknown>
  /** Edited field path (column name, or dotted path for nested Mongo). */
  column: string
  oldValue: unknown
  newValue: unknown
}

/** Describe the staged edits as a reviewable list (one entry per edited field), ordered by
 *  row then path. The old value comes from the result row for a top-level column, else from
 *  the document at the dotted path (Mongo nested). Key-column edits are skipped. */
export function describeEdits(
  dirty: Record<string, unknown>,
  columns: ColumnMeta[],
  rows: unknown[][],
  documents: Record<string, unknown>[] | null,
  editable: EditableResult
): EditChange[] {
  const table = editable.table.schema ? `${editable.table.schema}.${editable.table.name}` : editable.table.name
  const out: (EditChange & { rowIndex: number })[] = []
  for (const [k, newValue] of Object.entries(dirty)) {
    const { rowIndex, path } = parseEditKey(k)
    if (isKeyPath(path, editable.keyColumns)) continue
    const row = rows[rowIndex]
    if (!row) continue
    const key: Record<string, unknown> = {}
    for (const kc of editable.keyColumns) key[kc] = row[editable.columnSources.indexOf(kc)]
    const colIndex = columns.findIndex((c) => c.name === path)
    const oldValue = colIndex >= 0 ? row[colIndex] : getAtPath(documents?.[rowIndex], path)
    out.push({ table, key, column: path, oldValue, newValue, rowIndex })
  }
  out.sort((a, b) => a.rowIndex - b.rowIndex || a.column.localeCompare(b.column))
  return out.map(({ rowIndex: _rowIndex, ...c }) => c)
}
