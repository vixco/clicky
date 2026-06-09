// Minimal file logger for the packaged app, where the main-process console is
// invisible. Appends timestamped lines to clicky.log in the userData folder
// (%APPDATA%\Clicky\clicky.log) so push-to-talk problems can be diagnosed on a
// user's machine. Keeps the file small by truncating once it grows past ~1MB.

import { app } from "electron";
import * as fs from "fs";
import * as path from "path";

const MAX_LOG_BYTES = 1_000_000;

let logFilePath: string | null = null;

export function logToFile(message: string): void {
  const line = `${new Date().toISOString()} ${message}\n`;
  // Always mirror to the console for dev runs.
  console.log(message);

  try {
    if (!logFilePath) {
      logFilePath = path.join(app.getPath("userData"), "clicky.log");
    }
    try {
      const stats = fs.statSync(logFilePath);
      if (stats.size > MAX_LOG_BYTES) {
        fs.truncateSync(logFilePath, 0);
      }
    } catch {
      /* file doesn't exist yet */
    }
    fs.appendFileSync(logFilePath, line);
  } catch {
    /* logging must never break the app */
  }
}
