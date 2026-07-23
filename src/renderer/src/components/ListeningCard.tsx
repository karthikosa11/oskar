import { useCallback, useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import { useBargeIn } from '../hooks/useBargeIn'
import { useVoiceRecorder } from '../hooks/useVoiceRecorder'
import { SpeechPlayer, extractSentences } from '../lib/speechPlayer'
import { detectLanguage } from '../lib/detectLanguage'
import HistoryPanel from './HistoryPanel'
import type { AppContext, InputSource } from '../../../shared/types'

const BAR_COUNT = 10
/**
 * Pause before re-arming the mic in conversation mode. Anchored to the END of
 * spoken playback (or to stream end when voice is off) — never while OSKAR is
 * talking, or it would hear itself.
 */
const REARM_DELAY_MS = 500
const VOICE_PREF_KEY = 'oskar:voice-enabled'
const SAVE_PAUSED_KEY = 'oskar:saving-paused'

/**
 * Whisper hallucinates stock phrases on silent/near-silent audio (it was
 * trained on YouTube captions). Anything matching these — or too short to be
 * a real utterance — is treated as no-speech and never reaches Claude.
 */
const HALLUCINATION_PHRASES = ['thanks for watching', 'thank you for watching', 'subscribe']
const HALLUCINATION_EXACT = ['you', 'bye', 'bye bye', 'thank you', 'thanks']

function looksLikeHallucination(raw: string): boolean {
  const text = raw
    .trim()
    .toLowerCase()
    .replace(/[.!?,…\s]+$/u, '')
  if (text.length < 3) return true // '', '.', 'you' trimmed of punctuation, etc.
  if (HALLUCINATION_EXACT.includes(text)) return true
  return HALLUCINATION_PHRASES.some((phrase) => text.includes(phrase))
}

// 'textIdle' = text mode, waiting for the user to type (mic not armed).
type Phase = 'recording' | 'textIdle' | 'thinking' | 'streaming' | 'speaking' | 'micError'

interface Turn {
  role: 'user' | 'assistant'
  text: string
  /** Reply was cut off by an interruption — rendered dimmed with a dash. */
  interrupted?: boolean
  /** Foreground app context this question was asked from. */
  app?: string
  /** Screen capture was skipped for privacy on this question. */
  screenPrivate?: boolean
  /** Whether this turn was spoken or typed (thread icon). */
  source?: InputSource
}

const PHASE_TITLES: Record<Phase, string> = {
  recording: 'Listening...',
  textIdle: 'OSKAR',
  thinking: 'Thinking...', // shown as the "seeing your screen" hint instead
  streaming: 'OSKAR',
  speaking: 'Speaking...',
  micError: 'Hmm...'
}

function KeyboardIcon(): JSX.Element {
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
      <rect x="2" y="6" width="20" height="12" rx="2" />
      <path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M8 14h8" />
    </svg>
  )
}

function PauseIcon(): JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <line x1="9" x2="9" y1="6" y2="18" />
      <line x1="15" x2="15" y1="6" y2="18" />
    </svg>
  )
}

function StopIcon(): JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <rect x="7" y="7" width="10" height="10" rx="1.5" />
    </svg>
  )
}

function CloseIcon(): JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <line x1="6" x2="18" y1="6" y2="18" />
      <line x1="18" x2="6" y1="6" y2="18" />
    </svg>
  )
}

function HistoryIcon(): JSX.Element {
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
      <path d="M3 3v5h5" />
      <path d="M3.05 13A9 9 0 1 0 6 5.3L3 8" />
      <path d="M12 7v5l4 2" />
    </svg>
  )
}

function CameraIcon(): JSX.Element {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3Z" />
      <circle cx="12" cy="13" r="3" />
    </svg>
  )
}

function ShieldIcon(): JSX.Element {
  return (
    <svg
      width="12"
      height="12"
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

function SendIcon(): JSX.Element {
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
      <path d="M22 2 11 13" />
      <path d="M22 2 15 22l-4-9-9-4 20-7Z" />
    </svg>
  )
}

/** Tiny inline tags marking how a thread turn was entered. */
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

function SpeakerOnIcon(): JSX.Element {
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
      <path d="M11 5 6 9H2v6h4l5 4V5Z" />
      <path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a9 9 0 0 1 0 14" />
    </svg>
  )
}

