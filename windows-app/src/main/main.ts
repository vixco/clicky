// Clicky for Windows — main process entry point.
//
// Responsibilities (the Windows equivalent of CompanionAppDelegate +
// MenuBarPanelManager glue):
//   • create the engine / panel / overlay windows
//   • own the system tray
//   • run the global push-to-talk hook and forward press/release to the engine
//   • serve screenshots to the engine on demand
//   • resolve Claude's [POINT] pixel coordinates to the correct monitor and
//     forward them to that monitor's overlay window
//   • relay voice-state and audio-level updates to the overlays and panel

import { app, ipcMain, screen, Tray, Menu, systemPreferences, session } from "electron";
import * as fs from "fs";
import * as path from "path";
import { WindowManager } from "./windows";
import { PushToTalkMonitor } from "./shortcut";
import { captureAllScreensAsJPEG } from "./screenshot";
import { createTrayIcon } from "./trayIcon";
import { runClaudeCodeChat, cancelClaudeCodeChat } from "./claudeCode";
import { WindowsSpeechRecognizer } from "./windowsSpeech";
import { InputInjector } from "./inputInjector";
import { ClickyAction } from "../engine/actionParser";
import { setupAutoUpdater } from "./updater";
import { logToFile } from "./logger";
import { runSelfTestIfRequested, noteSttTranscriptForSelfTest } from "./selftest";
import { ConversationTurn } from "../engine/claude";
import { ClickyConfig, CompanionScreenCapture, IPC, isWorkerRequired } from "../shared/types";

// Single-instance lock — a second launch just focuses the existing tray app.
if (!app.requestSingleInstanceLock()) {
  app.quit();
}

let windowManager: WindowManager;
let pushToTalkMonitor: PushToTalkMonitor | null = null;
let tray: Tray | null = null;
let config: ClickyConfig;

// When the persistent cursor is off (default), the overlay is shown transiently
// for the duration of each interaction. Mirrors `isClickyCursorEnabled`.
let persistentCursorEnabled = false;

// The currently selected Claude model, kept in sync with the panel so the
// Claude Code chat provider (which runs here in main) uses the right one.
let currentModel = "claude-sonnet-4-6";

// Cache of the most recent screenshots, keyed by screenNumber, so PointTo can
// map pixel coordinates back to a monitor without re-capturing.
let lastScreenCaptures = new Map<number, CompanionScreenCapture>();

// Offline Windows speech recognizer (used when transcriptionProvider is "windows").
const windowsSpeechRecognizer = new WindowsSpeechRecognizer();

// Real OS input (clicks, typing, key presses) and app launching.
const inputInjector = new InputInjector();

function loadConfig(): ClickyConfig {
  const configPath = path.join(app.getAppPath(), "config.json");
  try {
    const raw = fs.readFileSync(configPath, "utf-8");
    const parsed = JSON.parse(raw);
    return {
      workerBaseUrl: parsed.workerBaseUrl ?? "",
      transcriptionProvider: parsed.transcriptionProvider === "assemblyai" ? "assemblyai" : "windows",
      ttsProvider: parsed.ttsProvider === "elevenlabs" ? "elevenlabs" : "windows",
      defaultModel: parsed.defaultModel ?? "claude-sonnet-4-6",
      chatProvider: parsed.chatProvider === "api" ? "api" : "claude-code",
      sttCulture: typeof parsed.sttCulture === "string" ? parsed.sttCulture : "",
      ttsVoice: typeof parsed.ttsVoice === "string" ? parsed.ttsVoice : "",
    };
  } catch {
    return {
      workerBaseUrl: "",
      transcriptionProvider: "windows",
      ttsProvider: "windows",
      defaultModel: "claude-sonnet-4-6",
      chatProvider: "claude-code",
      sttCulture: "",
      ttsVoice: "",
    };
  }
}

