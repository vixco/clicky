# Clicky for Windows

A Windows port of [Clicky](../README.md) — the AI teacher that lives next to your
cursor — rebuilt in **Electron + TypeScript**. It talks to the **same Cloudflare
Worker** (`../worker/`) as the macOS app, so no API logic changes are needed on
the backend.

The macOS app is a native SwiftUI/AppKit app and can't run on Windows, so this is
a from-scratch rebuild of the desktop client that reproduces the original
behavior: push-to-talk, screenshot → Claude, streaming reply, ElevenLabs voice,
and the blue triangle cursor that flies to and points at on-screen elements.

## No Worker, no API keys (default)

Out of the box Clicky needs **no Cloudflare Worker and no API keys**. Each of the
three pieces has a keyless default, switchable in [`config.json`](config.json):

| Step | Default (keyless) | Worker-backed alternative |
| ---- | ----------------- | ------------------------- |
| **Chat / vision** (`chatProvider`) | `claude-code` — Claude Agent SDK using your **Claude Code login** | `api` — Anthropic Messages API via Worker `/chat` |
| **Speech-to-text** (`transcriptionProvider`) | `windows` — offline **Windows System.Speech** dictation | `assemblyai` — streaming via Worker `/transcribe-token` |
| **Text-to-speech** (`ttsProvider`) | `windows` — offline **Windows SAPI voices** (David/Zira) | `elevenlabs` — via Worker `/tts` |

With the defaults, the only requirement is being **logged into Claude Code**. The
Agent SDK ships a bundled `claude.exe` for Windows and reuses your Claude Code
credentials, so chat works with no key.

You only need the Cloudflare Worker (and `workerBaseUrl` in config) if you switch
one of these to a Worker-backed alternative — e.g. ElevenLabs for nicer voices or
AssemblyAI for higher-accuracy streaming transcription. The app only shows the
"Worker URL not set" warning when a chosen provider actually needs it.

## How it maps to the macOS app

| macOS (Swift)                    | Windows (Electron)                                  |
| -------------------------------- | --------------------------------------------------- |
| `NSStatusItem` menu bar          | Electron `Tray` (triangle icon drawn at runtime)    |
| `NSPanel` control panel          | frameless `BrowserWindow` (`src/panel`)             |
| `NSPanel` cursor overlay         | transparent click-through `BrowserWindow` per monitor (`src/overlay`) |
| `CGEvent` tap (ctrl+option)      | `uiohook-napi` global hook (**Ctrl + Alt**)         |
| `ScreenCaptureKit`               | `desktopCapturer` (JPEG 0.8, max 1280px)            |
| `AVAudioEngine` mic              | Web Audio `getUserMedia` → PCM16 16kHz              |
| AssemblyAI websocket             | same protocol, browser `WebSocket` (`src/engine/assemblyai.ts`) |
| `ClaudeAPI` (Anthropic API)      | **Claude Code** via Agent SDK (`src/main/claudeCode.ts`), or the API via `src/engine/claude.ts` |
| `ElevenLabsTTSClient`            | `fetch` + `HTMLAudioElement` (`src/engine/tts.ts`)  |
| `CompanionManager` state machine | `src/engine/engine.ts`                              |

The system prompt, the `[POINT:x,y:label:screenN]` tag grammar and regex, the
screenshot labels, the conversation-history handling, and all animation/design
constants are ported **verbatim** so behavior matches the original.

> **Note on the shortcut:** the Mac uses **Ctrl + Option**. On Windows, Option =
> **Alt**, so push-to-talk is **Ctrl + Alt** (hold to talk, release to send).

## Prerequisites

- Windows 10/11 (x64)
- Node.js 18+ (tested on 22)
- **Be logged into Claude Code** on this machine (the only hard requirement with
  default settings). If you use Claude Code already, you're set; otherwise run
  `claude` once and authenticate. The Agent SDK reuses those credentials.
