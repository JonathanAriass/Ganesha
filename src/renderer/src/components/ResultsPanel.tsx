import { useCallback, useEffect, useMemo, useState } from 'react'
import { useAppStore, type QueryTabData } from '../state/store'
import { filterKey, buildColumnFilters, type FilterQuery } from '@shared/query'
import { unwrap } from '../lib/result'
import { useConnections } from '../lib/hooks'
import ResultsGrid from './ResultsGrid'
import ScriptResults from './ScriptResults'
import DocumentView from './DocumentView'
import { toCsv, toJsonText, toJsonObjects, download } from '../lib/export'
import { dateColumnKind, type SqlDialect } from '../lib/date-format'
import { mod } from '../lib/platform'
import { Icon } from './icons'
import { truncationLabel, affectedRowsLabel } from '../lib/result-label'
import { duplicateValues, pendingChangeCount } from '../lib/edit-staging'

const NO_PICK: ReadonlySet<string> = new Set()

interface Props {
  tab: QueryTabData
}

type View = 'table' | 'documents'

export default function ResultsPanel({ tab }: Props): JSX.Element {
  const hasDocuments = tab.result?.documents != null
  // Only the explicit user choice is state; the panel mounts before any result
  // exists, so the default must be derived at render time once one arrives.
  const [userView, setUserView] = useState<View | null>(null)
  const [showFilterRow, setShowFilterRow] = useState(false) // per-column filter row visibility
  const filter = tab.filter // store-owned so main-side filtering + paging coordinate
  const mode = tab.filterMode // case / whole-word / regex toggles
  const columnFilters = tab.columnFilters
  const columns = buildColumnFilters(columnFilters) // per-column constraints (parsed)
  const active = filter !== '' || columns.length > 0 // is any filter in effect?
  const view: View = userView ?? (hasDocuments ? 'documents' : 'table')
  const { data: connections = [] } = useConnections()
  const connection = connections.find((c) => c.id === tab.connectionId)
  const openTableInfoTab = useAppStore((s) => s.openTableInfoTab)
  const pendingEdits = pendingChangeCount(tab.edits, tab.newRows, tab.deletedRows)
  const rowChanges = tab.newRows.length + tab.deletedRows.length
  // Rows picked in the grid's gutter (`r<original index>` / `n<new row id>`), to delete or
  // duplicate. Held with the result it belongs to, so a new run drops it without an effect.
  const [picked, setPicked] = useState<{ key: string | null; ids: ReadonlySet<string> }>({ key: null, ids: NO_PICK })
  // Ids of rows that no longer exist (a removed new row) fall out here.
  const selection = useMemo(() => {
    if (picked.key !== tab.resultQueryId) return NO_PICK
    const live = [...picked.ids].filter((id) => id[0] === 'r' || tab.newRows.some((r) => `n${r.id}` === id))
    return live.length === picked.ids.size ? picked.ids : new Set(live)
  }, [picked, tab.resultQueryId, tab.newRows])
  const select = useCallback((ids: Set<string>) => setPicked({ key: tab.resultQueryId, ids }), [tab.resultQueryId])

  // Scroll load-more: page the ACTIVE view — the filtered matches when a filter is on, else the raw
  // result. Reads LIVE tab state (getState) so the callback identity is stable and a stale closure
  // can't double-fetch; the store's loadingMore flag serializes concurrent scroll triggers.
  const loadMore = useCallback(() => {
    const store = useAppStore.getState()
    const t = store.tabs.find((x) => x.id === tab.id)
    if (!t || !t.resultQueryId || t.loadingMore) return
    const cols = buildColumnFilters(t.columnFilters)
    if (t.filter || cols.length > 0) {
      if (!t.filterView || !t.filterView.hasMore) return
      const query: FilterQuery = { text: t.filter, ...t.filterMode, columns: cols }
      store.setLoadingMore(tab.id, true)
      void window.api.query
        .filter(t.resultQueryId, query, t.filterView.rows.length)
        .then(unwrap)
        .then((page) => store.appendFilterRows(tab.id, filterKey(query), page))
        .catch(() => store.setLoadingMore(tab.id, false))
    } else {
      if (!t.hasMore || !t.result) return
      store.setLoadingMore(tab.id, true)
      void window.api.query
        .fetchMore(t.resultQueryId, t.result.rows.length)
        .then(unwrap)
        .then((page) => store.appendRows(tab.id, page))
        .catch(() => store.setLoadingMore(tab.id, false))
    }
  }, [tab.id])

  // Apply the filter query (text + toggles + per-column) over the WHOLE cached result in main
  // (debounced). Clears the view when nothing is active. The store's race guard drops a response
  // whose query the user has since changed.
  const resultQueryId = tab.resultQueryId
  useEffect(() => {
    if (!resultQueryId) return
    const cols = buildColumnFilters(columnFilters)
    if (filter === '' && cols.length === 0) {
      useAppStore.getState().clearFilterView(tab.id)
      return
    }
    const query: FilterQuery = { text: filter, ...mode, columns: cols }
    const key = filterKey(query)
    const handle = setTimeout(() => {
      void window.api.query
        .filter(resultQueryId, query, 0)
        .then(unwrap)
        .then((page) => useAppStore.getState().applyFilterPage(tab.id, key, page))
        .catch(() => {})
    }, 200)
    return () => clearTimeout(handle)
    // `mode`/`columnFilters` are stable refs until they actually change (store keeps them otherwise).
  }, [filter, mode, columnFilters, resultQueryId, tab.id])

  // Before the running spinner: a script renders progressively while it executes.
  if (tab.scriptRun) {
    return (
      <div className="results">
        {/* Keyed by run: a new Run-all remounts every section structurally, so
            open/closed defaults reset without relying on an empty-entries render
            slipping in between consecutive runs. */}
        <ScriptResults key={tab.scriptRun.runId} run={tab.scriptRun} running={tab.running} />
      </div>
    )
  }

  if (tab.running) {
    return (
      <div className="results">
        <div className="results-empty">
          <span className="spinner" />
          Running…
        </div>
      </div>
    )
  }

  if (tab.error) {
    return (
      <div className="results">
        <pre className="qt-error">{tab.error}</pre>
      </div>
    )
  }

  if (!tab.result) {
    return (
      <div className="results">
        <div className="results-empty">Run a query — {mod}↵</div>
      </div>
    )
  }

  const result = tab.result
  const filtering = view === 'table' && active
  // The active view: filtered matches (loaded from main) when filtering, else the raw result. `fv`
  // is null during the brief debounce before the first matches arrive → the raw rows show meanwhile.
  const fv = filtering ? tab.filterView : null
  const shownRows = fv ? fv.rows : result.rows
  const shownIndices = fv ? fv.indices : null
  const shownHasMore = fv ? fv.hasMore : tab.hasMore

  // Day-first DISPLAY formatting for SQL date/time/timestamp columns (postgres OIDs / mysql
  // type codes). Per-column null = not a date (or a non-SQL connection) → the grid shows raw.
  const dialect: SqlDialect | null =
    connection?.type === 'postgres'
      ? 'postgres'
      : connection?.type === 'mysql' || connection?.type === 'mariadb'
        ? 'mysql'
        : null
  const columnKinds = dialect ? result.columns.map((c) => dateColumnKind(c.dataType, dialect)) : null

  // ── Row changes: add, duplicate, delete — all staged until the commit ──
  const editable = connection && !connection.readOnly ? result.editable : null
  const pickedRows = [...selection].filter((id) => id[0] === 'r').map((id) => Number(id.slice(1)))
  const pickedNew = [...selection].filter((id) => id[0] === 'n').map((id) => Number(id.slice(1)))
  // Every picked row is already marked for deletion → the same action takes the mark back.
  const restores = pickedNew.length === 0 && pickedRows.length > 0 && pickedRows.every((i) => tab.deletedRows.includes(i))
  // A filtered match can sit past the loaded rows; read it from the filter view then.
  const rowAt = (i: number): unknown[] | undefined => {
    const k = fv ? fv.indices.indexOf(i) : -1
    return k >= 0 ? fv!.rows[k] : result.rows[i]
  }
  function addRow(): void {
    const ids = useAppStore.getState().addNewRows(tab.id, [{}])
    select(new Set(ids.map((id) => `n${id}`)))
  }
  function duplicateSelected(): void {
    if (!editable || selection.size === 0) return
    const values: Record<string, unknown>[] = []
    for (const i of pickedRows.sort((a, b) => a - b)) {
      const row = rowAt(i)
      if (row) values.push(duplicateValues(row, result.documents?.[i], editable))
    }
    for (const r of tab.newRows) if (pickedNew.includes(r.id)) values.push(r.values)
    if (values.length === 0) return
    const ids = useAppStore.getState().addNewRows(tab.id, values)
    select(new Set(ids.map((id) => `n${id}`)))
  }
  function deleteSelected(): void {
    if (selection.size === 0) return
    const st = useAppStore.getState()
    if (restores) {
      st.setRowsDeleted(tab.id, pickedRows, false)
      return
    }
    st.setRowsDeleted(tab.id, pickedRows, true)
    st.removeNewRows(tab.id, pickedNew) // a new row was never written: it just goes
  }

  // Export what the grid shows: the loaded matches when filtering, else the loaded rows.
  function exportRows(): unknown[][] {
    return shownRows
  }

  // A result with no columns is a write/command (UPDATE/INSERT/DELETE/DDL), never a
  // SELECT — a zero-row SELECT still carries its column headers and renders an empty
  // grid below. So report that it ran and how many rows it affected, not "No rows".
  if (result.columns.length === 0) {
    return (
      <div className="results">
        <div className="results-empty done">
          <div className="done-title">✓ Query executed successfully</div>
          <div className="done-sub">{affectedRowsLabel(result)}</div>
        </div>
      </div>
    )
  }

  return (
    <div className="results" style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {/* One row: the view switch, the filter (search field with its match options inside,
          then per-column filters), and at the far end what the result is and how to take
          it out. Wraps when the pane is narrow. */}
      <div className="results-toolbar">
        {hasDocuments && (
          <div className="seg" role="group" aria-label="Result view">
            <button className={`seg-btn${view === 'table' ? ' active' : ''}`} aria-pressed={view === 'table'} onClick={() => setUserView('table')}>
              Table
            </button>
            <button className={`seg-btn${view === 'documents' ? ' active' : ''}`} aria-pressed={view === 'documents'} onClick={() => setUserView('documents')}>
              Documents
            </button>
          </div>
        )}
        {view === 'table' && (
          <>
            <div className={`rt-search${fv?.invalid ? ' invalid' : ''}`}>
              <Icon name="search" size={14} />
              <input
                className="rt-search-input"
                placeholder="Filter rows"
                aria-label="Filter rows"
                value={filter}
                title={'Space = AND · OR · -term negates · "quoted phrase"'}
                onChange={(e) => useAppStore.getState().setFilter(tab.id, e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && filter !== '') { e.stopPropagation(); useAppStore.getState().setFilter(tab.id, '') }
                }}
              />
              {filtering && (
                <span className={`filter-count${fv?.invalid ? ' err' : ''}`} role="status">
                  {!fv ? '…' : fv.invalid ? 'Invalid regex' : `${fv.total.toLocaleString('en-US')} ${fv.total === 1 ? 'match' : 'matches'}`}
                </span>
              )}
              {filter !== '' && (
                <button className="rt-clear" aria-label="Clear filter" title="Clear filter (Esc)" onClick={() => useAppStore.getState().setFilter(tab.id, '')}>
                  <Icon name="close" size={12} />
                </button>
              )}
              <div className="rt-modes" role="group" aria-label="Match options">
                <button
                  className="rt-mode" title="Match case" aria-label="Match case" aria-pressed={mode.caseSensitive}
                  onClick={() => useAppStore.getState().setFilterMode(tab.id, { caseSensitive: !mode.caseSensitive })}
                >
                  Aa
                </button>
                <button
                  className="rt-mode rt-mode-word" title="Whole word" aria-label="Whole word" aria-pressed={mode.wholeWord}
                  onClick={() => useAppStore.getState().setFilterMode(tab.id, { wholeWord: !mode.wholeWord, regex: false })}
                >
                  ab
                </button>
                <button
                  className="rt-mode" title="Regular expression" aria-label="Regular expression" aria-pressed={mode.regex}
                  onClick={() => useAppStore.getState().setFilterMode(tab.id, { regex: !mode.regex, wholeWord: false })}
                >
                  .*
                </button>
              </div>
            </div>
            <button
              className="rt-btn"
              title="Filter each column on its own, in a row under the headers"
              aria-pressed={showFilterRow}
              onClick={() => setShowFilterRow((v) => !v)}
            >
              <Icon name="filter" size={13} />
              Columns
              {columns.length > 0 && <span className="rt-badge">{columns.length}</span>}
            </button>
            {active && (
              <button
                className="rt-btn"
                onClick={() => {
                  const st = useAppStore.getState()
                  st.setFilter(tab.id, '')
                  Object.keys(columnFilters).forEach((col) => st.setColumnFilter(tab.id, Number(col), ''))
                }}
              >
                Clear all
              </button>
            )}
          </>
        )}
        {view === 'table' && editable && (
          <div className="rt-rows" role="group" aria-label="Rows">
            <button className="rt-btn" title="Add an empty row — written when you commit" onClick={addRow}>
              <Icon name="plus" size={13} />
              Row
            </button>
            <button
              className="rt-btn"
              title={`Duplicate the selected rows as new rows (${mod}D)`}
              aria-label="Duplicate selected rows"
              disabled={selection.size === 0}
              onClick={duplicateSelected}
            >
              <Icon name="copy" size={13} />
            </button>
            <button
              className="rt-btn rt-btn-danger"
              title={restores ? 'Keep the selected rows after all' : 'Delete the selected rows — removed when you commit (⌫)'}
              aria-label={restores ? 'Restore selected rows' : 'Delete selected rows'}
              disabled={selection.size === 0}
              onClick={deleteSelected}
            >
              <Icon name={restores ? 'refresh' : 'trash'} size={13} />
              {restores && 'Restore'}
              {selection.size > 1 && <span className="rt-badge">{selection.size}</span>}
            </button>
          </div>
        )}
        <div className="rt-end">
          {result.truncated && <span className="chip-warn">{truncationLabel(result)}</span>}
          {result.editable && (
            <button
              className="rt-btn"
              title="Table info — columns, indexes, foreign keys"
              onClick={() => openTableInfoTab(tab.connectionId, result.editable!.table)}
            >
              <Icon name="info" size={13} />
              Info
            </button>
          )}
          <div className="rt-export" role="group" aria-label="Export">
            <Icon name="export" size={13} />
            <button
              className="rt-btn"
              title={filtering ? 'Export the filtered rows as CSV' : 'Export all rows as CSV'}
              onClick={() => download('result.csv', toCsv(result.columns, exportRows()), 'text/csv')}
            >
              CSV
            </button>
            <button
              className="rt-btn"
              title={filtering ? 'Export the filtered rows as JSON' : 'Export all rows as JSON'}
              onClick={() =>
                download(
                  'result.json',
                  // Filtered exports use the flat row shape — the filter operates on the
                  // table projection, so a documents export couldn't honor it.
                  filtering ? toJsonObjects(result.columns, exportRows()) : toJsonText(result),
                  'application/json'
                )
              }
            >
              JSON
            </button>
          </div>
        </div>
      </div>

      {view === 'table' ? (
        <ResultsGrid
          columns={result.columns}
          rows={shownRows}
          rowIndices={shownIndices}
          globalFilter=""
          tabId={tab.id}
          editable={editable}
          readOnly={connection?.readOnly ?? true}
          requireCommit={connection?.requireCommit ?? true}
          isMongo={connection?.type === 'mongodb'}
          newRows={tab.newRows}
          deletedRows={tab.deletedRows}
          selection={selection}
          onSelectionChange={select}
          onDeleteSelected={deleteSelected}
          onDuplicateSelected={duplicateSelected}
          columnKinds={columnKinds}
          edits={tab.edits}
          hasMore={shownHasMore}
          loadingMore={tab.loadingMore}
          onLoadMore={loadMore}
          resultKey={`${tab.resultQueryId ?? ''}|${filtering ? filterKey({ text: filter, ...mode, columns }) : ''}`}
          showFilterRow={showFilterRow}
          columnFilters={columnFilters}
          onColumnFilter={(col, val) => useAppStore.getState().setColumnFilter(tab.id, col, val)}
          highlight={
            fv && fv.highlight.length > 0
              ? { terms: fv.highlight, regex: mode.regex, caseSensitive: mode.caseSensitive, wholeWord: mode.wholeWord }
              : null
          }
          matchTotal={fv?.total}
        />
      ) : (
        <DocumentView
          key={tab.resultQueryId ?? ''}
          documents={result.documents!}
          hasMore={tab.hasMore}
          loadingMore={tab.loadingMore}
          onLoadMore={loadMore}
          tabId={tab.id}
          editable={connection && !connection.readOnly ? result.editable : null}
          readOnly={connection?.readOnly ?? true}
          requireCommit={connection?.requireCommit ?? true}
          edits={tab.edits}
        />
      )}

      {/* Pending-change commit bar — shown for both the table and document views, so a change
          staged in either can be reviewed/committed. In require-commit mode, and always for
          added / deleted rows: those never write on their own. */}
      {(connection?.requireCommit || rowChanges > 0) && (pendingEdits > 0 || tab.editError) && (
        <div className="edit-bar">
          <span>
            {pendingEdits} pending change{pendingEdits === 1 ? '' : 's'}
            {rowChanges > 0 && (
              <span className="edit-bar-detail">
                {[
                  tab.newRows.length > 0 && `${tab.newRows.length} new row${tab.newRows.length === 1 ? '' : 's'}`,
                  tab.deletedRows.length > 0 && `${tab.deletedRows.length} to delete`,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            )}
          </span>
          <button
            className="btn primary"
            disabled={pendingEdits === 0}
            onClick={() => useAppStore.getState().openCommitModal(tab.id)}
          >
            Commit… (⌘S)
          </button>
          <button className="btn" onClick={() => useAppStore.getState().discardEdits(tab.id)}>
            Discard
          </button>
          {tab.editError && (
            <span className="edit-error" role="alert">
              {tab.editError}
            </span>
          )}
        </div>
      )}
    </div>
  )
}
