# OSKAR

**A real-time AI voice agent that lives in the corner of your screen.**

OSKAR is an always-on-top desktop overlay for Windows — press a hotkey, speak, and it answers back in a natural voice. It *sees your screen*, holds a conversation, and you can interrupt it mid-sentence just by talking, the way you would a person. Think Gemini Live, rebuilt from first principles as a calm, private desktop companion.

Built end-to-end (main, preload, renderer, data, and security layers) in **TypeScript** on **Electron + React**.

<!-- Add a screenshot/GIF here once you have one:
![OSKAR demo](docs/demo.gif)
-->

---

## Highlights

- 🎙️ **Full real-time voice loop** — speech-to-text → screen-aware LLM reasoning → streamed spoken reply, in one low-latency pipeline.
- ⚡ **~5–10s → under 3s response latency** via sentence-streaming TTS, parallelized transcription + screen capture, connection pre-warming, and LLM prompt caching.
- ✋ **Sub-300ms barge-in** — interrupt the assistant just by speaking; it stops instantly and listens.
- 👁️ **Screen vision** — answers questions about whatever you're looking at, with a **fail-closed privacy guard** that refuses to capture sensitive screens (password managers, incognito, banking).
- 🔒 **Encrypted at rest** — conversation history and API keys are encrypted with the OS credential store (Windows DPAPI via Electron `safeStorage`).
- 🗂️ **Local-first history** — searchable SQLite store with per-item / per-day delete and undo. Nothing is stored in the cloud.

---

## How it works

```mermaid
flowchart LR
    A[🎤 Microphone] -->|Web Audio + MediaRecorder| B[Voice Activity<br/>Detection]
    B -->|webm/opus| C[OpenAI<br/>Transcription]
    A -.captured at speech-end.-> D[Screen Capture<br/>+ Privacy Guard]
    C --> E[Anthropic Claude<br/>streaming + vision]
    D --> E
    E -->|sentence by sentence| F[ElevenLabs<br/>streaming TTS]
    F --> G[🔊 Gapless<br/>Playback]
    G -.barge-in: user speaks.-> B
```

The core engineering idea is **overlapping every stage that can be overlapped**:

- The **screenshot is captured the moment you stop speaking**, in parallel with transcription — so vision context is ready before the transcript even arrives.
- As Claude streams its reply, OSKAR **cuts it into sentences and sends each to text-to-speech immediately** — so the *first sentence is playing aloud while the model is still generating the rest*. First-audio no longer waits on full completion.
- Connections to all three providers are **pre-warmed** to eliminate per-request TLS handshakes, and the system prompt is **cached** to cut time-to-first-token.

Every stage is instrumented with per-turn timing telemetry (`speech-end → transcript → first-token → first-audio`) so latency is *measured*, not guessed.

---

## Features

**Conversation**
- Voice and text input modes (global hotkeys: `Ctrl+Shift+Space` for voice, `Ctrl+Shift+T` for text)
- Streaming replies rendered token-by-token in a conversation thread
- Screen-aware answers (Claude sees a screenshot of your active display)
- Conversation memory across turns; auto re-arms the mic for follow-ups
- Voice interruption (barge-in) with context truncation to what was actually spoken

**Reliability**
- Silence detection with hysteresis thresholds (won't cut you off mid-pause)
- Two-layer hallucination filter — rejects phantom transcripts from silence/ambient noise
- Abortable in-flight requests and graceful degradation when any provider fails

**Privacy & Security**
- Fail-closed privacy guard with a user-extensible blocklist (`privacy-blocklist.json`)
- API keys and sensitive DB columns encrypted at rest (DPAPI / `safeStorage`)
- Electron hardening: renderer sandbox, `contextIsolation`, strict CSP, and an IPC allowlist that rejects messages from untrusted senders
- Startup security audit line: `[security] db-encryption: on | key-storage: safeStorage | ipc-allowlist: N channels`

**Interface**
- Frameless, transparent, always-on-top card that morphs between idle pill and expanded states
- "Nocturne" design system — dark, WCAG-AA contrast, `prefers-reduced-motion` aware
- Live foreground-app context pill (knows which app you asked from)
- Draggable, position-remembering overlay

---

## Tech stack

| Layer | Technology |
|-------|------------|
| Shell | Electron, electron-vite |
| UI | React 19, TypeScript, plain CSS design tokens |
| Speech-to-text | OpenAI (`gpt-4o-mini-transcribe` / Whisper) |
| Reasoning | Anthropic Claude (streaming, vision) |
| Text-to-speech | ElevenLabs (streaming) |
| Audio | Web Audio API, `MediaRecorder` |
| Storage | SQLite (`better-sqlite3`), encrypted at rest |
| Security | Electron `safeStorage` (Windows DPAPI) |

---

## Getting started

### Prerequisites
- **Windows** 10/11
- **Node.js** v22+
- API keys for **OpenAI**, **Anthropic**, and **ElevenLabs**

### Setup

```bash
# 1. Clone and install
git clone https://github.com/karthikosa11/oskar.git
cd oskar
npm install

# 2. Create a .env file in the project root (see below)

# 3. Run
npm run dev
```

### Environment variables

Create a `.env` file in the project root:

```ini
OPENAI_API_KEY=sk-...
ANTHROPIC_API_KEY=sk-ant-...
ELEVENLABS_API_KEY=sk_...
ELEVENLABS_VOICE_ID=your_voice_id   # any premade ElevenLabs voice id
```

On first run, keys are migrated from `.env` into an encrypted store (`safeStorage`); `.env` remains a dev fallback. **Keys never leave your machine and are never committed** (`.env` and `secrets.json` are gitignored).

### Usage

- **`Ctrl+Shift+Space`** — open and start listening
- **`Ctrl+Shift+T`** — open in text-input mode
- **Speak while OSKAR is talking** — interrupt it (barge-in)
- **`Esc`** — close / stop
- Click the **history** icon to search, review, or delete past conversations

---

## Project structure

```
src/
├── main/                 # Electron main process (Node.js)
│   ├── index.ts          #   window, global hotkeys, orchestration
│   ├── db.ts             #   SQLite history (encrypted columns)
│   ├── crypto.ts         #   safeStorage field encryption
│   ├── secrets.ts        #   API-key vault (env → encrypted store)
│   └── foreground.ts     #   active-window context detection
├── preload/              # typed contextBridge (no nodeIntegration)
├── renderer/             # React UI
│   └── src/
│       ├── components/   #   IdlePill, ListeningCard, HistoryPanel
│       ├── hooks/        #   useVoiceRecorder, useBargeIn
│       ├── lib/          #   speechPlayer (sentence-streaming TTS)
│       └── styles/       #   Nocturne design tokens
└── shared/               # types + IPC channel definitions
```

---

## Architecture notes

- **Three-process isolation** (main / preload / renderer) with typed IPC contracts. The renderer runs sandboxed with zero Node access; all privileged work (APIs, filesystem, DB, screen capture) happens in main behind a validated IPC allowlist.
- **State machine** drives the UI: `idle → listening → thinking → speaking`, plus `interrupted`, text-input, and history modes.
- **Latency-first design** — see [How it works](#how-it-works). The pipeline is built around minimizing time-to-first-audio, the metric that makes a voice agent feel responsive.

---

## Disclaimer

OSKAR is a personal engineering project built to explore real-time voice-AI architecture. It calls paid third-party APIs (OpenAI, Anthropic, ElevenLabs) — usage is billed to your own accounts.

---

*Built by [karthikosa11](https://github.com/karthikosa11).*
