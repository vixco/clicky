// The engine renderer hosts the full push-to-talk pipeline, mirroring the
// CompanionManager state machine from the macOS app. It runs in a hidden
// BrowserWindow because it needs browser APIs (getUserMedia, WebSocket, fetch
// SSE, HTMLAudioElement) that the Node main process doesn't have.
//
// Flow (matches CompanionManager):
//   ptt-down  → cancel in-flight work, start mic + AssemblyAI, state=listening
//   ptt-up    → stop mic, ForceEndpoint, state=processing
//   final txt → screenshot all monitors → Claude (stream) → parse [POINT]
//               → if pointing: state=idle (triangle visible) + send point
//               → TTS speak → state=responding
//               → after TTS done + point cleared + 1s → state=idle, hide overlay

import { ipcRenderer } from "electron";
import { IPC, ClickyConfig, CompanionScreenCapture, CompanionVoiceState } from "../shared/types";
import { MicrophoneCapture } from "./audio";
import { AssemblyAITranscriptionSession } from "./assemblyai";
import { ClaudeClient, ConversationTurn } from "./claude";
import { TTSClient, ElevenLabsTTSClient, WindowsSpeechTTSClient } from "./tts";
import { companionVoiceResponseSystemPrompt } from "./prompts";
import { parseResponse } from "./actionParser";

const TRANSIENT_HIDE_DELAY_MS = 1000; // 1s pause after everything finishes
const MAX_CONVERSATION_TURNS = 10;

class CompanionEngine {
  private config!: ClickyConfig;
  private claude!: ClaudeClient;
  private tts!: TTSClient;

  private micCapture: MicrophoneCapture | null = null;
  private transcriptionSession: AssemblyAITranscriptionSession | null = null;

  private voiceState: CompanionVoiceState = "idle";
  private conversationHistory: ConversationTurn[] = [];

  private currentResponseAbort: AbortController | null = null;
  private transientHideTimer: ReturnType<typeof setTimeout> | null = null;
  private pointIsActive = false;

  // Guards against a final transcript arriving for an interaction the user
  // already canceled by starting a new one.
  private interactionToken = 0;
  // The interaction token a Windows STT transcript is expected for, or null when
  // none is pending. Set on push-to-talk release, cleared on a new press.
  private pendingWindowsSttToken: number | null = null;
  // Whether the push-to-talk chord is physically held right now. Lets the slow
  // async setup detect that the key was already released mid-startup (the up
  // handler bails early in that window because the state isn't "listening" yet).
  private isPushToTalkKeyDown = false;

  // Windows STT path: the microphone is opened ONCE and kept warm so recording
  // starts the instant the key goes down — opening getUserMedia per press takes
  // ~500ms, which clipped the user's first word. While idle the chunks are
  // simply not routed anywhere (warmMicRoutingActive=false).
  private warmMic: MicrophoneCapture | null = null;
  private warmMicRoutingActive = false;

  async initialize(): Promise<void> {
    this.config = (await ipcRenderer.invoke(IPC.EngineConfig)) as ClickyConfig;
    this.claude = new ClaudeClient(this.config.workerBaseUrl, this.config.defaultModel);
    // Pick the TTS backend: offline Windows voices by default, ElevenLabs if set.
    this.tts =
      this.config.ttsProvider === "elevenlabs"
        ? new ElevenLabsTTSClient(this.config.workerBaseUrl)
        : new WindowsSpeechTTSClient(this.config.ttsVoice);

    ipcRenderer.on(IPC.PushToTalkDown, () => this.handlePushToTalkDown());
    ipcRenderer.on(IPC.PushToTalkUp, () => this.handlePushToTalkUp());
    ipcRenderer.on(IPC.SetModel, (_event, model: string) => {
      this.claude.model = model;
    });
    ipcRenderer.on(IPC.CancelResponse, () => this.cancelInFlightResponse());
    // The overlay reports (via main) once the cursor has flown to the target and
    // returned, which lets waitForCompletionThenIdle proceed.
    ipcRenderer.on("point-finished", () => {
      this.pointIsActive = false;
    });
    // Windows offline STT delivers its final transcript from the main process.
    // Only accept it if we're still waiting on one for the current interaction —
    // a transcript from an interaction the user already superseded is dropped.
    ipcRenderer.on(IPC.WindowsTranscript, (_event, text: string) => {
      if (this.pendingWindowsSttToken === null) return;
      const token = this.pendingWindowsSttToken;
      this.pendingWindowsSttToken = null;
      this.handleFinalTranscript(text, token);
    });
    // Self-test hook (CLICKY_SELFTEST=1): feeds a transcript straight into the
    // pipeline as a fresh interaction, bypassing the pending-token guard.
    ipcRenderer.on("selftest-transcript", (_event, text: string) => {
      const token = ++this.interactionToken;
      this.handleFinalTranscript(text, token);
    });

    ipcRenderer.send(IPC.EngineReady);
    this.log("engine ready");
  }

