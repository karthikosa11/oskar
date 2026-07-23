import { useEffect, useRef } from 'react'

/** Ambient (incl. OSKAR playback bleed) is sampled for this long first. */
const CALIBRATION_MS = 200
/** Interrupt threshold never drops below this RMS, whatever the floor. */
const MIN_INTERRUPT_RMS = 0.05
/**
 * …and never rises above this: loud speaker bleed during calibration must
 * not push the threshold beyond what a real voice can reach (this was the
 * "interruption never triggers → looks like it took 5s" failure mode).
 */
const MAX_INTERRUPT_RMS = 0.12
/** Threshold = noise floor × this (well above OSKAR's speaker bleed). */
const NOISE_FLOOR_MULTIPLIER = 2.5
/** Input must stay above threshold this long to count as an interruption. */
const SUSTAIN_MS = 300

interface BargeInOptions {
  /** Monitor only while true (i.e. while OSKAR is speaking). */
  active: boolean
  /** Called with the timestamp at which sustained voice was first detected. */
  onInterrupt: (detectedAt: number) => void
}

/**
 * Lightweight voice-interruption detector — volume monitoring only, nothing
 * is recorded. Echo protection is layered: (1) the mic stream runs with
 * Chromium's echoCancellation, which subtracts the speaker output; (2) the
 * threshold is calibrated against the ambient level measured during the
 * first 200ms of playback; (3) input must SUSTAIN above threshold for 350ms.
 * Headphone users get near-perfect behavior automatically. If speakers still
 * false-trigger, raise MIN_INTERRUPT_RMS / SUSTAIN_MS (spec fallback: 500ms).
 */
export function useBargeIn({ active, onInterrupt }: BargeInOptions): void {
  const onInterruptRef = useRef(onInterrupt)
  onInterruptRef.current = onInterrupt

  useEffect(() => {
    if (!active) return

    let disposed = false
    let stream: MediaStream | null = null
    let audioContext: AudioContext | null = null
    let rafId = 0

    const cleanup = (): void => {
      cancelAnimationFrame(rafId)
      stream?.getTracks().forEach((track) => track.stop())
      void audioContext?.close().catch(() => undefined)
      stream = null
      audioContext = null
    }

    async function start(): Promise<void> {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true }
        })
      } catch {
        return // no mic → no barge-in; recording will surface the error
      }
      if (disposed) {
        cleanup()
        return
      }

      audioContext = new AudioContext()
      const analyser = audioContext.createAnalyser()
      analyser.fftSize = 256
      analyser.smoothingTimeConstant = 0.6
      audioContext.createMediaStreamSource(stream).connect(analyser)

      const samples = new Uint8Array(analyser.fftSize)
      const startedAt = performance.now()
      let noiseFloor = 0
      let threshold: number | null = null
      let loudSince: number | null = null

      const tick = (): void => {
        analyser.getByteTimeDomainData(samples)
        let sumSquares = 0
        for (const sample of samples) {
          const normalized = (sample - 128) / 128
          sumSquares += normalized * normalized
        }
        const rms = Math.sqrt(sumSquares / samples.length)
        const now = performance.now()

        if (now - startedAt < CALIBRATION_MS) {
          noiseFloor = Math.max(noiseFloor, rms)
        } else {
          if (threshold === null) {
            threshold = Math.min(
              MAX_INTERRUPT_RMS,
              Math.max(MIN_INTERRUPT_RMS, noiseFloor * NOISE_FLOOR_MULTIPLIER)
            )
            window.oskar.logTiming(
              `[interrupt] monitor armed (floor ${noiseFloor.toFixed(3)}, threshold ${threshold.toFixed(3)})`
            )
          }
          if (rms >= threshold) {
            loudSince ??= now
            if (now - loudSince >= SUSTAIN_MS) {
              const detectedAt = loudSince
              cleanup()
              onInterruptRef.current(detectedAt)
              return
            }
          } else {
            loudSince = null
          }
        }
        rafId = requestAnimationFrame(tick)
      }
      rafId = requestAnimationFrame(tick)
    }

    void start()

    return () => {
      disposed = true
      cleanup()
    }
  }, [active])
}
