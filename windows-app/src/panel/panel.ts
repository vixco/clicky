// Control panel renderer. Talks to the main process to read initial state, swap
// the Claude model, and quit. Mirrors the functional surface of
// CompanionPanelView.swift (status, model picker, feedback, quit).

import { ipcRenderer } from "electron";
import { IPC, CompanionVoiceState } from "../shared/types";

const statusDot = document.getElementById("status-dot") as HTMLElement;
const statusText = document.getElementById("status-text") as HTMLElement;
const closeButton = document.getElementById("close-btn") as HTMLButtonElement;
const quitButton = document.getElementById("quit-btn") as HTMLButtonElement;
const workerWarning = document.getElementById("worker-warning") as HTMLElement;
const modelButtons = Array.from(
  document.querySelectorAll<HTMLButtonElement>(".model-btn")
);

const STATE_LABELS: Record<CompanionVoiceState, string> = {
  idle: "Ready",
  listening: "Listening",
  processing: "Processing",
  responding: "Responding",
};

function applyState(state: CompanionVoiceState): void {
  statusText.textContent = STATE_LABELS[state] ?? "Ready";
  statusDot.classList.toggle("active", state !== "idle");
}

function selectModel(model: string): void {
  for (const button of modelButtons) {
    button.classList.toggle("selected", button.dataset.model === model);
  }
}

closeButton.addEventListener("click", () => ipcRenderer.send(IPC.PanelClose));
quitButton.addEventListener("click", () => ipcRenderer.send(IPC.PanelQuit));

for (const button of modelButtons) {
  button.addEventListener("click", () => {
    const model = button.dataset.model!;
    selectModel(model);
    ipcRenderer.send(IPC.PanelSetModel, model);
  });
}

ipcRenderer.on(IPC.PanelState, (_event, state: CompanionVoiceState) => applyState(state));

// Pull initial state on load.
(async () => {
  const initial = (await ipcRenderer.invoke(IPC.PanelReady)) as {
    model: string;
    workerConfigured: boolean;
    persistentCursorEnabled: boolean;
  };
  selectModel(initial.model);
  workerWarning.hidden = initial.workerConfigured;
  applyState("idle");
})();