  private log(message: string): void {
    ipcRenderer.send(IPC.EngineLog, message);
  }

  private setState(state: CompanionVoiceState): void {
    this.voiceState = state;
    ipcRenderer.send(IPC.StateChanged, state);
  }

  // ── Push-to-talk press ────────────────────────────────────────────────────
  private async handlePushToTalkDown(): Promise<void> {
    // Cancel pending transient hide + any in-progress response/TTS so a new
    // press always starts clean (CompanionManager.PRESSED).
    if (this.transientHideTimer) {
      clearTimeout(this.transientHideTimer);
      this.transientHideTimer = null;
    }
    this.cancelInFlightResponse();
    this.clearPoint();

    // Tell main to show the overlay transiently if the persistent cursor is off.
    ipcRenderer.send(IPC.ShowOverlayTransient);

    const token = ++this.interactionToken;
    this.isPushToTalkKeyDown = true;
    // A new press invalidates any transcript still owed to a prior interaction.
    this.pendingWindowsSttToken = null;

    if (this.config.transcriptionProvider === "windows") {
      // Offline Windows STT: recognition runs in the main process, but the
      // AUDIO comes from our Chromium mic capture (getUserMedia picks the right
      // device and applies noise suppression — SAPI's own device selection
      // captures silence on many machines). Chunks stream to main over IPC and
      // into the recognizer's stdin; the same capture drives the waveform.
      ipcRenderer.send(IPC.WindowsSttStart);
      this.setState("listening");
      try {
        if (!this.warmMic) {
          // First press: open the mic and keep it warm forever after. Routing
          // decides whether chunks actually go anywhere.
          const warmMic = new MicrophoneCapture({
            onPcmChunk: (chunk) => {
              if (this.warmMicRoutingActive) {
                ipcRenderer.send(IPC.WindowsSttAudio, new Uint8Array(chunk));
              }
            },
            onAudioLevel: (level) => {
              if (this.warmMicRoutingActive) {
                ipcRenderer.send(IPC.AudioLevel, level);
              }
            },
          });
          await warmMic.start();
          this.warmMic = warmMic;
        }
        // The user may have released while the mic was opening on this very
        // first press: the up handler already ran (state left "listening"), so
        // don't start routing audio that nobody will stop.
        if (token !== this.interactionToken || this.voiceState !== "listening") {
          return;
        }
        this.warmMicRoutingActive = true;
      } catch (error) {
        this.log(`mic capture failed: ${(error as Error).message}`);
        // Without mic audio the recognizer can't hear anything — fail the
        // interaction cleanly instead of pretending to listen.
        ipcRenderer.send(IPC.WindowsSttStop);
        this.setState("idle");
        this.scheduleTransientHide();
      }
      return;
    }

    // AssemblyAI streaming path (requires the Worker).
    try {
      const transcriptionSession = new AssemblyAITranscriptionSession({
        onTranscriptUpdate: (partial) => {
          if (token === this.interactionToken) {
            ipcRenderer.send(IPC.TranscriptUpdate, partial);
          }
        },
        onFinalTranscriptReady: (finalText) => {
          if (token === this.interactionToken) {
            this.handleFinalTranscript(finalText, token);
          }
        },
        onError: (error) => this.log(`assemblyai error: ${error.message}`),
      });
      await transcriptionSession.start(this.config.workerBaseUrl);
      if (token !== this.interactionToken) {
        // A newer press arrived while the websocket was connecting.
        transcriptionSession.stop();
        return;
      }
      this.transcriptionSession = transcriptionSession;

      const micCapture = new MicrophoneCapture({
        onPcmChunk: (chunk) => this.transcriptionSession?.sendAudioChunk(chunk),
        onAudioLevel: (level) => ipcRenderer.send(IPC.AudioLevel, level),
      });
      await micCapture.start();
      if (token !== this.interactionToken) {
        // Superseded during mic startup — release everything we just opened.
        await micCapture.stop().catch(() => undefined);
        transcriptionSession.stop();
        return;
      }
      this.micCapture = micCapture;

      this.setState("listening");

      // The chord may have been released while the websocket/mic were starting
      // up — the up handler bailed then (state wasn't "listening" yet), so run
      // the release path now to finalize instead of recording forever.
      if (!this.isPushToTalkKeyDown) {
        await this.handlePushToTalkUp();
      }
    } catch (error) {
      this.log(`failed to start listening: ${(error as Error).message}`);
      await this.teardownCapture();
      this.setState("idle");
    }
  }