function SpeakerOffIcon(): JSX.Element {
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
      <path d="M11 5 6 9H2v6h4l5 4V5Z" />
      <line x1="22" x2="16" y1="9" y2="15" />
      <line x1="16" x2="22" y1="9" y2="15" />
    </svg>
  )
}

/**
 * Waveform driven by the real microphone signal: each bar tracks a bucket of
 * the voice-range frequency spectrum. Bars are mutated directly (no React
 * re-render at 60fps); when inactive they freeze at their last position.
 */
function LiveWaveform({
  analyser,
  active
}: {
  analyser: AnalyserNode | null
  active: boolean
}): JSX.Element {
  const barsRef = useRef<Array<HTMLSpanElement | null>>([])

  useEffect(() => {
    if (!analyser || !active) return
    const bins = new Uint8Array(analyser.frequencyBinCount)
    let rafId = 0
    const tick = (): void => {
      analyser.getByteFrequencyData(bins)
      for (let i = 0; i < BAR_COUNT; i++) {
        // Sample the lower ~60% of the spectrum, where voice lives.
        const bin = bins[Math.floor(((i + 0.5) / BAR_COUNT) * bins.length * 0.6)] ?? 0
        const scale = Math.max(0.15, bin / 255)
        const bar = barsRef.current[i]
        if (bar) bar.style.transform = `scaleY(${scale.toFixed(3)})`
      }
      rafId = requestAnimationFrame(tick)
    }
    rafId = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(rafId)
  }, [analyser, active])

  return (
    <div className="waveform" aria-hidden="true">
      {Array.from({ length: BAR_COUNT }, (_, i) => (
        <span
          key={i}
          ref={(el) => {
            barsRef.current[i] = el
          }}
          className="waveform__bar"
        />
      ))}
    </div>
  )
}

interface ListeningCardProps {
  onClose: () => void
  /** Card should mount in text mode (opened via Ctrl+Shift+T from idle). */
  openInText: boolean
  /** Bumped when Ctrl+Shift+T fires on an already-open card. */
  liveTextRequest: number
}

