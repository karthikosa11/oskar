// Shared IPC types between main, preload, and renderer.

/** UI state machine of the assistant overlay. */
export type AssistantState = 'idle' | 'listening'

/** Result of a Whisper transcription request, main → renderer. */
export type TranscriptionResult =
  | { ok: true; text: string }
  | { ok: false; error: string }

/** Streaming events for a Claude reply, main → renderer. */
export type ClaudeStreamEvent =
  | { type: 'chunk'; text: string }
  | { type: 'done' }
  | { type: 'error'; message: string }

/** Foreground-app context detected for a single interaction. */
export interface AppContext {
  app: string // friendly app name, e.g. "Chrome"
  label: string // pill label — "Chrome · NumPy Docs", or "Chrome (private)"
  process: string // raw process name
  title: string // raw window title
  /** Screen deemed private → the screenshot should be skipped. */
  private: boolean
  /** Which rule decided privacy (for logging), e.g. "keyword:password". */
  privacyRule: string
}

/** Result of a screenshot-capture request. */
export interface CaptureResult {
  /** True when the screen looked private/sensitive and was NOT captured. */
  skipped: boolean
}

/** Whether the user's turn was spoken or typed. */
export type InputSource = 'voice' | 'text'

/** One saved interaction, renderer → main. */
export interface InteractionRecord {
  timestamp: string // ISO
  userMessage: string
  assistantReply: string
  appContext: string | null
  language: string | null
  sessionId: string
  /** Screen capture was skipped for privacy on this interaction. */
  screenPrivate: boolean
  /** Whether the question was spoken or typed. */
  inputSource: InputSource
}

/** A single row in the history list. */
export interface HistoryRow {
  id: number
  timestamp: string
  time: string // localized HH:MM
  questionPreview: string
  answerPreview: string
  appContext: string | null
  screenPrivate: boolean
  inputSource: InputSource
}

/** History rows grouped under a day label (Today / Yesterday / date). */
export interface HistoryDay {
  label: string
  rows: HistoryRow[]
}

/** Full stored exchange, for the expanded row view. */
export interface HistoryDetail {
  id: number
  timestamp: string
  userMessage: string
  assistantReply: string
  appContext: string | null
  language: string | null
  screenPrivate: boolean
  inputSource: InputSource
}

export const IpcChannels = {
  /** main → renderer: global hotkey pressed, toggle idle ⇄ listening. */
  toggleAssistant: 'oskar:toggle-assistant',
  /** main → renderer: Ctrl+Shift+T — open the card directly in text mode. */
  openTextMode: 'oskar:open-text-mode',
  /** renderer → main: resize the window to the given pixel height. */
  setWindowHeight: 'oskar:set-window-height',
  /** renderer → main (invoke): transcribe a recorded audio buffer. */
  transcribeAudio: 'oskar:transcribe-audio',
  /** renderer → main (invoke): capture the primary display for the next ask. */
  captureScreen: 'oskar:capture-screen',
  /** renderer → main: send a transcript to Claude (reply streams back). */
  askClaude: 'oskar:ask-claude',
  /** main → renderer: streaming Claude reply events. */
  claudeEvent: 'oskar:claude-event',
  /** renderer → main (invoke): synthesize speech audio for one sentence. */
  synthesizeSpeech: 'oskar:synthesize-speech',
  /** renderer → main: abort ALL in-flight speech synthesis requests. */
  cancelSpeech: 'oskar:cancel-speech',
  /**
   * renderer → main: reply interrupted (stop button / Escape / barge-in).
   * Aborts the Claude stream + all TTS; payload is the text actually spoken,
   * which becomes the assistant turn in conversation history.
   */
  interruptReply: 'oskar:interrupt-reply',
  /** renderer → main: print a pipeline timing summary to the terminal. */
  logTiming: 'oskar:log-timing',
  /** renderer → main (invoke): detect the current foreground app context. */
  detectContext: 'oskar:detect-context',
  /** renderer → main: start/stop the live foreground poll (card open/idle). */
  setContextPolling: 'oskar:set-context-polling',
  /** main → renderer: live foreground context changed (poll pushed update). */
  contextUpdate: 'oskar:context-update',
  /** renderer → main: persist a completed interaction (respects pause). */
  saveInteraction: 'oskar:save-interaction',
  /** renderer → main (invoke): whether history persistence is available. */
  historyAvailable: 'oskar:history-available',
  /** renderer → main (invoke): list history, grouped by day. */
  historyList: 'oskar:history-list',
  /** renderer → main (invoke): search history by text (LIKE). */
  historySearch: 'oskar:history-search',
  /** renderer → main (invoke): full stored exchange by id. */
  historyDetail: 'oskar:history-detail',
  /** renderer → main (invoke): delete all stored history. */
  historyClear: 'oskar:history-clear',
  /** renderer → main (invoke): delete specific interactions by id. */
  historyDelete: 'oskar:history-delete',
  /** renderer → main: card closed — abort in-flight requests, reset thread. */
  endSession: 'oskar:end-session'
} as const
