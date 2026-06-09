// Overlay renderer — drives the blue cursor companion on one monitor: resting
// position, listening waveform, processing spinner, and the bezier "flight" to a
// pointing target with the response bubble. All animation constants are ported
// from OverlayWindow.swift so the motion matches the macOS app.

import { ipcRenderer } from "electron";
import { IPC, CompanionVoiceState } from "../shared/types";

const cursorElement = document.getElementById("cursor") as HTMLElement;
const waveformElement = document.getElementById("waveform") as HTMLElement;
const spinnerElement = document.getElementById("spinner") as HTMLElement;
const bubbleElement = document.getElementById("bubble") as HTMLElement;
const barElements = Array.from(document.querySelectorAll<HTMLElement>(".waveform .bar"));

// ── Animation constants (OverlayWindow.swift) ────────────────────────────────
const WAVEFORM_PROFILE = [0.4, 0.7, 1.0, 0.7, 0.4];
const MIN_FLIGHT_SECONDS = 0.6;
const MAX_FLIGHT_SECONDS = 1.4;
const FLIGHT_DISTANCE_DIVISOR = 800;
const MAX_ARC_HEIGHT = 80;
const ARC_HEIGHT_FACTOR = 0.2;
const SCALE_PULSE_AMOUNT = 0.3;
const ROTATION_OFFSET_DEGREES = 90;
const BUBBLE_HOLD_MS = 3000;
const BUBBLE_FADE_MS = 500;
const CHAR_REVEAL_MIN_MS = 30;
const CHAR_REVEAL_MAX_MS = 60;

// ── State ────────────────────────────────────────────────────────────────────
let screenNumber = 0;
let isActiveScreen = false;
let homePosition = { x: 0, y: 0 };
let cursorPosition = { x: 0, y: 0 };
let voiceState: CompanionVoiceState = "idle";
let audioLevel = 0;
// Monotonically increasing id for pointing animations. Every flight/bubble/return
// closure captures the id it was started with and bails as soon as a newer
// animation (or a cancel) bumps the counter — so a stale requestAnimationFrame
// loop can never fight a new one over the cursor position.
let activeFlightId = 0;
let bubbleRevealTimer: ReturnType<typeof setTimeout> | null = null;

// ── IPC wiring ───────────────────────────────────────────────────────────────
ipcRenderer.on(IPC.OverlayInit, (_event, payload: { screenNumber: number }) => {
  screenNumber = payload.screenNumber;
});

ipcRenderer.on(
  IPC.OverlayShow,
  (_event, payload: { isActive: boolean; homeX: number; homeY: number }) => {
    isActiveScreen = payload.isActive;
    homePosition = { x: payload.homeX, y: payload.homeY };
    cursorPosition = { ...homePosition };
    setCursorTransform(cursorPosition, 0, 1);
    // The active screen shows the resting cursor; inactive screens stay empty
    // until a pointing target arrives on them.
    cursorElement.hidden = !isActiveScreen;
    applyStateVisuals();
  }
);

ipcRenderer.on(IPC.OverlayHide, () => {
  cancelPointing();
  cursorElement.hidden = true;
  bubbleElement.hidden = true;
});

ipcRenderer.on(IPC.OverlayState, (_event, state: CompanionVoiceState) => {
  voiceState = state;
  applyStateVisuals();
});

ipcRenderer.on(IPC.OverlayAudioLevel, (_event, level: number) => {
  audioLevel = level;
});

ipcRenderer.on(
  IPC.OverlayPoint,
  (_event, payload: { localX: number; localY: number; label: string }) => {
    flyToTarget(payload.localX, payload.localY, payload.label);
  }
);

ipcRenderer.on(IPC.OverlayClearPoint, () => cancelPointing());

// ── Visual state ─────────────────────────────────────────────────────────────
function applyStateVisuals(): void {
  if (!isActiveScreen) {
    waveformElement.hidden = true;
    spinnerElement.hidden = true;
    return;
  }
  cursorElement.hidden = false;
  waveformElement.hidden = voiceState !== "listening";
  spinnerElement.hidden = voiceState !== "processing";
}

