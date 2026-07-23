import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { JSX } from 'react'
import type { HistoryDay, HistoryDetail } from '../../../shared/types'

const UNDO_MS = 5000
const ROW_EXIT_MS = 220

function BackIcon(): JSX.Element {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M19 12H5M12 19l-7-7 7-7" />
    </svg>
  )
}

function SearchIcon(): JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="11" cy="11" r="8" />
      <path d="m21 21-4.3-4.3" />
    </svg>
  )
}

function ShieldIcon(): JSX.Element {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
    </svg>
  )
}

function ChevronIcon(): JSX.Element {
  return (
    <svg
      className="history-privacy__chevron"
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  )
}

function TrashIcon(): JSX.Element {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m2 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
    </svg>
  )
}

function MicTagIcon(): JSX.Element {
  return (
    <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 14a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v5a3 3 0 0 0 3 3Z" />
      <path d="M11 18.9V21h2v-2.1a7 7 0 0 0 6-6.9h-2a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.9Z" />
    </svg>
  )
}

function KeyboardTagIcon(): JSX.Element {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2" y="6" width="20" height="12" rx="2" />
      <path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M8 14h8" />
    </svg>
  )
}

interface HistoryPanelProps {
  onBack: () => void
  savingPaused: boolean
  onTogglePause: () => void
}

function ExpandedExchange({ id }: { id: number }): JSX.Element {
  const [detail, setDetail] = useState<HistoryDetail | null>(null)

  useEffect(() => {
    let alive = true
    void window.oskar.historyDetail(id).then((d) => {
      if (alive) setDetail(d)
    })
    return () => {
      alive = false
    }
  }, [id])

  if (!detail) return <div className="history-detail history-detail--loading">Loading…</div>
  return (
    <div className="history-detail">
      <p className="history-detail__user">{detail.userMessage}</p>
      <p className="history-detail__assistant">{detail.assistantReply}</p>
    </div>
  )
}

interface PendingDelete {
  ids: number[]
  label: string
}