app.whenReady().then(async () => {
  config = loadConfig();
  currentModel = config.defaultModel;

  // Proactively prompt for microphone access on Windows so the first push-to-talk
  // isn't silently denied.
  try {
    await systemPreferences.askForMediaAccess?.("microphone");
  } catch {
    /* not available on this platform */
  }

  // Grant the engine window microphone access when it calls getUserMedia.
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(permission === "media");
  });

  windowManager = new WindowManager();
  createEngineWindowWithRecovery();
  windowManager.createPanelWindow();
  createOverlays();

  // Recreate the overlays whenever the monitor layout changes — otherwise they
  // keep covering displays that no longer exist (or miss new ones).
  screen.on("display-added", () => recreateOverlays());
  screen.on("display-removed", () => recreateOverlays());
  screen.on("display-metrics-changed", () => recreateOverlays());

  setupTray();
  setupIpc();
  setupPushToTalk();
  setupAutoUpdater();
  runSelfTestIfRequested(() => windowManager.engineWindow);

  // No dock/taskbar presence — this is a tray-only app (LSUIElement equivalent).
  app.dock?.hide?.();
});

// Keep running when all windows are "closed" — the app lives in the tray.
// Subscribing to this event (without calling app.quit) prevents the default
// quit-on-last-window behavior on Windows.
app.on("window-all-closed", () => {
  /* intentionally empty: stay alive in the tray */
});

app.on("second-instance", () => {
  windowManager?.togglePanel(tray?.getBounds());
});

function createOverlays(): void {
  windowManager.createOverlayWindows((overlayWindow, screenNumber) => {
    overlayWindow.webContents.send(IPC.OverlayInit, { screenNumber });
  });
}

// Creates the engine window and re-creates it if its renderer ever crashes, so
// push-to-talk keeps working instead of silently sending events to a dead
// window. The recovery handler re-attaches itself to each new instance.
function createEngineWindowWithRecovery(): void {
  const engineWindow = windowManager.createEngineWindow();
  engineWindow.webContents.on("render-process-gone", (_event, details) => {
    console.error("[engine] renderer gone:", details.reason, "— recreating");
    if (!engineWindow.isDestroyed()) {
      engineWindow.destroy();
    }
    createEngineWindowWithRecovery();
  });
}

// Debounced overlay rebuild — display-metrics-changed can fire in bursts while
// Windows settles a resolution/monitor change.
let overlayRebuildTimer: ReturnType<typeof setTimeout> | null = null;
function recreateOverlays(): void {
  if (overlayRebuildTimer) clearTimeout(overlayRebuildTimer);
  overlayRebuildTimer = setTimeout(() => {
    windowManager.destroyOverlayWindows();
    createOverlays();
    if (persistentCursorEnabled) showOverlays();
  }, 500);
}

function setupTray(): void {
  tray = new Tray(createTrayIcon());
  tray.setToolTip("Clicky — hold Ctrl+Alt to talk");

  // Left-click toggles the panel; right-click shows a minimal context menu.
  tray.on("click", () => windowManager.togglePanel(tray?.getBounds()));
  const contextMenu = Menu.buildFromTemplate([
    { label: "Open Clicky", click: () => windowManager.showPanelNearTray(tray?.getBounds()) },
    {
      label: "Show cursor always",
      type: "checkbox",
      checked: persistentCursorEnabled,
      click: (item) => setPersistentCursor(item.checked),
    },
    {
      label: "Start with Windows",
      type: "checkbox",
      checked: app.getLoginItemSettings().openAtLogin,
      click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked }),
    },
    { type: "separator" },
    { label: "Quit Clicky", click: () => quitApp() },
  ]);
  tray.on("right-click", () => tray?.popUpContextMenu(contextMenu));
}

// Human-readable status in the tray tooltip so the current state is visible
// without opening the panel.
function updateTrayStatus(state: string): void {
  const labels: Record<string, string> = {
    idle: "Clicky — hold Ctrl+Alt to talk",
    listening: "Clicky — listening…",
    processing: "Clicky — thinking…",
    responding: "Clicky — responding…",
  };
  tray?.setToolTip(labels[state] ?? "Clicky");
}