  // ── Push-to-talk release ──────────────────────────────────────────────────
  private async handlePushToTalkUp(): Promise<void> {
    // Record the physical release even when we bail below — the still-running
    // setup in handlePushToTalkDown checks this flag once it finishes.
    this.isPushToTalkKeyDown = false;
    if (this.voiceState !== "listening") return;
    this.setState("processing");

    if (this.config.transcriptionProvider === "windows") {
      // Stop routing mic chunks (the warm mic itself stays open for the next
      // press), then ask main to finalize the recognizer — it pads trailing
      // silence and closes the audio stream. The transcript comes back over
      // IPC.WindowsTranscript and is only accepted while this token is pending.
      this.pendingWindowsSttToken = this.interactionToken;
      this.warmMicRoutingActive = false;
      ipcRenderer.send(IPC.AudioLevel, 0);
      ipcRenderer.send(IPC.WindowsSttStop);
      return;
    }

    // Stop the mic but keep the session open briefly so AssemblyAI can deliver
    // the formatted final turn.
    if (this.micCapture) {
      await this.micCapture.stop();
      this.micCapture = null;
    }
    this.transcriptionSession?.requestFinalTranscript();
  }

  // ── Final transcript → Claude → TTS → pointing ────────────────────────────
  private async handleFinalTranscript(transcript: string, token: number): Promise<void> {
    if (token !== this.interactionToken) return;

    // Close the transcription session now that we have the text.
    this.transcriptionSession?.stop();
    this.transcriptionSession = null;

    const trimmed = transcript.trim();
    this.log(`transcript (${trimmed.length} chars): "${trimmed.slice(0, 80)}"`);
    if (trimmed.length === 0) {
      // Tell the user we heard nothing instead of failing silently — without
      // this, a missed recognition is indistinguishable from a dead app.
      try {
        await this.tts.speakText("i didn't catch that, try again", undefined);
      } catch {
        /* feedback is best-effort */
      }
      this.setState("idle");
      this.waitForCompletionThenIdle(token);
      return;
    }

    this.setState("processing");

    const abort = new AbortController();
    this.currentResponseAbort = abort;

    let fullResponse = "";
    try {
      if (this.config.chatProvider === "claude-code") {
        // Claude Code path: main captures screenshots, runs the Agent SDK using
        // the user's Claude Code login, and returns the full text. The invoke is
        // raced against our abort signal — the SDK's interrupt() (sent via
        // ClaudeCodeCancel) can take a while to settle the underlying promise,
        // and a new push-to-talk must not stay blocked on the old response.
        fullResponse = await raceWithAbort(
          ipcRenderer.invoke(IPC.ClaudeCodeChat, {
            conversationHistory: this.conversationHistory,
            userPrompt: trimmed,
          }) as Promise<string>,
          abort.signal
        );
      } else {
        // API path: capture screenshots here, then stream from the Worker /chat.
        let screenCaptures: CompanionScreenCapture[] = [];
        try {
          screenCaptures = (await ipcRenderer.invoke(
            IPC.RequestScreenshots
          )) as CompanionScreenCapture[];
        } catch (error) {
          this.log(`screenshot capture failed: ${(error as Error).message}`);
        }
        fullResponse = await this.claude.analyzeImageStreaming({
          screenCaptures,
          systemPrompt: companionVoiceResponseSystemPrompt,
          conversationHistory: this.conversationHistory,
          userPrompt: trimmed,
          onTextChunk: () => {
            /* no streaming UI in the overlay; spoken via TTS once complete */
          },
          signal: abort.signal,
        });
      }
    } catch (error) {
      if (abort.signal.aborted) return;
      this.log(`chat error: ${(error as Error).message}`);
      this.setState("idle");
      this.scheduleTransientHide();
      return;
    }

    if (token !== this.interactionToken) return;

    this.log(`claude response (${fullResponse.length} chars): "${fullResponse.slice(0, 80)}"`);
    const parsed = parseResponse(fullResponse);
    this.log(`actions: ${parsed.actions.map((a) => a.kind).join(",") || "none"}`);

    // Record the turn (spoken text only, tags stripped), capped at 10.
    this.conversationHistory.push({
      userTranscript: trimmed,
      assistantResponse: parsed.spokenText,
    });
    if (this.conversationHistory.length > MAX_CONVERSATION_TURNS) {
      this.conversationHistory.splice(
        0,
        this.conversationHistory.length - MAX_CONVERSATION_TURNS
      );
    }

    const hasMouseAction = parsed.actions.some(
      (a) => a.kind === "point" || a.kind === "click" || a.kind === "doubleclick"
    );
    // Flip to idle first so the triangle is visible before any flight animation,
    // matching the macOS ordering.
    if (hasMouseAction) {
      this.pointIsActive = true;
      this.setState("idle");
    }

    // Speak the response first (it narrates what's about to happen), then run
    // the actions in order. speakText resolves once playback starts.
    try {
      if (parsed.spokenText.length > 0) {
        await this.tts.speakText(parsed.spokenText, abort.signal);
        this.log("tts playing");
        if (!hasMouseAction) this.setState("responding");
      }
    } catch (error) {
      if (!abort.signal.aborted) this.log(`tts error: ${(error as Error).message}`);
    }

    // Execute control actions sequentially. Pure "point" actions go through the
    // legacy PointTo path (fly + bubble + fly back); the rest go to main's
    // PerformAction which flies the cursor and performs the real OS input.
    for (const action of parsed.actions) {
      if (token !== this.interactionToken) return;
      if (action.kind === "point") {
        ipcRenderer.send(IPC.PointTo, {
          coordinate: { x: action.x, y: action.y },
          screenNumber: action.screenNumber,
          label: action.label,
        });
      } else {
        try {
          await ipcRenderer.invoke(IPC.PerformAction, action);
        } catch (error) {
          this.log(`action ${action.kind} failed: ${(error as Error).message}`);
        }
      }
    }

    this.waitForCompletionThenIdle(token);
  }

