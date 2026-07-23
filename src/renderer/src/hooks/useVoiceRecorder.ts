import { useCallback, useEffect, useRef, useState } from 'react'

const MIME_TYPE = 'audio/webm;codecs=opus'
/**
 * Hysteresis thresholds (RMS, 0..1): input must exceed the higher START level
 * to count as the beginning of speech, but only needs to stay above the lower
 * CONTINUE level to keep counting. Ambient noise hovers below START and never
 * triggers; a real voice crosses it easily.
 */
const SPEECH_START_RMS = 0.04
const SPEECH_CONTINUE_RMS = 0.02
/** Quiet time after speech that ends the recording (hysteresis keeps this
    reliable at 1.0s — brief dips don't exit speech). */
const SILENCE_STOP_MS = 1000
/** No speech at all within this window → onNoSpeech (collapse gracefully). */
const NO_SPEECH_GRACE_MS = 10_000
/** Clips with less accumulated speech than this are discarded unsent. */
const MIN_SPEECH_MS = 400
/** Hard cap on recording length. */
const MAX_RECORDING_MS = 30_000

export interface VoiceRecorder {
  /** Live analyser on the mic stream, once recording has started. */
  analyser: AnalyserNode | null
  /** Manually finish the recording (pause button). */
  stop: () => void
}

interface VoiceRecorderOptions {
  /** Record while true; flipping to false releases the mic. Flipping back re-arms. */
  enabled: boolean
  /** Bump to force a fresh recording while `enabled` stays true (e.g. after a discard). */
  restartKey?: number
  /** Called with the recorded webm/opus audio when a clip with real speech finishes. */
  onComplete: (audio: ArrayBuffer) => void
  /** Called with a friendly message when the mic can't be started. */
  onMicError: (message: string) => void
  /** Called when the grace window elapses without any speech. */
  onNoSpeech: () => void
  /** Called when a finished clip contained no usable speech — discarded unsent. */
  onDiscard: () => void
}

function friendlyMicError(err: unknown): string {
  if (err instanceof DOMException) {
    if (err.name === 'NotAllowedError') {
      return 'Microphone access was denied — enable it in Windows Settings → Privacy & security → Microphone.'
    }
    if (err.name === 'NotFoundError') {
      return "I couldn't find a microphone on this device."
    }
  }
  return "The microphone couldn't be started — try again?"
}

/**
 * Records from the microphone while `enabled`. Recording ends on manual
 * stop(), ~1.5s of silence after speech, or the 30s hard cap. The finished
 * clip only reaches onComplete if it accumulated ≥ MIN_SPEECH_MS of audio
 * above the speech threshold — silent or noise-spike clips go to onDiscard
 * and are never sent to Whisper. If nothing crosses the speech threshold at
 * all within the grace window, onNoSpeech fires. Disabling/unmounting cancels
 * cleanly and releases the mic without calling any callback.
 */
