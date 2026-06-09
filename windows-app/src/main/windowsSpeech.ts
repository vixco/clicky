// Manages the offline Windows System.Speech recognizer (recognizer.ps1) for
// push-to-talk. start() spawns the PowerShell recognizer; the engine's Chromium
// microphone capture streams PCM16 16kHz mono chunks in via writeAudioChunk()
// (the recognizer reads them from stdin — SAPI's own device selection delivers
// silence on many machines, Chromium's doesn't). stop() closes stdin, which
// tells the recognizer to flush and exit, and resolves with the transcript.
// This replaces the AssemblyAI path when transcriptionProvider is "windows" —
// no Worker, no keys.

import { spawn, ChildProcess } from "child_process";
import * as path from "path";

export class WindowsSpeechRecognizer {
  private process: ChildProcess | null = null;
  /// The process whose output we currently accept. Stays set during stop() so
  /// the recognizer's final flushed phrase is still collected, but is replaced
  /// by start() so a superseded process can't contaminate the next transcript.
  private collectingProcess: ChildProcess | null = null;
  private recognizedPhrases: string[] = [];
  private stdoutBuffer = "";
  private scriptPath: string;
  /// Total PCM bytes fed to the current recognizer — diagnostic for "is mic
  /// audio actually reaching the recognizer" (0 means the capture pipeline is
  /// broken; >0 with an empty transcript means silence/unintelligible audio).
  audioBytesWritten = 0;

  constructor() {
    // recognizer.ps1 is copied alongside the compiled main process by the build.
    // When packaged it lives inside app.asar, but powershell.exe is a native
    // process that can't read asar paths — so point at the unpacked copy
    // (asarUnpack puts a real on-disk copy under app.asar.unpacked). In dev there
    // is no app.asar in the path, so this replace is a no-op.
    this.scriptPath = path
      .join(__dirname, "recognizer.ps1")
      .replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
  }

  /// Spawns the recognizer and begins collecting phrases. Safe to call again
  /// after a prior stop(). If a previous recognizer is somehow still running
  /// (rapid press → release → press faster than the stop grace period), it is
  /// force-killed first so two processes never read the microphone at once.
  start(culture: string = ""): void {
    if (this.process) {
      try {
        this.process.kill();
      } catch {
        /* already gone */
      }
      this.process = null;
    }

    this.recognizedPhrases = [];
    this.stdoutBuffer = "";
    this.audioBytesWritten = 0;

    const scriptArguments = [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      this.scriptPath,
    ];
    if (culture) {
      scriptArguments.push("-Culture", culture);
    }

    const child = spawn("powershell.exe", scriptArguments, { windowsHide: true });
    this.process = child;
    this.collectingProcess = child;

    // The engine streams mic audio into stdin; swallow EPIPE-style errors that
    // can happen when chunks race the process teardown.
    child.stdin?.on("error", () => {
      /* late writes after exit are harmless */
    });

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      // Ignore late output from a superseded process — only the recognizer this
      // transcript belongs to may contribute phrases.
      if (this.collectingProcess === child) {
        this.handleStdout(chunk);
      }
    });
    child.on("error", (error) => {
      console.error("[windows-stt] spawn error:", error.message);
    });
  }

  /// Feeds a chunk of PCM16 mono 16kHz audio to the recognizer. No-op when no
  /// recognizer is running (e.g. a chunk raced the stop).
  writeAudioChunk(pcmChunk: Buffer): void {
    const child = this.process;
    if (child && child.stdin && !child.stdin.destroyed) {
      child.stdin.write(pcmChunk);
      this.audioBytesWritten += pcmChunk.length;
    }
  }

  /// Closes the audio stream (the recognizer's stop signal), waits for it to
  /// flush its final phrase, and resolves with the full transcript. Falls back
  /// to force-killing after a grace period.
  async stop(): Promise<string> {
    const child = this.process;
    this.process = null;
    if (!child) return "";

    return new Promise<string>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(forceKillTimer);
        resolve(this.recognizedPhrases.join(" ").replace(/\s+/g, " ").trim());
      };

      child.once("exit", finish);

      // The engine only finalizes a phrase after ~300ms of trailing silence —
      // and users release the key the instant they stop talking, so the audio
      // ends mid-phrase and would be discarded entirely. Append ~900ms of
      // silence so the last phrase finalizes, then close the stream (the
      // recognizer's stop signal: it drains, emits the last PHRASE, exits).
      try {
        const silencePadding = Buffer.alloc(28800); // 0.9s of PCM16 @ 16kHz
        child.stdin?.write(silencePadding);
        child.stdin?.end();
      } catch {
        /* stdin may already be closed */
      }

      // Don't wait forever if the recognizer hangs; whatever phrases arrived by
      // then still make up the transcript.
      const forceKillTimer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* already gone */
        }
        finish();
      }, 2500);
    });
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newlineIndex: number;
    while ((newlineIndex = this.stdoutBuffer.indexOf("\n")) !== -1) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line.startsWith("PHRASE:")) {
        const phrase = line.slice("PHRASE:".length).trim();
        if (phrase) this.recognizedPhrases.push(phrase);
      } else if (line.startsWith("ERR:")) {
        console.error("[windows-stt]", line);
      }
    }
  }
}