- **No Cloudflare Worker or API keys needed** for the default config. You only
  need a deployed Worker from [`../worker`](../worker) if you switch
  `transcriptionProvider`, `ttsProvider`, or `chatProvider` to a Worker-backed
  option — see [No Worker, no API keys](#no-worker-no-api-keys-default) above.

## Setup

1. **(Optional) configure providers.** The defaults in [`config.json`](config.json)
   need no Worker or keys — leave them as-is to use Claude Code + offline Windows
   speech:

   ```json
   {
     "chatProvider": "claude-code",
     "transcriptionProvider": "windows",
     "ttsProvider": "windows",
     "workerBaseUrl": "",
     "defaultModel": "claude-sonnet-4-6"
   }
   ```

   Only set `workerBaseUrl` (and switch a provider) if you want the
   Worker-backed alternatives (ElevenLabs / AssemblyAI / Anthropic API).

   **Language (Dutch etc.):** the offline Windows speech engines default to your
   system language packs. Set `"sttCulture": "nl-NL"` to recognize Dutch speech
   (requires the Dutch speech pack: Settings → Time & Language → Speech) and
   `"ttsVoice": "Frank"` (or any installed voice name) for a Dutch reply voice.

   For local Worker dev (`npx wrangler dev` in `../worker`), use
   `http://localhost:8787`.

2. **Install and run:**

   ```bash
   cd windows-app
   npm install
   npm start
   ```

   `npm start` compiles TypeScript (`dist/`) and launches Electron. The app has
   **no taskbar window** — look for the triangle icon in the system tray. Click it
   to open the control panel, then hold **Ctrl + Alt** and talk.

3. **Package an installer** (optional):

   ```bash
   npm run package    # electron-builder → NSIS installer in dist-installer/
   ```

## Auto-update

The installed app checks the [GitHub Releases of `vixco/clicky`](https://github.com/vixco/clicky/releases)
every 4 hours (and ~30s after launch) via `electron-updater`. When a newer
version is found it downloads in the background, shows a notification, and
installs silently the next time Clicky quits. Dev runs (`npm start`) skip this.

**Releasing a new version:**

1. Bump `version` in `package.json` (e.g. `1.2.0`).
2. `npm run package` — produces three artifacts in `dist-installer/`:
   `Clicky Setup <version>.exe`, the `.blockmap`, and `latest.yml`.
3. Publish them as a GitHub release tagged `v<version>`:

   ```bash
   gh release create v1.2.0 --repo vixco/clicky --title "Clicky 1.2.0" \
     "dist-installer/Clicky Setup 1.2.0.exe" \
     "dist-installer/Clicky Setup 1.2.0.exe.blockmap" \
     "dist-installer/latest.yml"
   ```

   `latest.yml` is the update manifest — without it installed apps can't see the
   release. The release must be published (not a draft).

## Project structure

```
src/
  main/            # Electron main process (Node)
    main.ts          # entry, IPC routing, point-coordinate resolution
    windows.ts       # engine / panel / overlay window lifecycle
    tray + trayIcon  # system tray and runtime-drawn triangle icon
    shortcut.ts      # Ctrl+Alt push-to-talk via uiohook-napi
    screenshot.ts    # multi-monitor capture (JPEG 0.8, max 1280px)
    claudeCode.ts    # Claude Code chat provider (Agent SDK, uses your login)
  engine/          # hidden renderer: the whole voice pipeline
    engine.ts        # CompanionManager state machine
    audio.ts         # mic capture → PCM16 + waveform level
    assemblyai.ts    # AssemblyAI v3 streaming transcription
    claude.ts        # Claude vision SSE streaming
    tts.ts           # ElevenLabs TTS playback
    prompts.ts       # system prompt (verbatim from macOS)
    pointParser.ts   # [POINT:...] tag parser (verbatim regex)
  panel/           # tray dropdown control panel UI
  overlay/         # transparent cursor overlay (triangle, waveform, bubble, flight)
  shared/          # types, IPC channel names, design tokens (design.css)
```

## What's implemented vs. the macOS app

**Full parity:** tray app, Ctrl+Alt push-to-talk, multi-monitor screenshots,
Claude streaming with the exact system prompt, AssemblyAI streaming
transcription, ElevenLabs TTS, the `[POINT]` pointing pipeline with the animated
blue triangle (bezier flight, waveform, response bubble), model switching
(Sonnet/Opus), and conversation memory.

**Intentionally dropped (macOS-specific):** the OpenAI and Apple-Speech
transcription fallbacks (the macOS app defaults to AssemblyAI anyway), Sparkle
auto-update, and PostHog analytics. The onboarding flow is simplified to a
single "hold Ctrl+Alt to talk" panel.

## Troubleshooting

- **Nothing happens on Ctrl+Alt:** `uiohook-napi` needs its native binary; if
  `npm install` couldn't fetch the `win32-x64` prebuild, run `npm rebuild
  uiohook-napi`. Some security tools flag global keyboard hooks — allow it.
- **No voice / "token" errors:** your `workerBaseUrl` is wrong or the Worker
  secrets aren't set. Test the Worker directly first.
- **Chat says auth/login error (claude-code mode):** you're not logged into
  Claude Code on this machine. Run `claude` once and authenticate, then retry —
  or switch `chatProvider` to `"api"` and set `ANTHROPIC_API_KEY` on the Worker.
- **Mic denied:** grant microphone access to the app in Windows Settings →
  Privacy → Microphone.
