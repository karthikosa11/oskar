/**
 * Sentence-streaming speech playback.
 *
 * Sentences are sent to TTS the moment they complete in Claude's token
 * stream — synthesis runs in PARALLEL (one IPC request per sentence), but
 * playback is strictly ORDERED and gapless: each finished clip plays as soon
 * as the previous one ends. The first sentence is usually speaking while
 * Claude is still generating the rest.
 */
export class SpeechPlayer {
  private readonly buffers = new Map<number, ArrayBuffer | null>()
  private readonly texts = new Map<number, string>()
  /** Sentences whose audio played to completion — the "actually heard" text. */
  private readonly played: string[] = []
  private nextIndex = 0
  private nextToPlay = 0
  private pending = 0
  private playing = false
  private finished = false
  private stopped = false
  private firstAudioFired = false
  private current: HTMLAudioElement | null = null
  private currentUrl: string | null = null

  /** Text of every sentence that finished playing (in order). */
  get playedSentences(): readonly string[] {
    return this.played
  }

  constructor(
    private readonly callbacks: {
      /** First audible output of this reply just started playing. */
      onFirstAudio: () => void
      /** All sentences synthesized and played (or skipped) — queue drained. */
      onIdle: () => void
      /** A sentence failed to synthesize (it is skipped; reply continues). */
      onSynthesisError: () => void
    }
  ) {}

  /** Queue a sentence: synthesize now, play in order. */
  enqueue(text: string): void {
    if (this.stopped) return
    const trimmed = text.trim()
    if (!trimmed) return
    const index = this.nextIndex++
    this.texts.set(index, trimmed)
    this.pending++
    void window.oskar.synthesizeSpeech(trimmed).then((buffer) => {
      this.pending--
      if (this.stopped) return
      if (!buffer) this.callbacks.onSynthesisError()
      this.buffers.set(index, buffer)
      this.tryPlayNext()
    })
  }

  /** No more sentences will be enqueued (Claude stream finished). */
  finish(): void {
    this.finished = true
    this.tryPlayNext()
  }

  /** Halt everything: current audio, queued clips, in-flight synthesis. */
  stop(): void {
    if (this.stopped) return
    this.stopped = true
    if (this.current) {
      this.current.onended = null
      this.current.onerror = null
      this.current.pause()
    }
    this.releaseCurrent()
    this.buffers.clear()
    window.oskar.cancelSpeech()
  }

  private releaseCurrent(): void {
    if (this.currentUrl) {
      URL.revokeObjectURL(this.currentUrl)
      this.currentUrl = null
    }
    this.current = null
  }

  private tryPlayNext(): void {
    if (this.stopped || this.playing) return
    if (!this.buffers.has(this.nextToPlay)) {
      // Nothing ready to play — if the reply is complete and no synthesis is
      // in flight, the queue is drained.
      if (this.finished && this.pending === 0 && this.buffers.size === 0) {
        this.callbacks.onIdle()
      }
      return
    }
    const index = this.nextToPlay
    const buffer = this.buffers.get(index) ?? null
    this.buffers.delete(index)
    this.nextToPlay++
    if (!buffer) {
      // Failed sentence — skip it, keep the rest of the reply going.
      this.tryPlayNext()
      return
    }
    this.playing = true
    const url = URL.createObjectURL(new Blob([buffer], { type: 'audio/mpeg' }))
    this.currentUrl = url
    const audio = new Audio(url)
    this.current = audio
    const done = (): void => {
      this.releaseCurrent()
      this.playing = false
      this.tryPlayNext()
    }
    // Only a natural end counts the sentence as "heard" — a stop() mid-clip
    // clears the handlers, so the cut sentence is excluded.
    audio.onended = () => {
      this.played.push(this.texts.get(index) ?? '')
      done()
    }
    audio.onerror = done
    if (!this.firstAudioFired) {
      this.firstAudioFired = true
      this.callbacks.onFirstAudio()
    }
    void audio.play().catch(done)
  }
}

/** A sentence ends at . ! ? followed by whitespace/end, or at ~120 chars. */
const SENTENCE_BOUNDARY = /[.!?](?:\s+|$)/
const MAX_SENTENCE_CHARS = 120
/** Eager first cut: a clause boundary is good enough to start speaking. */
const CLAUSE_BOUNDARY = /[,;:]\s/
const EAGER_MIN_CHARS = 20
const EAGER_MAX_CHARS = 60

/**
 * Pull complete sentences off the front of a streaming text buffer, returning
 * the incomplete remainder to be prepended to the next chunk.
 *
 * With `eagerFirst`, the FIRST segment may also be cut at a clause boundary
 * (comma/semicolon, ≥20 chars) or ~60 chars — TTS for the opening phrase
 * dispatches several hundred ms sooner, which is pure first-audio latency.
 */
export function extractSentences(
  buffer: string,
  eagerFirst = false
): { sentences: string[]; rest: string } {
  const sentences: string[] = []
  let rest = buffer
  for (;;) {
    const match = SENTENCE_BOUNDARY.exec(rest)
    if (match) {
      sentences.push(rest.slice(0, match.index + 1))
      rest = rest.slice(match.index + match[0].length)
      continue
    }
    if (eagerFirst && sentences.length === 0) {
      const clause = CLAUSE_BOUNDARY.exec(rest)
      if (clause && clause.index + 1 >= EAGER_MIN_CHARS) {
        sentences.push(rest.slice(0, clause.index + 1))
        rest = rest.slice(clause.index + clause[0].length)
        continue
      }
      if (rest.length >= EAGER_MAX_CHARS) {
        const cut = rest.lastIndexOf(' ', EAGER_MAX_CHARS)
        const end = cut > EAGER_MIN_CHARS ? cut : EAGER_MAX_CHARS
        sentences.push(rest.slice(0, end))
        rest = rest.slice(end).trimStart()
        continue
      }
    }
    if (rest.length >= MAX_SENTENCE_CHARS) {
      const cut = rest.lastIndexOf(' ', MAX_SENTENCE_CHARS)
      const end = cut > 40 ? cut : MAX_SENTENCE_CHARS
      sentences.push(rest.slice(0, end))
      rest = rest.slice(end).trimStart()
      continue
    }
    break
  }
  return { sentences, rest }
}
