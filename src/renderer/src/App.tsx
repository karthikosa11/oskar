import { useCallback, useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import IdlePill from './components/IdlePill'
import ListeningCard from './components/ListeningCard'
import type { AssistantState } from '../../shared/types'

const PILL_WINDOW_HEIGHT = 160
/** Extra room below the shell so its glow/shadow isn't clipped. */
const WINDOW_BOTTOM_ROOM = 40
const DEFAULT_CARD_HEIGHT = 228

function App(): JSX.Element {
  const [state, setState] = useState<AssistantState>('idle')
  const [cardHeight, setCardHeight] = useState(DEFAULT_CARD_HEIGHT)
  const shellRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)

  // Whether the card should MOUNT in text mode (set fresh on every open, so
  // it's never stale). `liveTextRequest` bumps to toggle an already-open card.
  const [openInText, setOpenInText] = useState(false)
  const [liveTextRequest, setLiveTextRequest] = useState(0)
  const stateRef = useRef(state)
  stateRef.current = state

  const collapse = useCallback(() => setState('idle'), [])
  const toggle = useCallback(() => {
    setState((s) => {
      if (s === 'idle') {
        setOpenInText(false) // voice open
        return 'listening'
      }
      return 'idle'
    })
  }, [])

  // Global hotkey (Ctrl+Shift+Space), forwarded from the main process.
  useEffect(() => window.oskar.onToggleAssistant(toggle), [toggle])

  // Live foreground polling runs only while the card is open — paused on the
  // idle pill so there's no background polling when it's collapsed.
  useEffect(() => {
    window.oskar.setContextPolling(state === 'listening')
    return () => window.oskar.setContextPolling(false)
  }, [state])

  // Ctrl+Shift+T — open the card directly in text mode, or toggle a card
  // that's already open into text mode.
  useEffect(
    () =>
      window.oskar.onOpenTextMode(() => {
        if (stateRef.current === 'idle') {
          setOpenInText(true) // fresh open, start in text mode
          setState('listening')
        } else {
          setLiveTextRequest((n) => n + 1) // already open → live toggle signal
        }
      }),
    []
  )

  // Escape collapses back to the idle pill.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') collapse()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [collapse])

  // Track the card content's natural height so the shell can morph to it —
  // and keep growing as the conversation thread fills in.
  useEffect(() => {
    const el = contentRef.current
    if (!el) return
    const observer = new ResizeObserver(() => setCardHeight(el.offsetHeight))
    observer.observe(el)
    return () => observer.disconnect()
  }, [state])

  // Window sizing: follow the shell's on-screen extent through every frame of
  // the morph animation, so the OS window always fits the visible card (and
  // never leaves an invisible click-blocking area below it).
  useEffect(() => {
    const el = shellRef.current
    if (!el) return
    const observer = new ResizeObserver(() => {
      const rect = el.getBoundingClientRect()
      window.oskar.setWindowHeight(
        Math.max(PILL_WINDOW_HEIGHT, Math.ceil(rect.bottom + WINDOW_BOTTOM_ROOM))
      )
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const isCard = state === 'listening'

  return (
    <div className="overlay-root">
      <div
        ref={shellRef}
        className={`shell shell--${state}`}
        style={isCard ? { height: cardHeight } : undefined}
      >
        <div className="shell__content" key={state} ref={contentRef}>
          {state === 'idle' ? (
            <IdlePill onActivate={toggle} />
          ) : (
            <ListeningCard
              onClose={collapse}
              openInText={openInText}
              liveTextRequest={liveTextRequest}
            />
          )}
        </div>
      </div>
    </div>
  )
}

export default App
