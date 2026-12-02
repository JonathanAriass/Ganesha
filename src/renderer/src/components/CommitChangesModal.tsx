import { useEffect } from 'react'
import { useAppStore } from '../state/store'
import { describeEdits, editsOutsideRows, buildRowDeletes, type EditChange } from '../lib/edit-staging'
import { cellText } from '../lib/grid-text'
import { useRestoreFocus } from '../lib/use-restore-focus'

const shown = (v: unknown): string => (v === null || v === undefined ? 'NULL' : cellText(v))
const keyText = (key: Record<string, unknown>): string =>
  Object.entries(key)
    .map(([k, v]) => `${k}=${cellText(v)}`)
    .join(', ')

/** Confirmation review for staged results-grid changes before they're written. Opened by
 *  ⌘S / the Commit button; lists every pending change — rows to delete, cells to change,
 *  rows to add — so the user can confirm (or cancel) the database write. */
export default function CommitChangesModal(): JSX.Element | null {
  const modal = useAppStore((s) => s.commitModal)
  const close = useAppStore((s) => s.closeCommitModal)
  const commitEdits = useAppStore((s) => s.commitEdits)
  const tab = useAppStore((s) => s.tabs.find((t) => t.id === modal?.tabId))

  useRestoreFocus()

  const result = tab?.result
  const editable = modal && tab ? result?.editable ?? null : null
  // A filtered match's original index can be past the loaded rows — read those from the
  // filter view, as the commit itself does.
  let lookup = result?.rows ?? []
  if (tab?.filterView) {
    lookup = lookup.slice()
    tab.filterView.indices.forEach((origIdx, k) => { lookup[origIdx] = tab.filterView!.rows[k] })
  }
  const changes: EditChange[] =
    tab && result && editable
      ? describeEdits(editsOutsideRows(tab.edits, tab.deletedRows), result.columns, lookup, result.documents, editable)
      : []
  const deletes = tab && editable ? buildRowDeletes(tab.deletedRows, lookup, editable) : []
  const inserts = tab && editable ? tab.newRows : []
  const total = changes.length + deletes.length + inserts.length

  // Nothing left to confirm (all reset, or a new result landed while open) — drop the
  // modal from an effect, never via setState during render.
  useEffect(() => {
    if (modal && total === 0) close()
  }, [modal, total, close])

  if (!modal || !tab || !editable || total === 0) return null

  const tableName = editable.table.schema ? `${editable.table.schema}.${editable.table.name}` : editable.table.name
  const confirm = async (): Promise<void> => {
    await commitEdits(tab.id)
    // commitEdits clears what was staged on success, or keeps it + sets editError on failure.
    const after = useAppStore.getState().tabs.find((t) => t.id === tab.id)
    if (!after || !after.editError) close() // success → dismiss
  }
  const label = `${total} change${total === 1 ? '' : 's'}`

  return (
    <div
      className="modal-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <div className="modal commit-modal" role="dialog" aria-modal="true" aria-label="Confirm changes">
        <div className="modal-header">
          <h2>
            Commit {label} to {tableName}?
          </h2>
        </div>
        <div className="modal-body">
          {deletes.length > 0 && (
            <section className="commit-section">
              <h3 className="commit-heading commit-heading-del">
                Delete {deletes.length} row{deletes.length === 1 ? '' : 's'}
              </h3>
              <ul className="commit-rows">
                {deletes.map((key, i) => (
                  <li key={i} className="commit-key commit-old">
                    {keyText(key)}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {changes.length > 0 && (
            <section className="commit-section">
              {(deletes.length > 0 || inserts.length > 0) && (
                <h3 className="commit-heading">
                  Change {changes.length} value{changes.length === 1 ? '' : 's'}
                </h3>
              )}
              <table className="commit-table">
                <thead>
                  <tr>
                    <th>Row</th>
                    <th>Column</th>
                    <th>From</th>
                    <th>To</th>
                  </tr>
                </thead>
                <tbody>
                  {changes.map((c, i) => (
                    <tr key={i}>
                      <td className="commit-key">{keyText(c.key)}</td>
                      <td>{c.column}</td>
                      <td className="commit-old">{shown(c.oldValue)}</td>
                      <td className="commit-new">{shown(c.newValue)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
          {inserts.length > 0 && (
            <section className="commit-section">
              <h3 className="commit-heading commit-heading-add">
                Add {inserts.length} row{inserts.length === 1 ? '' : 's'}
              </h3>
              <ul className="commit-rows">
                {inserts.map((r) => {
                  const set = Object.entries(r.values)
                  return (
                    <li key={r.id} className="commit-new">
                      {set.length === 0 ? (
                        <span className="commit-defaults">All defaults</span>
                      ) : (
                        set.map(([col, v]) => (
                          <span key={col} className="commit-pair">
                            <span className="commit-key">{col}</span> {shown(v)}
                          </span>
                        ))
                      )}
                    </li>
                  )
                })}
              </ul>
            </section>
          )}
          {tab.editError && (
            <div className="status err" role="alert">
              {tab.editError}
            </div>
          )}
        </div>
        <div className="modal-footer">
          <span className="spacer" />
          <button type="button" className="btn" onClick={close} autoFocus>
            Cancel
          </button>
          <button type="button" className={`btn ${deletes.length > 0 ? 'danger' : 'primary'}`} onClick={() => void confirm()}>
            Commit {label}
          </button>
        </div>
      </div>
    </div>
  )
}
