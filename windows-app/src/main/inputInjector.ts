// Drives real OS input (mouse clicks, typing, key presses) and app launching so
// Clicky can actually interact with the screen, not just point at it. Wraps a
// persistent PowerShell SendInput server (input-server.ps1) kept alive for the
// whole session, plus a Windows app launcher.
//
// Coordinates are PHYSICAL screen pixels (the whole virtual desktop), which is
// what SetCursorPos expects.

import { spawn, ChildProcess, exec } from "child_process";
import * as path from "path";
import { logToFile } from "./logger";

export type InputCommand =
  | { op: "move"; x: number; y: number }
  | { op: "click"; x: number; y: number }
  | { op: "dblclick"; x: number; y: number }
  | { op: "type"; text: string }
  | { op: "key"; name: "enter" | "tab" | "escape" | "space" }
  | { op: "ping" };

export class InputInjector {
  private process: ChildProcess | null = null;
  private ready = false;
  private stdoutBuffer = "";
  // Commands resolve in FIFO order as the server prints OK/ERR lines.
  private pendingResolvers: Array<(line: string) => void> = [];
  private scriptPath: string;

  constructor() {
    this.scriptPath = path
      .join(__dirname, "input-server.ps1")
      .replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
  }

  /// Lazily starts the SendInput server. Safe to call repeatedly.
  private ensureStarted(): void {
    if (this.process) return;

    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", this.scriptPath],
      { windowsHide: true }
    );
    this.process = child;

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.handleStdout(chunk));
    child.stdin?.on("error", () => {
      /* late writes after teardown are harmless */
    });
    child.on("exit", () => {
      this.ready = false;
      this.process = null;
      // Reject anything still waiting so callers don't hang.
      const stillPending = this.pendingResolvers.splice(0);
      for (const resolve of stillPending) resolve("ERR:input server exited");
    });
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newlineIndex: number;
    while ((newlineIndex = this.stdoutBuffer.indexOf("\n")) !== -1) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line === "READY") {
        this.ready = true;
        continue;
      }
      const resolve = this.pendingResolvers.shift();
      if (resolve) resolve(line);
    }
  }

  /// Sends one command and resolves when the server acknowledges it.
  async send(command: InputCommand): Promise<boolean> {
    this.ensureStarted();
    const child = this.process;
    if (!child || !child.stdin) return false;

    // Wait briefly for READY on first use.
    if (!this.ready) {
      await this.waitForReady(3000);
      if (!this.ready) {
        logToFile("[input] server not ready");
        return false;
      }
    }

    return new Promise<boolean>((resolve) => {
      const timeout = setTimeout(() => {
        // Drop this resolver's slot; treat as failure but don't hang.
        const index = this.pendingResolvers.indexOf(onReply);
        if (index !== -1) this.pendingResolvers.splice(index, 1);
        resolve(false);
      }, 5000);

      const onReply = (line: string) => {
        clearTimeout(timeout);
        if (line.startsWith("ERR:")) {
          logToFile(`[input] ${command.op} → ${line}`);
          resolve(false);
        } else {
          resolve(true);
        }
      };

      this.pendingResolvers.push(onReply);
      try {
        child.stdin!.write(JSON.stringify(command) + "\n");
      } catch {
        clearTimeout(timeout);
        const index = this.pendingResolvers.indexOf(onReply);
        if (index !== -1) this.pendingResolvers.splice(index, 1);
        resolve(false);
      }
    });
  }

  private waitForReady(timeoutMs: number): Promise<void> {
    const start = Date.now();
    return new Promise((resolve) => {
      const poll = setInterval(() => {
        if (this.ready || Date.now() - start > timeoutMs) {
          clearInterval(poll);
          resolve();
        }
      }, 50);
    });
  }

  /// Launches a Windows app/URL by name. Uses `start` so it resolves Store apps,
  /// PATH executables, file associations, and URLs the same way the Run dialog
  /// does. Returns true if the launch command was issued without error.
  async openApp(target: string): Promise<boolean> {
    // Allow only a conservative character set to avoid shell injection — app
    // names and URLs don't need quotes, semicolons, or pipes.
    if (!/^[\w .:/\\?=&%+-]+$/.test(target)) {
      logToFile(`[input] openApp rejected unsafe target: ${target}`);
      return false;
    }
    return new Promise<boolean>((resolve) => {
      // `start ""` needs an empty title arg first so quoted targets work.
      exec(`start "" "${target}"`, { windowsHide: true }, (error) => {
        if (error) {
          logToFile(`[input] openApp "${target}" failed: ${error.message}`);
          resolve(false);
        } else {
          resolve(true);
        }
      });
    });
  }

  stop(): void {
    if (this.process) {
      try {
        this.process.kill();
      } catch {
        /* already gone */
      }
      this.process = null;
    }
  }
}