// ── Cursor transform helper ──────────────────────────────────────────────────
function setCursorTransform(
  position: { x: number; y: number },
  rotationDegrees: number,
  scale: number
): void {
  cursorElement.style.transform =
    `translate(${position.x}px, ${position.y}px) ` +
    `rotate(${rotationDegrees}deg) scale(${scale})`;
}

// ── Waveform animation loop ──────────────────────────────────────────────────
function animateWaveform(): void {
  if (isActiveScreen && voiceState === "listening") {
    const now = performance.now() / 1000;
    barElements.forEach((bar, index) => {
      bar.style.height = `${barHeight(index, now)}px`;
    });
  }
  requestAnimationFrame(animateWaveform);
}

// Ported from OverlayWindow.barHeight: reactive height from audio power plus an
// idle sine pulse, with a per-bar phase offset.
function barHeight(barIndex: number, timeSeconds: number): number {
  const animationPhase = timeSeconds * 3.6 + barIndex * 0.35;
  const normalizedAudioPowerLevel = Math.max(audioLevel - 0.008, 0);
  const easedAudioPowerLevel = Math.pow(Math.min(normalizedAudioPowerLevel * 2.85, 1), 0.76);
  const reactiveHeight = easedAudioPowerLevel * 10 * WAVEFORM_PROFILE[barIndex];
  const idlePulse = ((Math.sin(animationPhase) + 1) / 2) * 1.5;
  return 3 + reactiveHeight + idlePulse;
}
requestAnimationFrame(animateWaveform);

// ── Pointing flight ──────────────────────────────────────────────────────────
function flyToTarget(targetX: number, targetY: number, label: string): void {
  cancelPointing();
  const flightId = ++activeFlightId;

  // On an inactive screen there's no resting cursor, so fly in from an edge.
  if (!isActiveScreen) {
    cursorElement.hidden = false;
    cursorPosition = { x: -40, y: targetY };
  }

  const startPosition = { ...cursorPosition };
  const endPosition = { x: targetX, y: targetY };
  const deltaX = endPosition.x - startPosition.x;
  const deltaY = endPosition.y - startPosition.y;
  const distance = Math.hypot(deltaX, deltaY);

  const flightDurationSeconds = clamp(
    distance / FLIGHT_DISTANCE_DIVISOR,
    MIN_FLIGHT_SECONDS,
    MAX_FLIGHT_SECONDS
  );

  // Quadratic bezier control point, arced upward.
  const midPoint = {
    x: (startPosition.x + endPosition.x) / 2,
    y: (startPosition.y + endPosition.y) / 2,
  };
  const arcHeight = Math.min(distance * ARC_HEIGHT_FACTOR, MAX_ARC_HEIGHT);
  const controlPoint = { x: midPoint.x, y: midPoint.y - arcHeight };

  const startTime = performance.now();

  function frame(now: number): void {
    if (flightId !== activeFlightId) return;
    const elapsedSeconds = (now - startTime) / 1000;
    const linearProgress = Math.min(elapsedSeconds / flightDurationSeconds, 1);
    // Smoothstep (Hermite) easing.
    const t = linearProgress * linearProgress * (3 - 2 * linearProgress);

    const oneMinusT = 1 - t;
    const bezierX =
      oneMinusT * oneMinusT * startPosition.x +
      2 * oneMinusT * t * controlPoint.x +
      t * t * endPosition.x;
    const bezierY =
      oneMinusT * oneMinusT * startPosition.y +
      2 * oneMinusT * t * controlPoint.y +
      t * t * endPosition.y;

    // Rotation follows the curve tangent (+90° so the tip leads).
    const tangentX =
      2 * oneMinusT * (controlPoint.x - startPosition.x) +
      2 * t * (endPosition.x - controlPoint.x);
    const tangentY =
      2 * oneMinusT * (controlPoint.y - startPosition.y) +
      2 * t * (endPosition.y - controlPoint.y);
    const rotationDegrees =
      (Math.atan2(tangentY, tangentX) * 180) / Math.PI + ROTATION_OFFSET_DEGREES;

    // Scale pulse grows to 1.3× at the midpoint.
    const scalePulse = Math.sin(linearProgress * Math.PI);
    const scale = 1 + scalePulse * SCALE_PULSE_AMOUNT;

    cursorPosition = { x: bezierX, y: bezierY };
    setCursorTransform(cursorPosition, rotationDegrees, scale);

    if (linearProgress < 1) {
      requestAnimationFrame(frame);
    } else {
      // Settle upright at the target, then show the bubble.
      setCursorTransform(endPosition, 0, 1);
      showBubble(endPosition, label, flightId);
    }
  }
  requestAnimationFrame(frame);
}

