import 'dotenv/config'
import Anthropic from '@anthropic-ai/sdk'
import {
  app,
  BrowserWindow,
  desktopCapturer,
  globalShortcut,
  ipcMain,
  screen
} from 'electron'
import {
  createReadStream,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import OpenAI from 'openai'
import {
  IpcChannels,
  type AppContext,
  type CaptureResult,
  type ClaudeStreamEvent,
  type InteractionRecord,
  type TranscriptionResult
} from '../shared/types'
import {
  clearHistory,
  dbEncryptionOn,
  deleteInteractions,
  getHistory,
  getInteraction,
  initHistoryDb,
  isHistoryAvailable,
  saveInteraction,
  searchHistory
} from './db'
import { getForeground, type Foreground } from './foreground'
import { getSecret, initSecrets, secretStorageBackend } from './secrets'

const WINDOW_WIDTH = 380
const PILL_WINDOW_HEIGHT = 160
const MAX_WINDOW_HEIGHT = 900
const EDGE_MARGIN = 20
const TOGGLE_HOTKEY = 'CommandOrControl+Shift+Space'
const TEXT_MODE_HOTKEY = 'CommandOrControl+Shift+T'
const POSITION_SAVE_DEBOUNCE_MS = 400
const TRANSCRIPTION_TIMEOUT_MS = 30_000
/** gpt-4o-mini-transcribe: faster + cheaper than whisper-1, same API shape. */
const STT_MODEL = 'gpt-4o-mini-transcribe'

const CLAUDE_MODEL = 'claude-sonnet-4-6'
const CLAUDE_MAX_TOKENS = 250
/** Prior conversation turns sent with each ask (screenshot only on the live one). */
const MAX_HISTORY_MESSAGES = 6
/** Downscaled JPEG keeps the Claude upload small with minimal vision loss. */
const SCREENSHOT_SIZE = { width: 1280, height: 720 }
const SCREENSHOT_JPEG_QUALITY = 80

const SYSTEM_PROMPT =
  "You are OSKAR, a voice assistant living on the user's Windows desktop. " +
  'You can see their screen in the attached screenshot. Your reply will be ' +
  'spoken aloud and shown on a small card, so: answer in 1–3 short sentences, ' +
  'plain conversational language, no markdown, no lists, no headers. Your ' +
  'first sentence must directly answer the question — no lead-ins like ' +
  '"Sure!" and never restate the question. Use the screenshot to answer ' +
  "about what they're actually looking at. If they used their own analogy, " +
  'build on it. If the answer genuinely needs depth, give the core in one ' +
  'line and end with: want me to go deeper? ' +
  'Sometimes a message will include "[screen capture skipped — …]" because ' +
  'the screen looked private. In that case you did not look at this screen — ' +
  'if the user asks about their screen, say naturally that it looked like a ' +
  'private screen so you did not look, and they can ask again from a ' +
  'different window if they want you to see it. Never claim you cannot see ' +
  'screens in general — you simply chose not to see this one.'

let win: BrowserWindow | null = null

// ---------------------------------------------------------------------------
// Window position persistence — plain JSON file in userData.
// ---------------------------------------------------------------------------

interface WindowPosition {
  x: number
  y: number
}

function getPositionFilePath(): string {
  return join(app.getPath('userData'), 'window-position.json')
}

function loadSavedPosition(): WindowPosition | null {
  try {
    const parsed = JSON.parse(
      readFileSync(getPositionFilePath(), 'utf-8')
    ) as Partial<WindowPosition>
    if (typeof parsed.x !== 'number' || typeof parsed.y !== 'number') return null
    const position = { x: parsed.x, y: parsed.y }
    // Ignore positions that are no longer on any connected display
    // (monitor unplugged, resolution changed, …).
    return isOnScreen(position) ? position : null
  } catch {
    return null
  }
}

function isOnScreen({ x, y }: WindowPosition): boolean {
  return screen.getAllDisplays().some(({ workArea }) => {
    return (
      x < workArea.x + workArea.width &&
      x + WINDOW_WIDTH > workArea.x &&
      y < workArea.y + workArea.height &&
      y + PILL_WINDOW_HEIGHT > workArea.y
    )
  })
}

let savePositionTimer: ReturnType<typeof setTimeout> | undefined

function schedulePositionSave(): void {
  clearTimeout(savePositionTimer)
  savePositionTimer = setTimeout(() => {
    if (!win || win.isDestroyed()) return
    const { x, y } = win.getBounds()
    try {
      writeFileSync(getPositionFilePath(), JSON.stringify({ x, y }))
    } catch {
      // Best-effort — losing the saved position is not fatal.
    }
  }, POSITION_SAVE_DEBOUNCE_MS)
}

// ---------------------------------------------------------------------------
// Whisper transcription
// ---------------------------------------------------------------------------

let openaiClient: OpenAI | null = null
let transcriptionAbort: AbortController | null = null

function getOpenAIClient(): OpenAI | null {
  const apiKey = getSecret('OPENAI_API_KEY')
  if (!apiKey) return null
  openaiClient ??= new OpenAI({ apiKey })
  return openaiClient
}

function friendlyApiError(err: unknown): string {
  if (err instanceof OpenAI.APIConnectionTimeoutError) {
    return 'Transcription took too long — try again?'
  }
  if (err instanceof OpenAI.APIConnectionError) {
    return "Couldn't reach the transcription service — check your connection?"
  }
  if (err instanceof OpenAI.APIError) {
    if (err.status === 401) {
      return 'The OpenAI API key was rejected — double-check .env.'
    }
    return 'Transcription failed — try again?'
  }
  return 'Something went wrong while transcribing — try again?'
}

async function transcribeAudio(audio: ArrayBuffer): Promise<TranscriptionResult> {
  const client = getOpenAIClient()
  if (!client) {
    return {
      ok: false,
      error: 'Missing OPENAI_API_KEY — add it to the .env file and restart OSKAR.'
    }
  }

  // Replace any in-flight request rather than racing it.
  transcriptionAbort?.abort()
  const abort = new AbortController()
  transcriptionAbort = abort

  const tempPath = join(app.getPath('temp'), `oskar-recording-${Date.now()}.webm`)
  try {
    await writeFile(tempPath, Buffer.from(audio))
    const sttStartedAt = Date.now()
    const transcription = await client.audio.transcriptions.create(
      { file: createReadStream(tempPath), model: STT_MODEL },
      { signal: abort.signal, timeout: TRANSCRIPTION_TIMEOUT_MS }
    )
    console.log(
      `[stt] ${Date.now() - sttStartedAt}ms | ${Math.round(audio.byteLength / 1024)}KB payload | ${STT_MODEL}`
    )
    return { ok: true, text: transcription.text }
  } catch (err) {
    if (abort.signal.aborted) return { ok: false, error: 'Cancelled.' }
    return { ok: false, error: friendlyApiError(err) }
  } finally {
    if (transcriptionAbort === abort) transcriptionAbort = null
    // Always remove the temp audio file, success or failure.
    void rm(tempPath, { force: true }).catch(() => undefined)
  }
}

// ---------------------------------------------------------------------------
// Claude — screen vision + streaming conversation
// ---------------------------------------------------------------------------

let anthropicClient: Anthropic | null = null
let claudeAbort: AbortController | null = null
/** Epoch of the current ask — [claude]/[tts] logs print offsets from it. */
let askStartedAt = 0
/** Session thread (text only) — resets when the card closes. */
let conversation: Anthropic.MessageParam[] = []
/** Screenshot captured at recording-stop, consumed by the next ask. */
let pendingScreenshot: string | null = null
/** Set when the last capture was skipped for privacy — drives the ask note. */
let pendingScreenSkipped = false
/**
 * Set by interruptReply just before aborting a mid-generation stream:
 * askClaude's catch consumes it to store the truncated turn in history.
 */
let interruptedSpokenText: string | null = null

function getAnthropicClient(): Anthropic | null {
  const apiKey = getSecret('ANTHROPIC_API_KEY')
  if (!apiKey) return null
  anthropicClient ??= new Anthropic({ apiKey })
  return anthropicClient
}

// ---------------------------------------------------------------------------
// Foreground-app context (per-interaction pill + trail)
// ---------------------------------------------------------------------------

/** Process name → friendly label for the context pills. */
const APP_NAME_MAP: Record<string, string> = {
  chrome: 'Chrome',
  msedge: 'Edge',
  brave: 'Brave',
  firefox: 'Firefox',
  opera: 'Opera',
  vivaldi: 'Vivaldi',
  Code: 'VS Code',
  WINWORD: 'Word',
  EXCEL: 'Excel',
  POWERPNT: 'PowerPoint',
  OUTLOOK: 'Outlook',
  explorer: 'Explorer',
  Discord: 'Discord',
  Spotify: 'Spotify',
  Notion: 'Notion',
  Figma: 'Figma',
  Slack: 'Slack',
  Obsidian: 'Obsidian',
  Terminal: 'Terminal',
  WindowsTerminal: 'Terminal'
}

/** Browser process → the window-title suffix to strip to get the page name. */
const BROWSER_TITLE_SUFFIX: Record<string, string> = {
  chrome: ' - Google Chrome',
  msedge: ' - Microsoft Edge',
  brave: ' - Brave',
  firefox: ' — Mozilla Firefox',
  opera: ' - Opera',
  vivaldi: ' - Vivaldi'
}

function capitalize(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s
}

function isOskarProcess(proc: string): boolean {
  return /^(electron|oskar)$/i.test(proc)
}

function buildContext(raw: Foreground): AppContext {
  const proc = raw.process
  const title = raw.title.trim()
  const key = proc.toLowerCase()
  const friendly = APP_NAME_MAP[proc] ?? APP_NAME_MAP[key] ?? capitalize(proc)
  const decision = evaluatePrivacy(proc, title)

  let label: string
  if (decision.skip) {
    // Never surface a possibly-sensitive window title in the UI or history.
    label = `${friendly} (private)`
  } else {
    label = friendly
    const suffix = BROWSER_TITLE_SUFFIX[key]
    if (suffix && title) {
      // Strip unread-count prefix "(3) ", the browser suffix, and any
      // "and N more tabs" tail, leaving the page/tab name.
      let page = title.replace(/^\(\d+\)\s*/, '')
      const idx = page.lastIndexOf(suffix)
      if (idx >= 0) page = page.slice(0, idx)
      page = page.replace(/\s+and \d+ more (?:page|tab)s?$/i, '').trim()
      if (page) {
        const trimmed = page.length > 30 ? `${page.slice(0, 29)}…` : page
        label = `${friendly} · ${trimmed}`
      }
    }
  }
  return { app: friendly, label, process: proc, title, private: decision.skip, privacyRule: decision.rule }
}

/**
 * The last confidently-detected NON-OSKAR foreground window. Kept fresh by a
 * background poll AND every on-demand query, so when OSKAR itself holds focus
 * (the user clicked the pill), the pill and privacy guard still see the real
 * window the user was looking at. Context identity is ALWAYS known this way —
 * only the screenshot is gated on the privacy decision.
 */
let lastRealForeground: AppContext | null = null

// Live foreground poll — runs ONLY while the card is open. Pushes to the
// renderer when the app/title changes so the footer pill tracks the active
// app live. Paused entirely when collapsed to the idle pill.
const CONTEXT_POLL_MS = 1500
let contextPollTimer: ReturnType<typeof setInterval> | undefined
let lastPushedContextKey = ''

function pushForegroundContext(): void {
  const ctx = getForegroundContext()
  if (!ctx) return // unknown / OSKAR self → ignore, keep the current pill
  const key = `${ctx.app}|${ctx.label}`
  if (key === lastPushedContextKey) return
  lastPushedContextKey = key
  if (win && !win.isDestroyed()) {
    win.webContents.send(IpcChannels.contextUpdate, ctx)
  }
}

function startContextPoll(): void {
  if (contextPollTimer) return
  pushForegroundContext() // immediate, so the pill populates on open
  contextPollTimer = setInterval(pushForegroundContext, CONTEXT_POLL_MS)
}

function stopContextPoll(): void {
  clearInterval(contextPollTimer)
  contextPollTimer = undefined
  lastPushedContextKey = ''
}

/** Current foreground context — falls back to the last real window under OSKAR focus. */
function getForegroundContext(): AppContext | null {
  const raw = getForeground()
  if (!raw || isOskarProcess(raw.process)) return lastRealForeground
  const ctx = buildContext(raw)
  lastRealForeground = ctx
  return ctx
}

// ---------------------------------------------------------------------------
// Privacy guard — refuse to screenshot sensitive screens
// ---------------------------------------------------------------------------

interface Blocklist {
  apps: string[]
  titleKeywords: string[]
}

const DEFAULT_BLOCKLIST: Blocklist = {
  apps: [
    '1password',
    '1passwordbeta',
    'bitwarden',
    'keepass',
    'keepass2',
    'keepassxc',
    'lastpass',
    'dashlane',
    'enpass',
    'consent', // UAC elevation prompt
    'logonui', // lock/sign-in screen
    'credentialuibroker' // Windows credential dialog
  ],
  titleKeywords: [
    'incognito',
    'inprivate',
    'private browsing',
    'password',
    'login',
    'log in',
    'sign in',
    'signin',
    'banking',
    'netbanking',
    'upi',
    'otp',
    'verification code',
    'one-time code',
    'card number',
    'cvv',
    'windows security'
  ]
}

const BLOCKLIST_FILE = 'privacy-blocklist.json'

/** Write a starter blocklist file if none exists, so users can extend it. */
function ensureBlocklistFile(): void {
  try {
    const path = join(app.getPath('userData'), BLOCKLIST_FILE)
    if (existsSync(path)) return
    writeFileSync(
      path,
      JSON.stringify(
        {
          _comment:
            'Add app process names and window-title keywords (lowercase). Merged with OSKAR built-in defaults. OSKAR skips the screenshot when the foreground window matches.',
          apps: [],
          titleKeywords: []
        },
        null,
        2
      )
    )
  } catch {
    // Non-fatal — defaults still apply.
  }
}

/** Defaults merged with the user's privacy-blocklist.json (read live). */
function loadBlocklist(): Blocklist {
  try {
    const raw = JSON.parse(
      readFileSync(join(app.getPath('userData'), BLOCKLIST_FILE), 'utf-8')
    ) as Partial<Blocklist>
    const lc = (arr: unknown): string[] =>
      Array.isArray(arr) ? arr.map((s) => String(s).toLowerCase()) : []
    return {
      apps: [...DEFAULT_BLOCKLIST.apps, ...lc(raw.apps)],
      titleKeywords: [...DEFAULT_BLOCKLIST.titleKeywords, ...lc(raw.titleKeywords)]
    }
  } catch {
    return DEFAULT_BLOCKLIST
  }
}

/** Private-browsing markers that appear (parenthesized) in browser titles. */
const PRIVATE_MARKERS = ['(incognito)', 'incognito', '(inprivate)', 'inprivate', 'private browsing']

interface PrivacyDecision {
  skip: boolean
  rule: string
}

/**
 * Decide whether the screen is private. Fail-closed applies ONLY to genuine
 * ambiguity: a KNOWN BROWSER whose title read genuinely failed/empty (it might
 * be incognito with the marker stripped). A successfully-read browser title
 * without private markers or sensitive keywords → CAPTURE. Non-browser apps
 * are only skipped by explicit blocklist app/keyword matches — never ambiguity.
 */
function evaluatePrivacy(process: string, rawTitle: string): PrivacyDecision {
  const bl = loadBlocklist()
  const proc = process.toLowerCase()
  const title = rawTitle.toLowerCase()
  const isBrowser = proc in BROWSER_TITLE_SUFFIX

  // 1. Blocked app (password managers, credential dialogs, …).
  const app = bl.apps.find((a) => proc.includes(a))
  if (app) return { skip: true, rule: `app:${app}` }

  // 2. Private-browsing marker anywhere in the title.
  const marker = PRIVATE_MARKERS.find((m) => title.includes(m))
  if (marker) return { skip: true, rule: `private-marker:${marker}` }

  // 3. Sensitive title keyword (password, login, banking, OTP, CVV, …).
  const keyword = bl.titleKeywords.find((k) => title.includes(k))
  if (keyword) return { skip: true, rule: `keyword:${keyword}` }

  // 4. Genuine ambiguity ONLY: a known browser with an empty/unreadable title
  //    might be incognito with the marker stripped — fail closed.
  if (isBrowser && title.trim() === '') {
    return { skip: true, rule: 'browser-empty-title' }
  }

  return { skip: false, rule: 'none' }
}

/**
 * Open (or refresh) pooled TLS connections to the APIs about to be hit, so
 * the first real request of an interaction skips the handshake. Fired at
 * startup and again at recording-stop (~2s before the first TTS request).
 */
function prewarmConnections(): void {
  for (const origin of ['https://api.elevenlabs.io', 'https://api.anthropic.com']) {
    void fetch(origin, { method: 'HEAD' }).catch(() => undefined)
  }
}

async function captureScreen(): Promise<CaptureResult> {
  prewarmConnections()

  // Privacy guard evaluates the foreground window BEFORE capturing. The
  // context (which app) is decoupled from the capture decision — identity is
  // always known; only screen CONTENT is gated.
  const ctx = getForegroundContext()

  if (!ctx) {
    // Foreground genuinely unknown — NOT a browser-title ambiguity, so we
    // capture (fail-closed is reserved for genuine browser ambiguity).
    console.log('[privacy] process="?" rawTitle="" → CAPTURE (rule: unknown-foreground)')
  } else {
    console.log(
      `[privacy] process="${ctx.process}" rawTitle="${ctx.title}" ` +
        `→ ${ctx.private ? 'SKIP' : 'CAPTURE'} (rule: ${ctx.privacyRule})`
    )
    if (ctx.private) {
      pendingScreenshot = null
      pendingScreenSkipped = true
      return { skipped: true }
    }
  }
  pendingScreenSkipped = false

  try {
    const primaryId = String(screen.getPrimaryDisplay().id)
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: SCREENSHOT_SIZE
    })
    const source = sources.find((s) => s.display_id === primaryId) ?? sources[0]
    pendingScreenshot = source
      ? source.thumbnail.toJPEG(SCREENSHOT_JPEG_QUALITY).toString('base64')
      : null
  } catch {
    // No screenshot is a degraded answer, not a failure — Claude still replies.
    pendingScreenshot = null
  }
  return { skipped: false }
}

