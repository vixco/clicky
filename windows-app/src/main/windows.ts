// Creates and tracks the app's BrowserWindows:
//   • engine  — hidden, hosts the audio/network pipeline
//   • panel   — the tray dropdown control panel (frameless, 320×380)
//   • overlay — one transparent click-through window per monitor, hosting the
//               blue cursor, bubble, and waveform
//
// This is the Windows equivalent of MenuBarPanelManager + OverlayWindow window
// lifecycle from the macOS app.

import { BrowserWindow, screen } from "electron";
import * as path from "path";

const PANEL_WIDTH = 320;
const PANEL_HEIGHT = 380;

export class WindowManager {
  engineWindow: BrowserWindow | null = null;
  panelWindow: BrowserWindow | null = null;
  overlayWindows = new Map<number, BrowserWindow>(); // screenNumber → window

  private webRoot: string;

  constructor() {
    // Compiled JS lives under dist/; HTML is copied alongside it by build.
    this.webRoot = path.join(__dirname, "..");
  }

  createEngineWindow(): BrowserWindow {
    const engineWindow = new BrowserWindow({
      show: false,
      width: 400,
      height: 300,
      webPreferences: {
        nodeIntegration: true,
        contextIsolation: false,
        // Keep the hidden engine running full-speed even though it's not visible.
        backgroundThrottling: false,
        // Allow AudioContext / TTS playback to start without a user gesture.
        autoplayPolicy: "no-user-gesture-required",
      },
    });
    engineWindow.loadFile(path.join(this.webRoot, "engine", "engine.html"));
    this.engineWindow = engineWindow;
    return engineWindow;
  }

  createPanelWindow(): BrowserWindow {
    const panelWindow = new BrowserWindow({
      width: PANEL_WIDTH,
      height: PANEL_HEIGHT,
      show: false,
      frame: false,
      resizable: false,
      transparent: true,
      skipTaskbar: true,
      alwaysOnTop: true,
      backgroundColor: "#00000000",
      webPreferences: {
        nodeIntegration: true,
        contextIsolation: false,
      },
    });
    panelWindow.loadFile(path.join(this.webRoot, "panel", "panel.html"));

    // Dismiss the panel when it loses focus, matching the click-outside-to-close
    // behavior of the macOS NSPanel.
    panelWindow.on("blur", () => {
      if (!panelWindow.webContents.isDevToolsOpened()) {
        panelWindow.hide();
      }
    });

    this.panelWindow = panelWindow;
    return panelWindow;
  }

  /// Positions the panel just under the tray icon (bottom-right of the work area
  /// on Windows) and shows it.
  showPanelNearTray(trayBounds?: Electron.Rectangle): void {
    if (!this.panelWindow) return;

    const cursorPoint = screen.getCursorScreenPoint();
    const activeDisplay = screen.getDisplayNearestPoint(cursorPoint);
    const workArea = activeDisplay.workArea;

    let x: number;
    let y: number;
    if (trayBounds && trayBounds.width > 0) {
      x = Math.round(trayBounds.x + trayBounds.width / 2 - PANEL_WIDTH / 2);
      y = Math.round(trayBounds.y - PANEL_HEIGHT - 8);
      // If the tray is at the bottom, place the panel above it; otherwise below.
      if (y < workArea.y) {
        y = Math.round(trayBounds.y + trayBounds.height + 8);
      }
    } else {
      x = workArea.x + workArea.width - PANEL_WIDTH - 12;
      y = workArea.y + workArea.height - PANEL_HEIGHT - 12;
    }

    // Clamp inside the work area.
    x = Math.max(workArea.x, Math.min(x, workArea.x + workArea.width - PANEL_WIDTH));
    y = Math.max(workArea.y, Math.min(y, workArea.y + workArea.height - PANEL_HEIGHT));

    this.panelWindow.setPosition(x, y);
    this.panelWindow.show();
    this.panelWindow.focus();
  }

  togglePanel(trayBounds?: Electron.Rectangle): void {
    if (this.panelWindow?.isVisible()) {
      this.panelWindow.hide();
    } else {
      this.showPanelNearTray(trayBounds);
    }
  }

  /// Creates one transparent, click-through overlay window per display. Each is
  /// sized to its display's bounds and told its screenNumber via overlay-init.
  createOverlayWindows(onOverlayReady: (window: BrowserWindow, screenNumber: number) => void): void {
    const displays = screen.getAllDisplays();
    const cursorPoint = screen.getCursorScreenPoint();
    const cursorDisplayId = screen.getDisplayNearestPoint(cursorPoint).id;

    // Match the screenshot numbering: cursor display is screen 1.
    const ordered = [...displays].sort((a, b) => {
      const aIsCursor = a.id === cursorDisplayId ? 0 : 1;
      const bIsCursor = b.id === cursorDisplayId ? 0 : 1;
      return aIsCursor - bIsCursor;
    });

    ordered.forEach((display, index) => {
      const screenNumber = index + 1;
      const overlayWindow = new BrowserWindow({
        x: display.bounds.x,
        y: display.bounds.y,
        width: display.bounds.width,
        height: display.bounds.height,
        show: false,
        frame: false,
        transparent: true,
        resizable: false,
        movable: false,
        skipTaskbar: true,
        focusable: false,
        hasShadow: false,
        alwaysOnTop: true,
        backgroundColor: "#00000000",
        webPreferences: {
          nodeIntegration: true,
          contextIsolation: false,
        },
      });

      // Float above normal windows and show on every virtual desktop, like the
      // macOS overlay that joins all Spaces.
      overlayWindow.setAlwaysOnTop(true, "screen-saver");
      overlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      // Click-through — the overlay never intercepts mouse input.
      overlayWindow.setIgnoreMouseEvents(true, { forward: true });

      overlayWindow.loadFile(path.join(this.webRoot, "overlay", "overlay.html"));
      overlayWindow.webContents.once("did-finish-load", () => {
        onOverlayReady(overlayWindow, screenNumber);
      });

      this.overlayWindows.set(screenNumber, overlayWindow);
    });
  }

  /// Destroys all overlay windows (used when the monitor layout changes so they
  /// can be recreated to match the new displays).
  destroyOverlayWindows(): void {
    for (const overlayWindow of this.overlayWindows.values()) {
      if (!overlayWindow.isDestroyed()) {
        overlayWindow.destroy();
      }
    }
    this.overlayWindows.clear();
  }

  /// Finds the overlay window covering the display with the given bounds.
  /// Matching by bounds (not screenNumber) is essential: overlay numbering is
  /// fixed at creation time, while screenshot numbering follows the cursor at
  /// capture time — the two can disagree about which screen is "screen 1".
  findOverlayForDisplayBounds(bounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  }): BrowserWindow | null {
    for (const overlayWindow of this.overlayWindows.values()) {
      if (overlayWindow.isDestroyed()) continue;
      const windowBounds = overlayWindow.getBounds();
      if (
        windowBounds.x === bounds.x &&
        windowBounds.y === bounds.y &&
        windowBounds.width === bounds.width &&
        windowBounds.height === bounds.height
      ) {
        return overlayWindow;
      }
    }
    return null;
  }

  showAllOverlays(): void {
    for (const overlayWindow of this.overlayWindows.values()) {
      overlayWindow.showInactive();
    }
  }

  hideAllOverlays(): void {
    for (const overlayWindow of this.overlayWindows.values()) {
      overlayWindow.hide();
    }
  }

  broadcastToOverlays(channel: string, payload?: unknown): void {
    for (const overlayWindow of this.overlayWindows.values()) {
      overlayWindow.webContents.send(channel, payload);
    }
  }

}