function setPersistentCursor(enabled: boolean): void {
  persistentCursorEnabled = enabled;
  if (enabled) {
    showOverlays();
  } else {
    windowManager.hideAllOverlays();
  }
}

function setupPushToTalk(): void {
  try {
    pushToTalkMonitor = new PushToTalkMonitor({
      onPress: () => {
        logToFile("[ptt] press");
        windowManager.engineWindow?.webContents.send(IPC.PushToTalkDown);
      },
      onRelease: () => {
        logToFile("[ptt] release");
        windowManager.engineWindow?.webContents.send(IPC.PushToTalkUp);
      },
    });
    pushToTalkMonitor.start();
  } catch (error) {
    console.error("Failed to start push-to-talk hook:", error);
  }
}

function setupIpc(): void {
  // ── Engine requests ───────────────────────────────────────────────────────
  ipcMain.handle(IPC.EngineConfig, () => config);

  ipcMain.handle(IPC.RequestScreenshots, async () => {
    const captures = await captureAllScreensAsJPEG();
    lastScreenCaptures = new Map(captures.map((c) => [c.screenNumber, c]));
    return captures;
  });

  // Claude Code chat provider: captures screenshots here (so the cache is fresh
  // for point resolution), runs the Agent SDK query, streams text back to the
  // engine, and returns the final text.
  ipcMain.handle(
    IPC.ClaudeCodeChat,
    async (
      _event,
      payload: { conversationHistory: ConversationTurn[]; userPrompt: string }
    ) => {
      const captures = await captureAllScreensAsJPEG();
      lastScreenCaptures = new Map(captures.map((c) => [c.screenNumber, c]));

      return runClaudeCodeChat({
        screenCaptures: captures,
        conversationHistory: payload.conversationHistory,
        userPrompt: payload.userPrompt,
        model: currentModel,
        onTextChunk: (accumulatedText) =>
          windowManager.engineWindow?.webContents.send(IPC.ClaudeCodeChunk, accumulatedText),
      });
    }
  );

  ipcMain.on(IPC.ClaudeCodeCancel, () => {
    void cancelClaudeCodeChat();
  });

  // Offline Windows STT: start on push-to-talk, finalize on release and send the
  // transcript back to the engine.
  ipcMain.on(IPC.WindowsSttStart, () => {
    logToFile("[stt] start");
    windowsSpeechRecognizer.start(config.sttCulture);
  });
  // Raw PCM16 chunks captured by the engine's Chromium mic pipeline, forwarded
  // into the recognizer's stdin.
  ipcMain.on(IPC.WindowsSttAudio, (_event, pcmChunk: Uint8Array) => {
    windowsSpeechRecognizer.writeAudioChunk(Buffer.from(pcmChunk));
  });
  ipcMain.on(IPC.WindowsSttStop, async () => {
    const audioBytes = windowsSpeechRecognizer.audioBytesWritten;
    const transcript = await windowsSpeechRecognizer.stop();
    logToFile(
      `[stt] stop → ${audioBytes} audio bytes (~${(audioBytes / 32000).toFixed(1)}s), ` +
        `transcript ${transcript.length} chars` +
        (transcript ? `: "${transcript.slice(0, 80)}"` : " (empty)")
    );
    noteSttTranscriptForSelfTest(transcript);
    windowManager.engineWindow?.webContents.send(IPC.WindowsTranscript, transcript);
  });

  // ── Engine → overlays / panel ─────────────────────────────────────────────
  ipcMain.on(IPC.StateChanged, (_event, state) => {
    windowManager.broadcastToOverlays(IPC.OverlayState, state);
    windowManager.panelWindow?.webContents.send(IPC.PanelState, state);
    updateTrayStatus(String(state));
  });

  ipcMain.on(IPC.AudioLevel, (_event, level) => {
    windowManager.broadcastToOverlays(IPC.OverlayAudioLevel, level);
  });

  ipcMain.on(IPC.ShowOverlayTransient, () => {
    if (!persistentCursorEnabled) showOverlays();
  });

  ipcMain.on(IPC.HideOverlay, () => {
    if (!persistentCursorEnabled) windowManager.hideAllOverlays();
  });

  ipcMain.on(IPC.PointTo, (_event, payload) =>
    forwardOverlayPoint(payload.coordinate, payload.screenNumber, payload.label)
  );

  // Execute a control action and resolve when it's done so the engine can run
  // chained actions in order.
  ipcMain.handle(IPC.PerformAction, async (_event, action: ClickyAction) => {
    await performAction(action);
  });

  ipcMain.on(IPC.ClearPoint, () => {
    windowManager.broadcastToOverlays(IPC.OverlayClearPoint);
  });

  ipcMain.on(IPC.EngineLog, (_event, message) => logToFile(`[engine] ${message}`));
  ipcMain.on(IPC.EngineReady, () => logToFile("[engine] ready"));

  // The overlay tells us a pointing animation finished its round trip.
  ipcMain.on("overlay-point-finished", () => {
    windowManager.engineWindow?.webContents.send("point-finished");
  });

  // ── Panel → main ──────────────────────────────────────────────────────────
  ipcMain.on(IPC.PanelSetModel, (_event, model: string) => {
    currentModel = model;
    windowManager.engineWindow?.webContents.send(IPC.SetModel, model);
  });
  ipcMain.on(IPC.PanelClose, () => windowManager.panelWindow?.hide());
  ipcMain.on(IPC.PanelQuit, () => quitApp());
  ipcMain.handle(IPC.PanelReady, () => {
    const workerRequired = isWorkerRequired(config);
    const workerConfigured =
      !!config.workerBaseUrl && !config.workerBaseUrl.includes("your-worker-name");
    return {
      model: config.defaultModel,
      // Only warn about a missing Worker URL if a chosen provider actually needs it.
      workerConfigured: !workerRequired || workerConfigured,
      persistentCursorEnabled,
    };
  });
}