function ListeningCard({
  onClose,
  openInText,
  liveTextRequest
}: ListeningCardProps): JSX.Element {
  const [phase, setPhase] = useState<Phase>(openInText ? 'textIdle' : 'recording')
  const [micSession, setMicSession] = useState(0)
  const [thread, setThread] = useState<Turn[]>([])
  const [streamText, setStreamText] = useState('')
  const [textMode, setTextMode] = useState(openInText)
  const [draft, setDraft] = useState('')
  const textModeRef = useRef(false)
  textModeRef.current = textMode
  const inputRef = useRef<HTMLTextAreaElement>(null)
  // True once the user explicitly turns the speaker ON this session — text
  // replies stay silent by default until then (crowded-café behavior).
  const speakerTouchedRef = useRef(false)
  // Speech decision for the CURRENT interaction (voice vs text differ).
  const wantSpeechRef = useRef(true)
  const [voiceEnabled, setVoiceEnabled] = useState(
    () => localStorage.getItem(VOICE_PREF_KEY) !== 'false'
  )
  const [voiceUnavailable, setVoiceUnavailable] = useState(false)
  const [screenSkipped, setScreenSkipped] = useState(false)
  const [view, setView] = useState<'card' | 'history'>('card')
  const [savingPaused, setSavingPaused] = useState(
    () => localStorage.getItem(SAVE_PAUSED_KEY) === 'true'
  )
  const savingPausedRef = useRef(savingPaused)
  savingPausedRef.current = savingPaused

  // One session per card open→close cycle (also tags saved rows).
  const sessionIdRef = useRef<string>(crypto.randomUUID())
  // The user turn awaiting its reply, saved together when the turn ends.
  const pendingRef = useRef<{
    user: string
    app: string | null
    language: string
    screenPrivate: boolean
    inputSource: InputSource
  } | null>(null)
  const committedReplyRef = useRef('')

  // Session context trail: distinct foreground apps in order of first use.
  const [contextTrail, setContextTrail] = useState<string[]>([])
  const [currentApp, setCurrentApp] = useState<string | null>(null)
  const [currentLabel, setCurrentLabel] = useState<string | null>(null)
  // Latest foreground context. Kept live by the poll push AND freshly pulled
  // at recording-start / Enter — the interaction snapshot reads it then.
  const currentContextRef = useRef<AppContext | null>(null)

  const applyContext = useCallback((ctx: AppContext) => {
    currentContextRef.current = ctx
    setCurrentApp(ctx.app)
    setCurrentLabel(ctx.label)
    setContextTrail((trail) => (trail.includes(ctx.app) ? trail : [...trail, ctx.app]))
  }, [])

  // Live foreground updates pushed by the main-process poll (every 1.5s while
  // the card is open) — the footer pill tracks the active app in place.
  useEffect(() => window.oskar.onContextUpdate(applyContext), [applyContext])

  const streamRef = useRef('')
  const rearmTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const threadRef = useRef<HTMLDivElement>(null)
  const phaseRef = useRef(phase)
  phaseRef.current = phase
  const voiceEnabledRef = useRef(voiceEnabled)
  voiceEnabledRef.current = voiceEnabled

  // Sentence-streaming playback: one SpeechPlayer per reply, fed with
  // sentences as they complete in the token stream.
  const playerRef = useRef<SpeechPlayer | null>(null)
  const sentenceBufRef = useRef('')

  // Pipeline timing marks for the current interaction (speech-end anchored).
  const timingRef = useRef<{
    speechEnd: number
    transcript?: number
    firstToken?: number
    firstSentence?: number
    firstAudio?: number
    streamDone?: number
  } | null>(null)

  const reportTiming = useCallback(() => {
    const t = timingRef.current
    if (!t) return
    timingRef.current = null
    const fmt = (v?: number): string =>
      v === undefined ? 'n/a' : `${Math.round(v - t.speechEnd)}ms`
    // Proof of sentence-streaming: first audio must fire BEFORE stream-complete.
    const verdict =
      t.firstAudio !== undefined && t.streamDone !== undefined
        ? t.firstAudio < t.streamDone
          ? ' ✓ audio started BEFORE stream-complete'
          : ' ✗ audio started AFTER stream-complete'
        : ''
    window.oskar.logTiming(
      `[timing] speech-end → transcript ${fmt(t.transcript)} | first token ${fmt(
        t.firstToken
      )} | first sentence ${fmt(t.firstSentence)} | first audio ${fmt(
        t.firstAudio
      )} | stream-complete ${fmt(t.streamDone)}${verdict}`
    )
  }, [])

  const appendAssistant = useCallback((text: string) => {
    setThread((t) => [...t, { role: 'assistant', text }])
  }, [])

  /**
   * Persist the just-finished exchange. Fires once per turn (guarded by
   * pendingRef); interrupted turns store only what was actually spoken.
   * Discarded silence/hallucinations never set pendingRef, so never save.
   */
  const persistInteraction = useCallback((reply: string, interrupted: boolean) => {
    const pending = pendingRef.current
    pendingRef.current = null
    if (!pending) return
    const replyText = reply.trim()
    if (!replyText) return
    if (savingPausedRef.current) return
    window.oskar.saveInteraction({
      timestamp: new Date().toISOString(),
      userMessage: pending.user,
      assistantReply: interrupted ? `${replyText} —` : replyText,
      appContext: pending.app,
      language: pending.language,
      sessionId: sessionIdRef.current,
      screenPrivate: pending.screenPrivate,
      inputSource: pending.inputSource
    })
  }, [])

  // End of a turn. In voice mode, re-arm the mic after REARM_DELAY_MS
  // (anchored to playback/stream end). In text mode, return to the text-input
  // idle state — the mic never auto-arms.
  const rearmMic = useCallback(() => {
    reportTiming()
    clearTimeout(rearmTimer.current)
    if (textModeRef.current) {
      setPhase('textIdle')
      return
    }
    rearmTimer.current = setTimeout(() => setPhase('recording'), REARM_DELAY_MS)
  }, [reportTiming])

  /** True once the done-event committed the full reply to the thread. */
  const replyCommittedRef = useRef(false)

  /**
   * Instant-stop everything — audio, queue, in-flight TTS, and the Claude
   * stream — and reconcile thread + history to what was actually heard.
   * With `resumeListening`, jump straight back to recording (barge-in).
   */
  const interruptPlayback = useCallback(
    (resumeListening: boolean) => {
      const player = playerRef.current
      playerRef.current = null
      const spoken = player ? player.playedSentences.join(' ').trim() : ''
      player?.stop()
      const partial = streamRef.current.trim()
      streamRef.current = ''
      setStreamText('')
      sentenceBufRef.current = ''
      // Main aborts the Claude stream + TTS and truncates stored history.
      window.oskar.interruptReply(spoken)
      const cutText = spoken || partial
      // Save the interrupted turn with only what was actually spoken/shown.
      persistInteraction(cutText, true)
      if (replyCommittedRef.current) {
        // Full reply is already in the thread — truncate it to what was heard.
        setThread((t) => {
          const copy = [...t]
          const last = copy[copy.length - 1]
          if (last && last.role === 'assistant') {
            copy[copy.length - 1] = { ...last, text: cutText || last.text, interrupted: true }
          }
          return copy
        })
      } else if (cutText) {
        setThread((t) => [...t, { role: 'assistant', text: cutText, interrupted: true }])
      }
      if (resumeListening) {
        reportTiming()
        clearTimeout(rearmTimer.current)
        // Barge-in only applies in voice mode; in text mode return to input.
        setPhase(textModeRef.current ? 'textIdle' : 'recording')
      } else {
        rearmMic()
      }
    },
    [persistInteraction, rearmMic, reportTiming]
  )

  /** Mute mid-reply: silence audio but keep the reply/text flow intact. */
  const silencePlayback = useCallback(() => {
    playerRef.current?.stop()
    playerRef.current = null
    sentenceBufRef.current = ''
    if (replyCommittedRef.current) {
      // Full reply already shown — the turn is complete, save it.
      persistInteraction(committedReplyRef.current, false)
      rearmMic()
    } else {
      // Stream continues; the done handler saves + re-arms (voice now off).
      setPhase('streaming')
    }
  }, [persistInteraction, rearmMic])

  const ensurePlayer = useCallback((): SpeechPlayer => {
    if (!playerRef.current) {
      playerRef.current = new SpeechPlayer({
        onFirstAudio: () => {
          if (timingRef.current) timingRef.current.firstAudio = performance.now()
          setPhase('speaking')
        },
        onIdle: () => {
          playerRef.current = null
          persistInteraction(committedReplyRef.current, false)
          rearmMic()
        },
        onSynthesisError: () => {
          // Exact error is logged in the main-process terminal.
          setVoiceUnavailable(true)
        }
      })
    }
    return playerRef.current
  }, [persistInteraction, rearmMic])

  const toggleVoice = useCallback(() => {
    setVoiceEnabled((enabled) => {
      const next = !enabled
      localStorage.setItem(VOICE_PREF_KEY, String(next))
      // Turning the speaker ON counts as explicit consent to speak — this is
      // what lets text-mode replies be spoken (they stay silent by default).
      if (next) speakerTouchedRef.current = true
      return next
    })
    // Muting mid-sentence silences OSKAR immediately.
    if (voiceEnabledRef.current && phaseRef.current === 'speaking') silencePlayback()
  }, [silencePlayback])

  // Streaming Claude reply events from the main process. Complete sentences
  // are peeled off the token stream and sent to TTS immediately — the first
  // one is usually speaking while the rest is still generating.
  useEffect(() => {
    return window.oskar.onClaudeEvent((event) => {
      if (event.type === 'chunk') {
        if (timingRef.current && timingRef.current.firstToken === undefined) {
          timingRef.current.firstToken = performance.now()
        }
        streamRef.current += event.text
        setStreamText(streamRef.current)
        // Don't demote the header once audio has started.
        setPhase((p) => (p === 'speaking' ? p : 'streaming'))
        if (wantSpeechRef.current) {
          sentenceBufRef.current += event.text
          // Eager first cut (clause/60 chars) until this reply's player exists.
          const { sentences, rest } = extractSentences(
            sentenceBufRef.current,
            playerRef.current === null
          )
          sentenceBufRef.current = rest
          if (sentences.length > 0) {
            if (timingRef.current && timingRef.current.firstSentence === undefined) {
              timingRef.current.firstSentence = performance.now()
            }
            const player = ensurePlayer()
            for (const sentence of sentences) player.enqueue(sentence)
          }
        }
      } else if (event.type === 'done') {
        if (timingRef.current) timingRef.current.streamDone = performance.now()
        const text = streamRef.current.trim()
        streamRef.current = ''
        setStreamText('')
        if (text) appendAssistant(text)
        replyCommittedRef.current = true
        committedReplyRef.current = text
        const tail = sentenceBufRef.current.trim()
        sentenceBufRef.current = ''
        if (wantSpeechRef.current && (playerRef.current || tail)) {
          const player = ensurePlayer()
          if (tail) player.enqueue(tail)
          player.finish() // onIdle → save + rearm when the queue drains
        } else {
          // No voice playback — the turn ends here.
          persistInteraction(text, false)
          rearmMic()
        }
      } else {
        streamRef.current = ''
        setStreamText('')
        sentenceBufRef.current = ''
        appendAssistant(event.message)
        setPhase('streaming')
        // An API error isn't a real exchange — don't persist it.
        pendingRef.current = null
        if (playerRef.current) {
          playerRef.current.finish() // let already-queued audio finish
        } else {
          rearmMic()
        }
      }
    })
  }, [appendAssistant, ensurePlayer, rearmMic])

  /**
   * The shared query pipeline (voice and text funnel through here, minus
   * transcription): consume the already-started screen capture → tag the
   * turn → ask Claude. `source` sets the thread/history icon and the speech
   * default: voice follows the speaker toggle; text stays silent unless the
   * speaker was explicitly turned on.
   */
  const submitQuery = useCallback(
    async (
      text: string,
      source: InputSource,
      capture: Promise<{ skipped: boolean }>
    ): Promise<void> => {
      wantSpeechRef.current =
        source === 'voice'
          ? voiceEnabledRef.current
          : voiceEnabledRef.current && speakerTouchedRef.current
      const { skipped } = await capture
      // Context identity is always known and shown (never sensitive) — the
      // label is already sanitized to "<App> (private)" for private screens,
      // so no window title leaks. Only the screenshot is gated by `skipped`.
      const label = currentContextRef.current?.label ?? null
      setThread((t) => [
        ...t,
        { role: 'user', text, app: label ?? undefined, screenPrivate: skipped, source }
      ])
      replyCommittedRef.current = false
      committedReplyRef.current = ''
      pendingRef.current = {
        user: text,
        app: label,
        language: detectLanguage(text),
        screenPrivate: skipped,
        inputSource: source
      }
      window.oskar.askClaude(text)
    },
    []
  )

  const handleComplete = useCallback(
    async (audio: ArrayBuffer): Promise<void> => {
      setPhase('thinking')
      setVoiceUnavailable(false)
      setScreenSkipped(false)
      timingRef.current = { speechEnd: performance.now() }
      // Screenshot captured in PARALLEL with transcription (privacy-guarded).
      const capture = window.oskar.captureScreen()
      void capture.then((r) => setScreenSkipped(r.skipped))
      const result = await window.oskar.transcribeAudio(audio)
      if (timingRef.current) timingRef.current.transcript = performance.now()
      if (!result.ok) {
        window.oskar.logTiming(`[drop] transcription failed: ${result.error}`)
        appendAssistant(result.error)
        setPhase('streaming')
        rearmMic()
        return
      }
      const text = result.text.trim()
      // The STT model hallucinates stock phrases on near-silent audio — treat
      // them as no-speech and quietly go back to listening.
      if (looksLikeHallucination(text)) {
        window.oskar.logTiming(`[drop] transcript "${text}" matched the hallucination filter`)
        timingRef.current = null // non-interaction, nothing to report
        setPhase('recording')
        return
      }
      void submitQuery(text, 'voice', capture)
    },
    [appendAssistant, rearmMic, submitQuery]
  )

  /** Text mode: send the typed draft through the same pipeline. */
  const submitTyped = useCallback(() => {
    const text = draft.trim()
    if (!text) return
    setDraft('')
    setPhase('thinking')
    setVoiceUnavailable(false)
    setScreenSkipped(false)
    timingRef.current = { speechEnd: performance.now() }
    const capture = window.oskar.captureScreen()
    void capture.then((r) => setScreenSkipped(r.skipped))
    void submitQuery(text, 'text', capture)
  }, [draft, submitQuery])

  const handleMicError = useCallback(
    (message: string) => {
      appendAssistant(message)
      setPhase('micError')
    },
    [appendAssistant]
  )

  // No speech within the grace window → collapse gracefully to the pill.
  const handleNoSpeech = useCallback(() => {
    window.oskar.logTiming('[drop] no speech within grace window — collapsing to pill')
    onClose()
  }, [onClose])

  // Clip finished but contained no usable speech (noise spike, <0.4s of
  // voice) — never sent to STT. Quietly start listening again; if the
  // silence continues, the grace-window timeout collapses to the pill.
  const handleDiscard = useCallback(() => {
    window.oskar.logTiming('[drop] clip discarded — under 400ms of speech, never sent to STT')
    setMicSession((n) => n + 1)
  }, [])

  const { analyser, stop } = useVoiceRecorder({
    // Text mode never arms the mic.
    enabled: phase === 'recording' && view === 'card' && !textMode,
    restartKey: micSession,
    onComplete: (audio) => void handleComplete(audio),
    onMicError: handleMicError,
    onNoSpeech: handleNoSpeech,
    onDiscard: handleDiscard
  })

  // Fresh pull the moment we become input-ready (recording start in voice
  // mode, or the text-input idle state) — this guarantees the interaction
  // snapshot is sampled AT that moment, not just from the ≤1.5s poll cache.
  useEffect(() => {
    if ((phase !== 'recording' && phase !== 'textIdle') || view !== 'card') return
    let alive = true
    void window.oskar.detectContext().then((ctx) => {
      if (alive && ctx) applyContext(ctx)
    })
    return () => {
      alive = false
    }
  }, [phase, view, micSession, applyContext])

  // Text mode: enter (focus input), exit (re-arm mic). Driven by the header
  // keyboard button and the Ctrl+Shift+T hotkey.
  const enterTextMode = useCallback(() => {
    setTextMode(true)
    playerRef.current?.stop()
    playerRef.current = null
    clearTimeout(rearmTimer.current)
    // Don't clobber an in-flight thinking/streaming turn's header.
    setPhase((p) => (p === 'recording' || p === 'micError' ? 'textIdle' : p))
  }, [])

  const exitTextMode = useCallback(() => {
    setTextMode(false)
    setPhase('recording') // re-arm the mic
  }, [])

  const toggleTextMode = useCallback(() => {
    if (textModeRef.current) exitTextMode()
    else enterTextMode()
  }, [enterTextMode, exitTextMode])

  // Ctrl+Shift+T on an already-open card → enter text mode. Skip the initial
  // mount run (the mount case is handled by the openInText prop).
  const firstLiveRun = useRef(true)
  useEffect(() => {
    if (firstLiveRun.current) {
      firstLiveRun.current = false
      return
    }
    enterTextMode()
  }, [liveTextRequest, enterTextMode])

  // Focus the input whenever text mode is idle and ready.
  useEffect(() => {
    if (textMode && (phase === 'textIdle' || phase === 'streaming')) {
      inputRef.current?.focus()
    }
  }, [textMode, phase])

  // Escape while OSKAR is talking = instant-stop (capture phase, so the
  // app-level Escape-to-close handler doesn't also fire). Any other time,
  // Escape still closes the card.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && phaseRef.current === 'speaking') {
        e.stopPropagation()
        interruptPlayback(true)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [interruptPlayback])

  // Barge-in: while OSKAR speaks, a volume-only monitor watches for sustained
  // voice input — your interruption becomes the next query naturally. Disabled
  // in text mode (no mic there; use the stop button to halt speech).
  useBargeIn({
    active: phase === 'speaking' && !textMode,
    onInterrupt: (detectedAt) => {
      interruptPlayback(true)
      window.oskar.logTiming(
        `[interrupt] voice detected → audio killed in ${Math.round(performance.now() - detectedAt)}ms (incl. ${300}ms sustain)`
      )
    }
  })

  // Opening history pauses the live conversation: stop any playback, cancel
  // the re-arm, and the recorder is gated off while view === 'history'.
  const openHistory = useCallback(() => {
    playerRef.current?.stop()
    playerRef.current = null
    clearTimeout(rearmTimer.current)
    setView('history')
  }, [])

  const closeHistory = useCallback(() => {
    setView('card')
    // Return to text input or re-arm the mic, depending on the mode.
    setPhase(textModeRef.current ? 'textIdle' : 'recording')
  }, [])

  const toggleSavingPaused = useCallback(() => {
    setSavingPaused((p) => {
      const next = !p
      localStorage.setItem(SAVE_PAUSED_KEY, String(next))
      return next
    })
  }, [])

  // Card closed: halt playback + the whole TTS queue, abort in-flight
  // requests, reset the thread.
  useEffect(() => {
    return () => {
      clearTimeout(rearmTimer.current)
      playerRef.current?.stop()
      playerRef.current = null
      window.oskar.endSession()
    }
  }, [])

  // Keep the thread scrolled to the newest message while streaming.
  useEffect(() => {
    const el = threadRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [thread, streamText])

  const micIsLive = phase === 'recording' && analyser !== null
  const hasThread = thread.length > 0 || streamText.length > 0

  if (view === 'history') {
    return (
      <HistoryPanel
        onBack={closeHistory}
        savingPaused={savingPaused}
        onTogglePause={toggleSavingPaused}
      />
    )
  }

  return (
    <div className={`listening-card listening-card--${phase}`}>
      <header className="listening-card__header">
        <span className={`listening-card__status-dot listening-card__status-dot--${phase}`} />
        {phase === 'thinking' ? (
          <>
            <span className="spinner" aria-hidden="true" />
            {screenSkipped ? (
              <span className="screen-hint screen-hint--private">
                <ShieldIcon />
                private screen — not looking
              </span>
            ) : (
              <span className="screen-hint">
                <CameraIcon />
                seeing your screen…
              </span>
            )}
          </>
        ) : (
          <span className="listening-card__title">{PHASE_TITLES[phase]}</span>
        )}
        {phase === 'speaking' && (
          <span className="speaking-indicator" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
        )}
        {micIsLive && <span className="recording-dot" title="Microphone is live" />}
        <div className="listening-card__actions">
          <button
            type="button"
            className="icon-button"
            aria-label={voiceEnabled ? 'Turn voice off' : 'Turn voice on'}
            title={voiceEnabled ? 'Voice on' : 'Voice off'}
            onClick={toggleVoice}
          >
            {voiceEnabled ? <SpeakerOnIcon /> : <SpeakerOffIcon />}
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label="History"
            title="History"
            onClick={openHistory}
          >
            <HistoryIcon />
          </button>
          <button
            type="button"
            className={`icon-button${textMode ? ' icon-button--active' : ''}`}
            aria-label={textMode ? 'Switch to voice' : 'Type instead'}
            title={textMode ? 'Voice mode' : 'Type instead'}
            aria-pressed={textMode}
            onClick={toggleTextMode}
          >
            <KeyboardIcon />
          </button>
          {phase === 'speaking' ? (
            <button
              type="button"
              className="icon-button"
              aria-label="Stop speaking"
              onClick={() => {
                const pressedAt = performance.now()
                interruptPlayback(true)
                window.oskar.logTiming(
                  `[interrupt] stop button → audio killed in ${Math.round(performance.now() - pressedAt)}ms`
                )
              }}
            >
              <StopIcon />
            </button>
          ) : (
            <button
              type="button"
              className="icon-button"
              aria-label="Stop recording"
              onClick={stop}
              disabled={phase !== 'recording'}
            >
              <PauseIcon />
            </button>
          )}
          <button type="button" className="icon-button" aria-label="Close" onClick={onClose}>
            <CloseIcon />
          </button>
        </div>
      </header>

      <div className="listening-card__body">
        {!hasThread && phase === 'recording' && !textMode && (
          <p className="listening-card__hint">Speak now — I&apos;m listening.</p>
        )}
        {!hasThread && textMode && phase === 'textIdle' && (
          <p className="listening-card__hint">Type your question below.</p>
        )}
        {hasThread && (
          <div className="thread" ref={threadRef}>
            {thread.map((turn, i) =>
              turn.role === 'user' ? (
                <div
                  key={i}
                  className="thread__user"
                  title={
                    turn.screenPrivate
                      ? 'Private screen — OSKAR did not look'
                      : turn.app && `Asked from ${turn.app}`
                  }
                >
                  {turn.screenPrivate && (
                    <span className="thread__shield" aria-label="Private screen">
                      <ShieldIcon />
                    </span>
                  )}
                  {turn.source === 'text' ? (
                    <span className="thread__source" aria-label="Typed">
                      <KeyboardTagIcon />
                    </span>
                  ) : (
                    <span className="thread__source" aria-label="Spoken">
                      <MicTagIcon />
                    </span>
                  )}
                  {turn.text}
                </div>
              ) : (
                <div
                  key={i}
                  className={`thread__assistant${turn.interrupted ? ' thread__assistant--cut' : ''}`}
                >
                  <span className="thread__avatar" aria-hidden="true" />
                  <p className="thread__assistant-text">
                    {turn.text}
                    {turn.interrupted ? ' —' : ''}
                  </p>
                </div>
              )
            )}
            {streamText && (
              <div className="thread__assistant">
                <span className="thread__avatar" aria-hidden="true" />
                <p className="thread__assistant-text">{streamText}</p>
              </div>
            )}
          </div>
        )}
        {!textMode && <LiveWaveform analyser={analyser} active={phase === 'recording'} />}
        {textMode && (
          <div className="text-input">
            <textarea
              ref={inputRef}
              className="text-input__field"
              placeholder="Type to OSKAR…"
              value={draft}
              rows={1}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  submitTyped()
                }
              }}
            />
            <button
              type="button"
              className="text-input__send"
              aria-label="Send"
              disabled={!draft.trim()}
              onClick={submitTyped}
            >
              <SendIcon />
            </button>
          </div>
        )}
      </div>

      <footer className="listening-card__footer">
        <div className="context-trail">
          {contextTrail.slice(0, 4).map((app) => {
            const isCurrent = app === currentApp
            const text = isCurrent && currentLabel ? currentLabel : app
            return (
              <span
                key={app}
                className={`context-pill${isCurrent ? ' context-pill--active' : ''}`}
                title={text}
              >
                {/* Keyed by text so it crossfades when the app/page changes. */}
                <span key={text} className="context-pill__label">
                  {text}
                </span>
              </span>
            )
          })}
          {contextTrail.length > 4 && (
            <span className="context-pill">+{contextTrail.length - 4}</span>
          )}
        </div>
        {voiceUnavailable ? (
          <span className="voice-note">voice unavailable</span>
        ) : savingPaused ? (
          <span className="voice-note" title="History saving is paused">
            saving paused
          </span>
        ) : (
          phase === 'speaking' && <span className="voice-note">start talking to interrupt</span>
        )}
      </footer>
    </div>
  )
}

export default ListeningCard
