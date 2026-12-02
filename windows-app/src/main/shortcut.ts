// Global push-to-talk monitor, the Windows equivalent of
// GlobalPushToTalkShortcutMonitor.swift. The macOS app uses a listen-only
// CGEvent tap to detect the ctrl+option chord being held; on Windows we use
// uiohook-napi's low-level keyboard hook to detect ctrl+alt held down.
//
// "option" on a Mac maps to "alt" on Windows, so the shortcut is Ctrl + Alt.
// Press fires when BOTH modifiers are down; release fires when EITHER goes up.

import { uIOhook, UiohookKey } from "uiohook-napi";

export class PushToTalkMonitor {
  private isCtrlDown = false;
  private isAltDown = false;
  private isChordActive = false;

  private onPress: () => void;
  private onRelease: () => void;

  constructor(callbacks: { onPress: () => void; onRelease: () => void }) {
    this.onPress = callbacks.onPress;
    this.onRelease = callbacks.onRelease;
  }

  start(): void {
    uIOhook.on("keydown", (event) => this.handleKeyEvent(event.keycode, true));
    uIOhook.on("keyup", (event) => this.handleKeyEvent(event.keycode, false));
    uIOhook.start();
  }

  stop(): void {
    uIOhook.stop();
  }

  private handleKeyEvent(keycode: number, isDown: boolean): void {
    if (keycode === UiohookKey.Ctrl || keycode === UiohookKey.CtrlRight) {
      this.isCtrlDown = isDown;
    } else if (keycode === UiohookKey.Alt || keycode === UiohookKey.AltRight) {
      this.isAltDown = isDown;
    } else {
      return; // not a modifier we track
    }

    const chordShouldBeActive = this.isCtrlDown && this.isAltDown;

    if (chordShouldBeActive && !this.isChordActive) {
      this.isChordActive = true;
      this.onPress();
    } else if (!chordShouldBeActive && this.isChordActive) {
      this.isChordActive = false;
      this.onRelease();
    }
  }
}