// Resolves Claude's pixel coordinate (in a screenshot's space) into both the
// overlay-local DIP point (for the blue cursor animation) and the physical
// screen pixel (for real mouse input). Returns null if the screen can't be
// resolved. Coordinate scaling mirrors CompanionManager + OverlayWindow.
function resolveCoordinate(coordinate: { x: number; y: number }, screenNumber: number | null) {
  // A null screenNumber means "the cursor's screen", which is always screen 1
  // in the screenshot numbering (the capture sorts the cursor's display first).
  const targetScreenNumber = screenNumber ?? 1;
  const capture = lastScreenCaptures.get(targetScreenNumber);
  if (!capture) {
    logToFile(`[action] dropped — no cached screenshot for screen ${targetScreenNumber}`);
    return null;
  }

  const fractionX = capture.screenshotWidthInPixels
    ? coordinate.x / capture.screenshotWidthInPixels
    : 0;
  const fractionY = capture.screenshotHeightInPixels
    ? coordinate.y / capture.screenshotHeightInPixels
    : 0;

  // Overlay window is sized to displayBounds (DIP), so fraction × size is local.
  const localX = Math.round(fractionX * capture.displayBounds.width);
  const localY = Math.round(fractionY * capture.displayBounds.height);

  // Physical pixel for SetCursorPos: global DIP point → screen pixel (DPI aware).
  const globalDipX = capture.displayBounds.x + fractionX * capture.displayBounds.width;
  const globalDipY = capture.displayBounds.y + fractionY * capture.displayBounds.height;
  const physical = screen.dipToScreenPoint({ x: globalDipX, y: globalDipY });

  return { capture, localX, localY, physical };
}

