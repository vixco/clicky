// Shared types passed across the main process and the renderer windows
// (engine / panel / overlay) over Electron IPC.

/// The four voice states, mirroring the macOS `CompanionVoiceState` enum.
/// idle → listening → processing → responding → idle
export type CompanionVoiceState = "idle" | "listening" | "processing" | "responding";

/// A single captured monitor screenshot plus the metadata Claude needs to
/// reason about coordinates. Mirrors the macOS `CompanionScreenCapture` struct.
export interface CompanionScreenCapture {
  /// Base64-encoded JPEG (no data: prefix).
  imageBase64: string;
  /// Human-readable label sent to Claude, e.g.
  /// "screen 1 of 2 — cursor is on this screen (primary focus)".
  label: string;
  /// True when the OS cursor is currently on this display.
  isCursorScreen: boolean;
  /// 1-based screen number used by the [POINT:...:screenN] tag.
  screenNumber: number;
  /// Logical (DIP) bounds of this display in the global virtual-desktop space.
  /// Used to position the overlay cursor on the correct monitor.
  displayBounds: { x: number; y: number; width: number; height: number };
  /// Pixel dimensions of the JPEG actually sent to Claude. Claude is told to
  /// treat these as the coordinate space for its [POINT:x,y] tags.
  screenshotWidthInPixels: number;
  screenshotHeightInPixels: number;
}

/// Parsed result of a Claude response containing an optional pointing tag.
/// Mirrors the macOS `PointingParseResult`.
export interface PointingParseResult {
  /// Response text with the trailing [POINT:...] tag stripped — this is what
  /// gets spoken by TTS.
  spokenText: string;
  /// Pixel coordinate in the target screenshot's space, or null.
  coordinate: { x: number; y: number } | null;
  /// Short 1-3 word element description shown in the cursor bubble.
  elementLabel: string | null;
  /// 1-based screen number the coordinate refers to. Null means "cursor's
  /// screen" (the macOS default when the tag omits :screenN).
  screenNumber: number | null;
}

/// A resolved pointing target ready for the overlay to animate toward, in the
/// coordinate space of the target display's overlay window (top-left origin).
export interface ResolvedPointingTarget {
  /// Logical (DIP) point within the target display's overlay window.
  localX: number;
  localY: number;
  /// The screen number the overlay window belongs to.
  screenNumber: number;
  /// The element label shown in the bubble.
  label: string;
}

/// App-wide config loaded from config.json.
export interface ClickyConfig {
  workerBaseUrl: string;
  /// Speech-to-text backend:
  ///   "windows"    — offline Windows System.Speech (no Worker, no keys)
  ///   "assemblyai" — AssemblyAI streaming via the Worker /transcribe-token
  transcriptionProvider: "windows" | "assemblyai";
  /// Text-to-speech backend:
  ///   "windows"    — offline Windows SAPI voices via speechSynthesis (no Worker)
  ///   "elevenlabs" — ElevenLabs via the Worker /tts
  ttsProvider: "windows" | "elevenlabs";
  defaultModel: string;
  /// Where the chat/vision step runs:
  ///   "claude-code" — via the Claude Agent SDK using the user's Claude Code
  ///                   login (no API key / Worker /chat needed)
  ///   "api"         — via the Anthropic Messages API through the Worker /chat
  chatProvider: "claude-code" | "api";
  /// Culture for the offline Windows recognizer, e.g. "nl-NL" or "en-US".
  /// Empty string = use the system default recognizer. Requires the matching
  /// Windows speech language pack to be installed.
  sttCulture: string;
  /// Preferred Windows TTS voice, matched as a case-insensitive substring of the
  /// voice name (e.g. "Frank" for a Dutch voice). Empty = system default voice.
  ttsVoice: string;
}

/// True when the chosen providers require the Cloudflare Worker. With the
/// all-Windows defaults (claude-code + windows STT + windows TTS) this is false,
/// so no Worker is needed at all.
export function isWorkerRequired(config: ClickyConfig): boolean {
  return (
    config.chatProvider === "api" ||
    config.transcriptionProvider === "assemblyai" ||
    config.ttsProvider === "elevenlabs"
  );
}

/// IPC channel names, centralized so main and renderers never drift.
export const IPC = {
  // main → engine
  PushToTalkDown: "ptt-down",
  PushToTalkUp: "ptt-up",
  ScreenshotsResult: "screenshots-result",
  EngineConfig: "engine-config",
  SetModel: "set-model",
  CancelResponse: "cancel-response",
  ClaudeCodeChunk: "claude-code-chunk",

  // engine → main
  RequestScreenshots: "request-screenshots",
  ClaudeCodeChat: "claude-code-chat",
  ClaudeCodeCancel: "claude-code-cancel",
  WindowsSttStart: "windows-stt-start",
  WindowsSttStop: "windows-stt-stop",
  WindowsSttAudio: "windows-stt-audio",
  // main → engine
  WindowsTranscript: "windows-transcript",
  StateChanged: "state-changed",
  TranscriptUpdate: "transcript-update",
  PointTo: "point-to",
  ClearPoint: "clear-point",
  AudioLevel: "audio-level",
  ShowOverlayTransient: "show-overlay-transient",
  HideOverlay: "hide-overlay",
  EngineLog: "engine-log",
  EngineReady: "engine-ready",
  // engine → main: execute a control action (click / type / key / open). Mouse
  // actions are routed through the overlay first (cursor flies there) and then
  // the physical input fires.
  PerformAction: "perform-action",

  // main → overlay
  OverlayState: "overlay-state",
  OverlayPoint: "overlay-point",
  OverlayClearPoint: "overlay-clear-point",
  OverlayAudioLevel: "overlay-audio-level",
  OverlayShow: "overlay-show",
  OverlayHide: "overlay-hide",
  OverlayInit: "overlay-init",

  // main ↔ panel
  PanelState: "panel-state",
  PanelSetModel: "panel-set-model",
  PanelQuit: "panel-quit",
  PanelClose: "panel-close",
  PanelReady: "panel-ready",
} as const;