  // Polls until TTS playback finishes and any pointing animation clears, then
  // pauses 1s and returns to idle (CompanionManager.scheduleTransientHide).
  private async waitForCompletionThenIdle(token: number): Promise<void> {
    while (this.tts.isPlaying) {
      await delay(200);
      if (token !== this.interactionToken) return;
    }
    while (this.pointIsActive) {
      await delay(200);
      if (token !== this.interactionToken) return;
    }
    await delay(TRANSIENT_HIDE_DELAY_MS);
    if (token !== this.interactionToken) return;

    this.setState("idle");
    this.scheduleTransientHide();
  }

  private scheduleTransientHide(): void {
    if (this.transientHideTimer) clearTimeout(this.transientHideTimer);
    this.transientHideTimer = setTimeout(() => {
      ipcRenderer.send(IPC.HideOverlay);
    }, TRANSIENT_HIDE_DELAY_MS);
  }

  private clearPoint(): void {
    this.pointIsActive = false;
    ipcRenderer.send(IPC.ClearPoint);
  }

  private cancelInFlightResponse(): void {
    if (this.currentResponseAbort) {
      this.currentResponseAbort.abort();
      this.currentResponseAbort = null;
    }
    // The Claude Code query runs in main and can't see our AbortController, so
    // tell main to interrupt it explicitly.
    if (this.config?.chatProvider === "claude-code") {
      ipcRenderer.send(IPC.ClaudeCodeCancel);
    }
    this.tts.stopPlayback();
  }

  private async teardownCapture(): Promise<void> {
    if (this.micCapture) {
      await this.micCapture.stop().catch(() => undefined);
      this.micCapture = null;
    }
    if (this.transcriptionSession) {
      this.transcriptionSession.stop();
      this.transcriptionSession = null;
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/// Resolves with `promise`, or rejects as soon as `signal` aborts — whichever
/// comes first. The underlying work keeps running (it's interrupted separately
/// via ClaudeCodeCancel); this just unblocks the caller immediately.
function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

const engine = new CompanionEngine();
engine.initialize().catch((error) => {
  console.error("engine init failed", error);
});