// Flies the blue overlay cursor to a target (the visual half of point/click).
function forwardOverlayPoint(
  coordinate: { x: number; y: number },
  screenNumber: number | null,
  label: string
): void {
  const resolved = resolveCoordinate(coordinate, screenNumber);
  if (!resolved) return;

  if (!persistentCursorEnabled) showOverlays();

  // Resolve the overlay by display bounds, NOT screen number: overlay numbering
  // is frozen at creation while screenshot numbering follows the cursor.
  const overlayWindow = windowManager.findOverlayForDisplayBounds(resolved.capture.displayBounds);
  if (!overlayWindow) {
    logToFile("[point] dropped — no overlay matches display bounds");
    return;
  }
  overlayWindow.webContents.send(IPC.OverlayPoint, {
    localX: resolved.localX,
    localY: resolved.localY,
    label,
  });
}

// Executes one control action. Mouse actions fly the blue cursor to the target,
// then perform the real OS click; type/key/open act directly.
async function performAction(action: ClickyAction): Promise<void> {
  switch (action.kind) {
    case "point":
      forwardOverlayPoint({ x: action.x, y: action.y }, action.screenNumber, action.label);
      return;

    case "click":
    case "doubleclick": {
      const resolved = resolveCoordinate({ x: action.x, y: action.y }, action.screenNumber);
      if (!resolved) return;
      // Fly the blue cursor there for feedback, then click once it has arrived.
      forwardOverlayPoint({ x: action.x, y: action.y }, action.screenNumber, action.label);
      await delayMs(850);
      const op = action.kind === "click" ? "click" : "dblclick";
      const ok = await inputInjector.send({ op, x: resolved.physical.x, y: resolved.physical.y });
      logToFile(`[action] ${op} @${resolved.physical.x},${resolved.physical.y} → ${ok}`);
      // Let the click register before any following type/key action.
      await delayMs(250);
      return;
    }

    case "type": {
      const ok = await inputInjector.send({ op: "type", text: action.text });
      logToFile(`[action] type ${action.text.length} chars → ${ok}`);
      await delayMs(150);
      return;
    }

    case "key": {
      const ok = await inputInjector.send({ op: "key", name: action.name });
      logToFile(`[action] key ${action.name} → ${ok}`);
      await delayMs(150);
      return;
    }

    case "open": {
      const ok = await inputInjector.openApp(action.target);
      logToFile(`[action] open "${action.target}" → ${ok}`);
      // Give the app a moment to come up before any follow-up action.
      await delayMs(1200);
      return;
    }
  }
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Shows the overlays and tells each whether it's the "active" screen (the one
// with the OS cursor) plus where the cursor currently rests, so the buddy can
// fly out from there.
function showOverlays(): void {
  const cursorPoint = screen.getCursorScreenPoint();
  const cursorDisplay = screen.getDisplayNearestPoint(cursorPoint);

  let activeScreenNumber = 1;
  for (const [screenNumber] of windowManager.overlayWindows) {
    // The overlay window's bounds tell us which display it covers.
    const overlayWindow = windowManager.overlayWindows.get(screenNumber)!;
    const bounds = overlayWindow.getBounds();
    const isActive =
      cursorPoint.x >= bounds.x &&
      cursorPoint.x < bounds.x + bounds.width &&
      cursorPoint.y >= bounds.y &&
      cursorPoint.y < bounds.y + bounds.height;
    if (isActive) activeScreenNumber = screenNumber;

    overlayWindow.webContents.send(IPC.OverlayShow, {
      isActive,
      homeX: cursorPoint.x - bounds.x,
      homeY: cursorPoint.y - bounds.y,
    });
  }
  void activeScreenNumber;
  void cursorDisplay;
  windowManager.showAllOverlays();
}

function quitApp(): void {
  pushToTalkMonitor?.stop();
  inputInjector.stop();
  tray?.destroy();
  app.exit(0);
}