function sendClaudeEvent(event: ClaudeStreamEvent): void {
  if (win && !win.isDestroyed()) {
    win.webContents.send(IpcChannels.claudeEvent, event)
  }
}

async function askClaude(transcript: string): Promise<void> {
  const client = getAnthropicClient()
  if (!client) {
    sendClaudeEvent({
      type: 'error',
      message: 'Missing ANTHROPIC_API_KEY — add it to the .env file and restart OSKAR.'
    })
    return
  }

  claudeAbort?.abort()
  const abort = new AbortController()
  claudeAbort = abort

  const screenshot = pendingScreenshot
  pendingScreenshot = null
  const screenSkipped = pendingScreenSkipped
  pendingScreenSkipped = false

  const content: Anthropic.ContentBlockParam[] = []
  if (screenshot) {
    content.push({
      type: 'image',
      source: { type: 'base64', media_type: 'image/jpeg', data: screenshot }
    })
  } else if (screenSkipped) {
    content.push({
      type: 'text',
      text: "[screen capture skipped — the user's current screen appears private/sensitive]"
    })
  }
  content.push({ type: 'text', text: transcript })

  // Assert the no-image contract: when skipped, zero image blocks + the note.
  const imageBlocks = content.filter((c) => c.type === 'image').length
  console.log(
    `[claude] request blocks=[${content.map((c) => c.type).join(', ')}] ` +
      `images=${imageBlocks} screenSkipped=${screenSkipped}`
  )
  if (screenSkipped && imageBlocks > 0) {
    console.error('[claude] BUG: screen was skipped but an image block leaked into the request!')
  }

  const messages: Anthropic.MessageParam[] = [
    ...conversation.slice(-MAX_HISTORY_MESSAGES),
    { role: 'user', content }
  ]

  let reply = ''
  askStartedAt = Date.now()
  let sawFirstToken = false
  try {
    const stream = client.messages.stream(
      {
        model: CLAUDE_MODEL,
        max_tokens: CLAUDE_MAX_TOKENS,
        // cache_control lets repeated requests skip re-processing the static
        // prompt prefix (grows more valuable as the prompt grows).
        system: [
          { type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }
        ],
        messages
      },
      { signal: abort.signal }
    )

    stream.on('text', (delta) => {
      if (!sawFirstToken) {
        sawFirstToken = true
        console.log(`[claude] first token @${Date.now() - askStartedAt}ms`)
      }
      reply += delta
      sendClaudeEvent({ type: 'chunk', text: delta })
    })

    await stream.finalMessage()
    console.log(`[claude] stream complete @${Date.now() - askStartedAt}ms`)

    // Store prior turns text-only — the screenshot only rides on the live ask.
    conversation.push(
      { role: 'user', content: transcript },
      { role: 'assistant', content: reply }
    )
    sendClaudeEvent({ type: 'done' })
  } catch {
    if (abort.signal.aborted) {
      // Interrupted mid-generation: history keeps only what was heard, so
      // follow-ups refer to the reply the user actually experienced.
      if (interruptedSpokenText !== null) {
        conversation.push(
          { role: 'user', content: transcript },
          {
            role: 'assistant',
            content: interruptedSpokenText ? `${interruptedSpokenText} —` : '—'
          }
        )
        interruptedSpokenText = null
      }
    } else {
      sendClaudeEvent({ type: 'error', message: 'I hit a snag — try that again?' })
    }
  } finally {
    if (claudeAbort === abort) claudeAbort = null
  }
}

