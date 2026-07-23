import { contextBridge, ipcRenderer } from 'electron'
import {
  IpcChannels,
  type AppContext,
  type CaptureResult,
  type ClaudeStreamEvent,
  type HistoryDay,
  type HistoryDetail,
  type InteractionRecord,
  type TranscriptionResult
} from '../shared/types'

/**
 * OSKAR renderer-facing API, exposed as `window.oskar`.
 */
export interface OskarAPI {
  /** Ask the main process to resize the window to the given pixel height. */
  setWindowHeight: (height: number) => void
  /**
   * Subscribe to the global hotkey (Ctrl+Shift+Space) toggle event.
   * Returns an unsubscribe function.
   */
  onToggleAssistant: (callback: () => void) => () => void
  /** Subscribe to Ctrl+Shift+T — open the card in text mode. */
  onOpenTextMode: (callback: () => void) => () => void
  /** Send recorded audio (webm/opus) to main for Whisper transcription. */
  transcribeAudio: (audio: ArrayBuffer) => Promise<TranscriptionResult>
  /**
   * Capture the primary display; main holds it for the next askClaude.
   * Resolves { skipped: true } when the screen looked private (no capture).
   */
  captureScreen: () => Promise<CaptureResult>
  /** Detect the current foreground app context; null if unknown/OSKAR. */
  detectContext: () => Promise<AppContext | null>
  /** Start/stop the live foreground poll (on card open / idle collapse). */
  setContextPolling: (active: boolean) => void
  /** Subscribe to live foreground-context updates. Returns an unsubscribe fn. */
  onContextUpdate: (callback: (ctx: AppContext) => void) => () => void
  /** Ask Claude about the transcript — the reply streams via onClaudeEvent. */
  askClaude: (transcript: string) => void
  /** Subscribe to streaming Claude reply events. Returns an unsubscribe fn. */
  onClaudeEvent: (callback: (event: ClaudeStreamEvent) => void) => () => void
  /** Synthesize spoken audio (mp3) for one sentence; null if unavailable. */
  synthesizeSpeech: (text: string) => Promise<ArrayBuffer | null>
  /** Abort every in-flight speech synthesis request. */
  cancelSpeech: () => void
  /**
   * Reply interrupted: abort Claude + TTS; `spokenText` (what was actually
   * heard) replaces the full reply in conversation history.
   */
  interruptReply: (spokenText: string) => void
  /** Print a pipeline timing summary to the main-process terminal. */
  logTiming: (summary: string) => void
  /** Persist a completed interaction (main no-ops if saving is paused). */
  saveInteraction: (record: InteractionRecord) => void
  /** Whether history persistence is available (DB opened successfully). */
  historyAvailable: () => Promise<boolean>
  /** List history grouped by day. */
  historyList: () => Promise<HistoryDay[]>
  /** Search history by text. */
  historySearch: (query: string) => Promise<HistoryDay[]>
  /** Full stored exchange by id. */
  historyDetail: (id: number) => Promise<HistoryDetail | null>
  /** Delete all stored history; resolves true on success. */
  historyClear: () => Promise<boolean>
  /** Delete specific interactions by id; resolves true on success. */
  historyDelete: (ids: number[]) => Promise<boolean>
  /** Card closed: abort in-flight requests and reset the session thread. */
  endSession: () => void
}

const api: OskarAPI = {
  setWindowHeight: (height) => {
    ipcRenderer.send(IpcChannels.setWindowHeight, height)
  },
  onToggleAssistant: (callback) => {
    const listener = (): void => callback()
    ipcRenderer.on(IpcChannels.toggleAssistant, listener)
    return () => {
      ipcRenderer.removeListener(IpcChannels.toggleAssistant, listener)
    }
  },
  onOpenTextMode: (callback) => {
    const listener = (): void => callback()
    ipcRenderer.on(IpcChannels.openTextMode, listener)
    return () => {
      ipcRenderer.removeListener(IpcChannels.openTextMode, listener)
    }
  },
  transcribeAudio: (audio) =>
    ipcRenderer.invoke(IpcChannels.transcribeAudio, audio) as Promise<TranscriptionResult>,
  captureScreen: () => ipcRenderer.invoke(IpcChannels.captureScreen) as Promise<CaptureResult>,
  detectContext: () =>
    ipcRenderer.invoke(IpcChannels.detectContext) as Promise<AppContext | null>,
  setContextPolling: (active) => {
    ipcRenderer.send(IpcChannels.setContextPolling, active)
  },
  onContextUpdate: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, ctx: AppContext): void => callback(ctx)
    ipcRenderer.on(IpcChannels.contextUpdate, listener)
    return () => {
      ipcRenderer.removeListener(IpcChannels.contextUpdate, listener)
    }
  },
  askClaude: (transcript) => {
    ipcRenderer.send(IpcChannels.askClaude, transcript)
  },
  onClaudeEvent: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: ClaudeStreamEvent): void =>
      callback(payload)
    ipcRenderer.on(IpcChannels.claudeEvent, listener)
    return () => {
      ipcRenderer.removeListener(IpcChannels.claudeEvent, listener)
    }
  },
  synthesizeSpeech: (text) =>
    ipcRenderer.invoke(IpcChannels.synthesizeSpeech, text) as Promise<ArrayBuffer | null>,
  cancelSpeech: () => {
    ipcRenderer.send(IpcChannels.cancelSpeech)
  },
  interruptReply: (spokenText) => {
    ipcRenderer.send(IpcChannels.interruptReply, spokenText)
  },
  logTiming: (summary) => {
    ipcRenderer.send(IpcChannels.logTiming, summary)
  },
  saveInteraction: (record) => {
    ipcRenderer.send(IpcChannels.saveInteraction, record)
  },
  historyAvailable: () =>
    ipcRenderer.invoke(IpcChannels.historyAvailable) as Promise<boolean>,
  historyList: () => ipcRenderer.invoke(IpcChannels.historyList) as Promise<HistoryDay[]>,
  historySearch: (query) =>
    ipcRenderer.invoke(IpcChannels.historySearch, query) as Promise<HistoryDay[]>,
  historyDetail: (id) =>
    ipcRenderer.invoke(IpcChannels.historyDetail, id) as Promise<HistoryDetail | null>,
  historyClear: () => ipcRenderer.invoke(IpcChannels.historyClear) as Promise<boolean>,
  historyDelete: (ids) =>
    ipcRenderer.invoke(IpcChannels.historyDelete, ids) as Promise<boolean>,
  endSession: () => {
    ipcRenderer.send(IpcChannels.endSession)
  }
}

contextBridge.exposeInMainWorld('oskar', api)