function showBubble(
  position: { x: number; y: number },
  label: string,
  flightId: number
): void {
  // Bubble sits to the lower-right of the cursor (+10 right, +18 down in macOS;
  // we offset from the triangle's footprint here).
  bubbleElement.style.transform = `translate(${position.x + 14}px, ${position.y + 10}px)`;
  bubbleElement.hidden = false;
  bubbleElement.style.opacity = "1";
  bubbleElement.textContent = "";

  // Reveal the label character-by-character (30–60ms each), like the macOS app.
  let charIndex = 0;
  const revealNextChar = () => {
    if (flightId !== activeFlightId) return;
    bubbleElement.textContent = label.slice(0, charIndex + 1);
    charIndex++;
    if (charIndex < label.length) {
      bubbleRevealTimer = setTimeout(
        revealNextChar,
        randomBetween(CHAR_REVEAL_MIN_MS, CHAR_REVEAL_MAX_MS)
      );
    } else {
      // Hold, then fade and fly back home.
      bubbleRevealTimer = setTimeout(() => fadeBubbleAndReturn(flightId), BUBBLE_HOLD_MS);
    }
  };
  revealNextChar();
}

function fadeBubbleAndReturn(flightId: number): void {
  if (flightId !== activeFlightId) return;
  bubbleElement.style.transition = `opacity ${BUBBLE_FADE_MS}ms ease-out`;
  bubbleElement.style.opacity = "0";
  setTimeout(() => {
    if (flightId !== activeFlightId) return;
    bubbleElement.hidden = true;
    bubbleElement.style.transition = "";
    flyHome(flightId);
  }, BUBBLE_FADE_MS);
}

function flyHome(flightId: number): void {
  if (flightId !== activeFlightId) return;

  if (!isActiveScreen) {
    // Inactive screens have no resting cursor — just fade the cursor out.
    cursorElement.hidden = true;
    finishPointing();
    return;
  }

  const startPosition = { ...cursorPosition };
  const endPosition = { ...homePosition };
  const distance = Math.hypot(endPosition.x - startPosition.x, endPosition.y - startPosition.y);
  const durationSeconds = clamp(
    distance / FLIGHT_DISTANCE_DIVISOR,
    MIN_FLIGHT_SECONDS,
    MAX_FLIGHT_SECONDS
  );
  const startTime = performance.now();

  function frame(now: number): void {
    if (flightId !== activeFlightId) return;
    const linearProgress = Math.min((now - startTime) / 1000 / durationSeconds, 1);
    const t = linearProgress * linearProgress * (3 - 2 * linearProgress);
    cursorPosition = {
      x: startPosition.x + (endPosition.x - startPosition.x) * t,
      y: startPosition.y + (endPosition.y - startPosition.y) * t,
    };
    setCursorTransform(cursorPosition, 0, 1);
    if (linearProgress < 1) {
      requestAnimationFrame(frame);
    } else {
      finishPointing();
    }
  }
  requestAnimationFrame(frame);
}

function finishPointing(): void {
  // Let the engine know the round trip is complete so it can return to idle.
  ipcRenderer.send("overlay-point-finished");
}

function cancelPointing(): void {
  // Invalidate every in-flight animation closure (frames, bubble timers, return
  // flight) — they all compare their captured id against this counter.
  activeFlightId++;
  if (bubbleRevealTimer) {
    clearTimeout(bubbleRevealTimer);
    bubbleRevealTimer = null;
  }
  bubbleElement.hidden = true;
  bubbleElement.style.transition = "";
  bubbleElement.style.opacity = "1";
  // Snap the cursor back to its home (or hide on inactive screens).
  if (isActiveScreen) {
    cursorPosition = { ...homePosition };
    setCursorTransform(cursorPosition, 0, 1);
  } else {
    cursorElement.hidden = true;
  }
}

// ── Utils ────────────────────────────────────────────────────────────────────
function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}
function randomBetween(min: number, max: number): number {
  return min + Math.random() * (max - min);
}