function interruptReply(spokenText: string): void {
  if (claudeAbort) {
    // Still generating: hand the spoken portion to askClaude's catch.
    interruptedSpokenText = spokenText
    claudeAbort.abort()
    claudeAbort = null
  } else {
    // Reply had already completed — truncate the stored assistant turn.
    const last = conversation[conversation.length - 1]
    if (last && last.role === 'assistant') {
      last.content = spokenText ? `${spokenText} —` : '—'
    }
  }
  cancelSpeech()
}

// ---------------------------------------------------------------------------
// ElevenLabs text-to-speech
// ---------------------------------------------------------------------------

/** Fallback voice: "Rachel", an ElevenLabs stock voice. */
const DEFAULT_ELEVEN_VOICE_ID = '21m00Tcm4TlvDq8ikWAM'
const ELEVEN_MODEL_ID = 'eleven_turbo_v2_5'
const ELEVEN_VOICE_SETTINGS = { stability: 0.5, similarity_boost: 0.75 }
const TTS_TIMEOUT_MS = 20_000

/** Sentences are synthesized concurrently — track every in-flight request. */
const ttsAborts = new Set<AbortController>()

async function synthesizeSpeech(text: string): Promise<ArrayBuffer | null> {
  const apiKey = getSecret('ELEVENLABS_API_KEY')
  if (!apiKey || !text.trim()) return null

  const abort = new AbortController()
  ttsAborts.add(abort)
  const timeout = setTimeout(() => abort.abort(), TTS_TIMEOUT_MS)
  const startedAt = Date.now()
  console.log(`[tts] dispatched ${text.length} chars @${startedAt - askStartedAt}ms`)

  const voiceId = process.env['ELEVENLABS_VOICE_ID'] || DEFAULT_ELEVEN_VOICE_ID
  try {
    const response = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}/stream?output_format=mp3_44100_128&optimize_streaming_latency=3`,
      {
        method: 'POST',
        headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          model_id: ELEVEN_MODEL_ID,
          voice_settings: ELEVEN_VOICE_SETTINGS
        }),
        signal: abort.signal
      }
    )
    if (!response.ok) {
      const body = await response.text().catch(() => '')
      console.error(`ElevenLabs TTS failed: HTTP ${response.status} ${body.slice(0, 300)}`)
      return null
    }
    const buffer = await response.arrayBuffer()
    console.log(`[tts] ${Date.now() - startedAt}ms for ${text.length} chars`)
    return buffer
  } catch (err) {
    // Voice is a nice-to-have — the reply text is already on the card.
    if (!abort.signal.aborted) console.error('ElevenLabs TTS request error:', err)
    return null
  } finally {
    clearTimeout(timeout)
    ttsAborts.delete(abort)
  }
}

function cancelSpeech(): void {
  for (const abort of ttsAborts) abort.abort()
  ttsAborts.clear()
}

function endSession(): void {
  transcriptionAbort?.abort()
  transcriptionAbort = null
  claudeAbort?.abort()
  claudeAbort = null
  cancelSpeech()
  pendingScreenshot = null
  interruptedSpokenText = null
  conversation = []
}

// ---------------------------------------------------------------------------
// Window lifecycle
// ---------------------------------------------------------------------------

function createWindow(): void {
  // Window is larger than the pill itself so the CSS drop shadow isn't clipped.
  const { workArea } = screen.getPrimaryDisplay()
  const saved = loadSavedPosition()

  win = new BrowserWindow({
    width: WINDOW_WIDTH,
    height: PILL_WINDOW_HEIGHT,
    x: saved?.x ?? workArea.x + workArea.width - WINDOW_WIDTH - EDGE_MARGIN,
    y: saved?.y ?? workArea.y + EDGE_MARGIN,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    skipTaskbar: true,
    hasShadow: false, // shadow is drawn in CSS
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true, // renderer can't touch Node/Electron internals
      nodeIntegration: false, // no require() in the renderer
      sandbox: true, // OS-level sandbox for the renderer process
      webSecurity: true, // enforce same-origin + CSP
      allowRunningInsecureContent: false,
      experimentalFeatures: false
      // @electron/remote is not installed — the remote module stays disabled.
    }
  })

  // 'screen-saver' level keeps the overlay above fullscreen and other
  // always-on-top windows.
  win.setAlwaysOnTop(true, 'screen-saver')

  // Avoids a flash of unstyled/white content on transparent windows.
  win.once('ready-to-show', () => {
    win?.show()
  })

  // Remember where the user dragged the overlay.
  win.on('move', schedulePositionSave)

  win.on('closed', () => {
    win = null
  })

  // electron-vite convention: ELECTRON_RENDERER_URL is set by the dev server.
  const devServerUrl = process.env['ELECTRON_RENDERER_URL']
  if (devServerUrl) {
    void win.loadURL(devServerUrl)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function setWindowHeight(height: number): void {
  if (!win || win.isDestroyed()) return
  const clamped = Math.round(
    Math.min(Math.max(height, PILL_WINDOW_HEIGHT), MAX_WINDOW_HEIGHT)
  )
  const bounds = win.getBounds()
  if (bounds.height === clamped) return
  // Windows ignores programmatic resizes on non-resizable windows, so lift
  // the restriction for the duration of the resize. The window grows/shrinks
  // downward (x, y, width unchanged) — the visual animation happens in CSS.
  win.setResizable(true)
  win.setBounds({ ...bounds, height: clamped })
  win.setResizable(false)
}

// ---------------------------------------------------------------------------
// IPC allowlist — every channel is registered through these wrappers, which
// reject any message whose sender isn't OUR renderer's webContents. Unknown
// channels simply have no handler. `ipcChannelCount` feeds the security log.
// ---------------------------------------------------------------------------

let ipcChannelCount = 0

function senderOk(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean {
  return !!win && !win.isDestroyed() && event.sender === win.webContents
}

function ipcOn<A extends unknown[]>(
  channel: string,
  handler: (event: Electron.IpcMainEvent, ...args: A) => void
): void {
  ipcChannelCount++
  ipcMain.on(channel, (event, ...args) => {
    if (!senderOk(event)) {
      console.warn(`[security] rejected ipc "${channel}" from an unknown sender`)
      return
    }
    handler(event, ...(args as A))
  })
}

function ipcHandle<A extends unknown[], R>(
  channel: string,
  handler: (event: Electron.IpcMainInvokeEvent, ...args: A) => R
): void {
  ipcChannelCount++
  ipcMain.handle(channel, (event, ...args) => {
    if (!senderOk(event)) throw new Error(`rejected ipc "${channel}" from an unknown sender`)
    return handler(event, ...(args as A))
  })
}

/** Remove any temp recordings left behind by a crash or force-quit. */
function cleanStaleTempAudio(): void {
  try {
    const dir = app.getPath('temp')
    for (const f of readdirSync(dir)) {
      if (f.startsWith('oskar-recording-') && f.endsWith('.webm')) {
        try {
          rmSync(join(dir, f), { force: true })
        } catch {
          // best-effort
        }
      }
    }
  } catch {
    // temp dir unreadable — ignore
  }
}

app.whenReady().then(() => {
  initHistoryDb()
  initSecrets() // load/migrate API keys before the clients initialize
  ensureBlocklistFile()
  cleanStaleTempAudio()
  createWindow()

  // Initialize API clients once at startup. Node's fetch (undici) pools
  // keep-alive connections per origin, so later requests skip the TLS
  // handshake — both SDKs and the ElevenLabs fetch ride on it.
  getOpenAIClient()
  getAnthropicClient()
  prewarmConnections()

  const registered = globalShortcut.register(TOGGLE_HOTKEY, () => {
    if (!win || win.isDestroyed()) return
    // showInactive: don't steal focus from the app being asked about — it
    // stays the foreground app (correct context detection + your keyboard
    // stays where you were typing). Voice/barge-in never needed our focus.
    win.showInactive()
    win.webContents.send(IpcChannels.toggleAssistant)
  })
  if (!registered) {
    console.warn(`Failed to register global shortcut: ${TOGGLE_HOTKEY}`)
  }

  const textRegistered = globalShortcut.register(TEXT_MODE_HOTKEY, () => {
    if (!win || win.isDestroyed()) return
    win.showInactive()
    win.webContents.send(IpcChannels.openTextMode)
  })
  if (!textRegistered) {
    console.warn(`Failed to register global shortcut: ${TEXT_MODE_HOTKEY}`)
  }

  ipcOn(IpcChannels.setWindowHeight, (_event, height: number) => {
    setWindowHeight(height)
  })

  ipcHandle(IpcChannels.transcribeAudio, (_event, audio: ArrayBuffer) => transcribeAudio(audio))

  ipcHandle(IpcChannels.captureScreen, () => captureScreen())

  ipcHandle(IpcChannels.detectContext, () => getForegroundContext())

  ipcOn(IpcChannels.setContextPolling, (_event, active: boolean) => {
    if (active) startContextPoll()
    else stopContextPoll()
  })

  ipcOn(IpcChannels.askClaude, (_event, transcript: string) => {
    void askClaude(transcript)
  })

  ipcHandle(IpcChannels.synthesizeSpeech, (_event, text: string) => synthesizeSpeech(text))

  ipcOn(IpcChannels.cancelSpeech, () => {
    cancelSpeech()
  })

  ipcOn(IpcChannels.interruptReply, (_event, spokenText: string) => {
    interruptReply(spokenText)
  })

  ipcOn(IpcChannels.logTiming, (_event, summary: string) => {
    console.log(summary)
  })

  ipcOn(IpcChannels.saveInteraction, (_event, record: InteractionRecord) => {
    saveInteraction(record)
  })
  ipcHandle(IpcChannels.historyAvailable, () => isHistoryAvailable())
  ipcHandle(IpcChannels.historyList, () => getHistory())
  ipcHandle(IpcChannels.historySearch, (_event, query: string) => searchHistory(query))
  ipcHandle(IpcChannels.historyDetail, (_event, id: number) => getInteraction(id))
  ipcHandle(IpcChannels.historyClear, () => clearHistory())
  ipcHandle(IpcChannels.historyDelete, (_event, ids: number[]) => deleteInteractions(ids))

  ipcOn(IpcChannels.endSession, () => {
    endSession()
  })

  // Verifiable-at-a-glance security posture.
  console.log(
    `[security] db-encryption: ${dbEncryptionOn() ? 'on' : 'off'} | ` +
      `key-storage: ${secretStorageBackend()} | ipc-allowlist: ${ipcChannelCount} channels`
  )

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('will-quit', () => {
  globalShortcut.unregisterAll()
  stopContextPoll()
})

app.on('window-all-closed', () => {
  app.quit()
})
