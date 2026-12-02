// End-to-end self-test, run with CLICKY_SELFTEST=1. Drives the entire pipeline
// without touching the keyboard: simulated push-to-talk press → a SAPI voice
// speaks a question out loud (so the microphone hears real speech) → simulated
// release → Windows STT → Claude → TTS. Every stage logs to clicky.log.
//
// If the mic doesn't pick up the speakers (headphones, muted), the transcript
// comes back empty; the test then injects a synthetic transcript so the rest of
// the chain (screenshots → Claude Code → TTS → pointing) still gets exercised.

import { BrowserWindow } from "electron";
import { spawn } from "child_process";
import { IPC } from "../shared/types";
import { logToFile } from "./logger";

const SPOKEN_TEST_QUESTION = "what do you see on my screen";
const SYNTHETIC_TRANSCRIPT = "describe what you see on my screen in one short sentence";

let lastSttTranscript: string | null = null;

/// Called by main's WindowsSttStop handler so the self-test can see the result.
export function noteSttTranscriptForSelfTest(transcript: string): void {
  lastSttTranscript = transcript;
}

export function runSelfTestIfRequested(getEngineWindow: () => BrowserWindow | null): void {
  if (process.env.CLICKY_SELFTEST !== "1") return;

  logToFile("[selftest] enabled — starting in 5s");

  setTimeout(async () => {
    const engineWindow = getEngineWindow();
    if (!engineWindow) {
      logToFile("[selftest] FAIL — no engine window");
      return;
    }

    logToFile("[selftest] step 1: simulated ptt press");
    engineWindow.webContents.send(IPC.PushToTalkDown);

    // Give the recognizer a moment to spin up, then speak the question out loud.
    await delay(1500);
    logToFile(`[selftest] step 2: speaking out loud: "${SPOKEN_TEST_QUESTION}"`);
    await speakViaSapi(SPOKEN_TEST_QUESTION);

    await delay(700);
    logToFile("[selftest] step 3: simulated ptt release");
    engineWindow.webContents.send(IPC.PushToTalkUp);

    // Wait for the STT stop round trip, then decide whether the mic heard us.
    await delay(4500);
    if (lastSttTranscript === null || lastSttTranscript.trim().length === 0) {
      logToFile(
        "[selftest] mic didn't hear the speakers (or STT failed) — " +
          `step 4: injecting synthetic transcript: "${SYNTHETIC_TRANSCRIPT}"`
      );
      engineWindow.webContents.send("selftest-transcript", SYNTHETIC_TRANSCRIPT);
    } else {
      logToFile("[selftest] STT heard real audio — full chain running on it");
    }

    logToFile(
      "[selftest] sequence complete — check lines: [stt] stop, [engine] transcript, " +
        "[engine] claude response, [engine] tts playing"
    );
  }, 5000);
}

function speakViaSapi(text: string): Promise<void> {
  return new Promise((resolve) => {
    const speaker = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.Volume = 100; $s.Rate = -1; $s.Speak('${text.replace(/'/g, "''")}'); $s.Dispose()`,
      ],
      { windowsHide: true }
    );
    speaker.on("exit", () => resolve());
    speaker.on("error", () => resolve());
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