function HistoryPanel({ onBack, savingPaused, onTogglePause }: HistoryPanelProps): JSX.Element {
  const [days, setDays] = useState<HistoryDay[]>([])
  const [query, setQuery] = useState('')
  const [expandedId, setExpandedId] = useState<number | null>(null)
  const [confirmingClear, setConfirmingClear] = useState(false)
  const [confirmingDay, setConfirmingDay] = useState<string | null>(null)
  const [available, setAvailable] = useState(true)
  const [showPrivacy, setShowPrivacy] = useState(false)
  // Soft-delete state: rows animating out, rows hidden (pending DB delete),
  // and the active undo toast. The DB delete fires when the toast expires or
  // the panel closes.
  const [removingIds, setRemovingIds] = useState<Set<number>>(new Set())
  const [hiddenIds, setHiddenIds] = useState<Set<number>>(new Set())
  const [pending, setPending] = useState<PendingDelete | null>(null)

  const searchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const undoTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  // Ids awaiting the actual DB delete, committed on unmount if still pending.
  const pendingIdsRef = useRef<number[]>([])

  const load = useCallback((q: string) => {
    const fetch = q.trim() ? window.oskar.historySearch(q) : window.oskar.historyList()
    void fetch.then(setDays)
  }, [])

  useEffect(() => {
    void window.oskar.historyAvailable().then(setAvailable)
    load('')
  }, [load])

  // Debounced search as the user types.
  useEffect(() => {
    clearTimeout(searchTimer.current)
    searchTimer.current = setTimeout(() => load(query), 180)
    return () => clearTimeout(searchTimer.current)
  }, [query, load])

  // Actually delete the pending ids from SQLite (toast expiry / new delete).
  const commitPending = useCallback(() => {
    const ids = pendingIdsRef.current
    pendingIdsRef.current = []
    clearTimeout(undoTimer.current)
    if (ids.length > 0) {
      void window.oskar.historyDelete(ids).then(() => load(query))
    }
    setPending(null)
  }, [load, query])

  // Commit any pending delete when the panel unmounts (back / card close).
  useEffect(() => {
    return () => {
      const ids = pendingIdsRef.current
      if (ids.length > 0) void window.oskar.historyDelete(ids)
    }
  }, [])

  // Soft-delete a set of ids: animate out → hide → show undo toast → commit.
  const softDelete = useCallback(
    (ids: number[], label: string) => {
      if (ids.length === 0) return
      // Commit any earlier pending delete first (one toast at a time).
      commitPending()
      setRemovingIds((s) => new Set([...s, ...ids]))
      setExpandedId((id) => (id !== null && ids.includes(id) ? null : id))
      setTimeout(() => {
        setRemovingIds((s) => {
          const next = new Set(s)
          ids.forEach((id) => next.delete(id))
          return next
        })
        setHiddenIds((s) => new Set([...s, ...ids]))
        pendingIdsRef.current = ids
        setPending({ ids, label })
        clearTimeout(undoTimer.current)
        undoTimer.current = setTimeout(commitPending, UNDO_MS)
      }, ROW_EXIT_MS)
    },
    [commitPending]
  )

  const undo = useCallback(() => {
    const ids = pendingIdsRef.current
    pendingIdsRef.current = []
    clearTimeout(undoTimer.current)
    setHiddenIds((s) => {
      const next = new Set(s)
      ids.forEach((id) => next.delete(id))
      return next
    })
    setPending(null)
  }, [])

  const handleClear = useCallback(() => {
    if (!confirmingClear) {
      setConfirmingClear(true)
      return
    }
    // Clear-all supersedes any pending single delete.
    pendingIdsRef.current = []
    clearTimeout(undoTimer.current)
    setPending(null)
    void window.oskar.historyClear().then(() => {
      setConfirmingClear(false)
      setExpandedId(null)
      setHiddenIds(new Set())
      load(query)
    })
  }, [confirmingClear, load, query])

  // Rows still visible after removing hidden (pending-delete) ids.
  const visibleDays = useMemo(
    () =>
      days
        .map((day) => ({
          ...day,
          rows: day.rows.filter((r) => !hiddenIds.has(r.id))
        }))
        .filter((day) => day.rows.length > 0),
    [days, hiddenIds]
  )

  const isEmpty = visibleDays.length === 0

  return (
    <div className="history-panel">
      <header className="history-panel__header">
        <button type="button" className="icon-button" aria-label="Back" onClick={onBack}>
          <BackIcon />
        </button>
        <span className="history-panel__title">History</span>
      </header>

      <div className="history-search">
        <SearchIcon />
        <input
          type="text"
          className="history-search__input"
          placeholder="Search conversations…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          autoFocus
        />
      </div>

      <div className="history-list">
        {!available ? (
          <p className="history-empty">History is unavailable — the database couldn&apos;t open.</p>
        ) : isEmpty ? (
          <p className="history-empty">
            {query.trim() ? 'No matches.' : 'No conversations yet.'}
          </p>
        ) : (
          visibleDays.map((day) => (
            <div key={day.label} className="history-day">
              <div className="history-day__label">
                <span>{day.label}</span>
                {confirmingDay === day.label ? (
                  <span className="history-day__confirm">
                    Delete all {day.rows.length}?
                    <button
                      type="button"
                      className="history-day__confirm-yes"
                      onClick={() => {
                        softDelete(
                          day.rows.map((r) => r.id),
                          `${day.rows.length} from ${day.label}`
                        )
                        setConfirmingDay(null)
                      }}
                    >
                      Delete
                    </button>
                    <button
                      type="button"
                      className="history-day__confirm-no"
                      onClick={() => setConfirmingDay(null)}
                    >
                      Cancel
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="history-day__delete"
                    aria-label={`Delete all from ${day.label}`}
                    title={`Delete all from ${day.label}`}
                    onClick={() => setConfirmingDay(day.label)}
                  >
                    <TrashIcon />
                  </button>
                )}
              </div>
              {day.rows.map((row) => (
                <div
                  key={row.id}
                  className={`history-item${removingIds.has(row.id) ? ' history-item--removing' : ''}`}
                >
                  <div className="history-item__row">
                    <button
                      type="button"
                      className="history-item__main"
                      onClick={() => setExpandedId((id) => (id === row.id ? null : row.id))}
                    >
                      <span className="history-item__time">{row.time}</span>
                      <span className="history-item__text">
                        <span className="history-item__q">
                          <span className="history-item__source">
                            {row.inputSource === 'text' ? <KeyboardTagIcon /> : <MicTagIcon />}
                          </span>
                          {row.questionPreview}
                        </span>
                        <span className="history-item__a">{row.answerPreview}</span>
                      </span>
                      {row.screenPrivate ? (
                        <span
                          className="history-item__shield"
                          title="Private screen — OSKAR did not look"
                        >
                          <ShieldIcon />
                        </span>
                      ) : (
                        row.appContext && (
                          <span className="context-pill history-item__pill">{row.appContext}</span>
                        )
                      )}
                    </button>
                    <button
                      type="button"
                      className="history-item__delete"
                      aria-label="Delete"
                      title="Delete"
                      onClick={() => softDelete([row.id], 'conversation')}
                    >
                      <TrashIcon />
                    </button>
                  </div>
                  {expandedId === row.id && <ExpandedExchange id={row.id} />}
                </div>
              ))}
            </div>
          ))
        )}
      </div>

      {pending && (
        <div className="history-toast">
          <span>Deleted {pending.label}</span>
          <button type="button" className="history-toast__undo" onClick={undo}>
            Undo
          </button>
        </div>
      )}

      <div className={`history-privacy${showPrivacy ? ' history-privacy--open' : ''}`}>
        <button
          type="button"
          className="history-privacy__toggle"
          aria-expanded={showPrivacy}
          onClick={() => setShowPrivacy((v) => !v)}
        >
          <span className="history-privacy__lead">
            <ShieldIcon />
            Privacy — what leaves this computer
          </span>
          <ChevronIcon />
        </button>
        {showPrivacy && (
          <div className="history-privacy__body">
            <p>
              <span className="history-privacy__what">Your voice</span>
              <span className="history-privacy__arrow">→</span> OpenAI
              <span className="history-privacy__why">transcription only</span>
            </p>
            <p>
              <span className="history-privacy__what">Your question + screen image</span>
              <span className="history-privacy__arrow">→</span> Anthropic
              <span className="history-privacy__why">answering only</span>
            </p>
            <p>
              <span className="history-privacy__what">OSKAR&apos;s reply text</span>
              <span className="history-privacy__arrow">→</span> ElevenLabs
              <span className="history-privacy__why">spoken aloud only</span>
            </p>
            <p className="history-privacy__strong">
              Nothing else. Your history is encrypted on this machine and never leaves it.
            </p>
          </div>
        )}
      </div>

      <footer className="history-panel__footer">
        <button
          type="button"
          className={`history-toggle${savingPaused ? ' history-toggle--paused' : ''}`}
          onClick={onTogglePause}
          title={savingPaused ? 'History saving is paused' : 'History is being saved'}
        >
          {savingPaused ? 'Saving paused' : 'Saving on'}
        </button>
        <button
          type="button"
          className={`history-clear${confirmingClear ? ' history-clear--confirm' : ''}`}
          onClick={handleClear}
          onBlur={() => setConfirmingClear(false)}
        >
          {confirmingClear ? 'Click again to confirm' : 'Clear all history'}
        </button>
      </footer>
    </div>
  )
}

export default HistoryPanel
