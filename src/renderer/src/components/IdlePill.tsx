import type { JSX } from 'react'

function MicIcon(): JSX.Element {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
      <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
      <line x1="12" x2="12" y1="19" y2="22" />
    </svg>
  )
}

interface IdlePillProps {
  onActivate: () => void
}

function IdlePill({ onActivate }: IdlePillProps): JSX.Element {
  return (
    <div className="idle-pill">
      {/* The orb is the click target — the rest of the pill is a drag region,
          which swallows click events on Windows. */}
      <button
        type="button"
        className="idle-pill__orb"
        onClick={onActivate}
        aria-label="Activate OSKAR"
      >
        <MicIcon />
      </button>
      <span className="idle-pill__label">OSKAR</span>
      <span className="idle-pill__status-dot" />
    </div>
  )
}

export default IdlePill