export function useVoiceRecorder({
  enabled,
  restartKey = 0,
  onComplete,
  onMicError,
  onNoSpeech,
  onDiscard
}: VoiceRecorderOptions): VoiceRecorder {
  const [analyser, setAnalyser] = useState<AnalyserNode | null>(null)
  const stopRef = useRef<(() => void) | null>(null)

  // Keep the latest callbacks without retriggering the recording effect.
  const onCompleteRef = useRef(onComplete)
  onCompleteRef.current = onComplete
  const onMicErrorRef = useRef(onMicError)
  onMicErrorRef.current = onMicError
  const onNoSpeechRef = useRef(onNoSpeech)
  onNoSpeechRef.current = onNoSpeech
  const onDiscardRef = useRef(onDiscard)
  onDiscardRef.current = onDiscard

  useEffect(() => {
    if (!enabled) return

    let disposed = false
    let noSpeech = false
    /** Total time (ms) the input spent above the speech threshold. */
    let speechMs = 0
    let stream: MediaStream | null = null
    let audioContext: AudioContext | null = null
    let recorder: MediaRecorder | null = null
    let rafId = 0
    let maxTimer: ReturnType<typeof setTimeout> | undefined
    const chunks: Blob[] = []

    const releaseMedia = (): void => {
      cancelAnimationFrame(rafId)
      clearTimeout(maxTimer)
      stream?.getTracks().forEach((track) => track.stop())
      void audioContext?.close().catch(() => undefined)
      stream = null
      audioContext = null
      setAnalyser(null)
    }

    const finishRecording = (): void => {
      if (recorder && recorder.state !== 'inactive') recorder.stop()
    }
    stopRef.current = finishRecording

    async function start(): Promise<void> {
      try {
        // AEC keeps residual OSKAR playback out of the recording, especially
        // right after a barge-in handoff.
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true }
        })
      } catch (err) {
        if (!disposed) onMicErrorRef.current(friendlyMicError(err))
        return
      }
      if (disposed) {
        // Disabled/unmounted while the permission prompt was up.
        releaseMedia()
        return
      }

      audioContext = new AudioContext()
      const analyserNode = audioContext.createAnalyser()
      analyserNode.fftSize = 256
      analyserNode.smoothingTimeConstant = 0.75
      audioContext.createMediaStreamSource(stream).connect(analyserNode)
      setAnalyser(analyserNode)

      // 32kbps opus is plenty for speech transcription and shrinks the
      // upload ~4×; timeslice makes chunks arrive DURING recording so the
      // final blob assembles instantly at stop.
      recorder = new MediaRecorder(stream, {
        mimeType: MIME_TYPE,
        audioBitsPerSecond: 32_000
      })
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.push(event.data)
      }
      recorder.onstop = () => {
        const wasDisposed = disposed
        releaseMedia()
        if (wasDisposed) return
        if (noSpeech) {
          onNoSpeechRef.current()
          return
        }
        // Layer 1: never send clips without real speech to Whisper — a noise
        // spike that never accumulated MIN_SPEECH_MS is discarded silently.
        if (speechMs < MIN_SPEECH_MS) {
          onDiscardRef.current()
          return
        }
        const blob = new Blob(chunks, { type: MIME_TYPE })
        void blob.arrayBuffer().then((buffer) => {
          if (!disposed) onCompleteRef.current(buffer)
        })
      }
      recorder.start(500)

      // Speech tracking with hysteresis: entering speech requires the louder
      // START threshold; staying in speech only requires CONTINUE. After
      // speech, 1.5s of quiet ends the recording; if nothing ever crosses
      // START, the grace window elapses and onNoSpeech fires.
      const samples = new Uint8Array(analyserNode.fftSize)
      const startedAt = performance.now()
      let lastFrameAt = startedAt
      let lastLoudAt = startedAt
      let hasHeardSpeech = false
      let inSpeech = false

      const tick = (): void => {
        analyserNode.getByteTimeDomainData(samples)
        let sumSquares = 0
        for (const sample of samples) {
          const normalized = (sample - 128) / 128
          sumSquares += normalized * normalized
        }
        const rms = Math.sqrt(sumSquares / samples.length)
        const now = performance.now()
        const dt = now - lastFrameAt
        lastFrameAt = now

        if (inSpeech) {
          if (rms >= SPEECH_CONTINUE_RMS) {
            speechMs += dt
            lastLoudAt = now
          } else {
            inSpeech = false
          }
        } else if (rms >= SPEECH_START_RMS) {
          inSpeech = true
          hasHeardSpeech = true
          speechMs += dt
          lastLoudAt = now
        }

        if (hasHeardSpeech) {
          if (now - lastLoudAt > SILENCE_STOP_MS) {
            finishRecording()
            return
          }
        } else if (now - startedAt > NO_SPEECH_GRACE_MS) {
          noSpeech = true
          finishRecording()
          return
        }
        rafId = requestAnimationFrame(tick)
      }
      rafId = requestAnimationFrame(tick)

      maxTimer = setTimeout(finishRecording, MAX_RECORDING_MS)
    }

    void start()

    return () => {
      disposed = true
      stopRef.current = null
      if (recorder && recorder.state !== 'inactive') {
        recorder.stop() // onstop releases the media, sees disposed, bails
      } else {
        releaseMedia()
      }
    }
  }, [enabled, restartKey])

  const stop = useCallback(() => {
    stopRef.current?.()
  }, [])

  return { analyser, stop }
}
