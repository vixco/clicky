// Parses Clicky's action tags out of a Claude response. Claude appends zero or
// more tags AFTER its spoken text; we strip them all so only natural speech is
// sent to TTS, and return the structured actions for the engine to execute.
//
// Supported tags (each on its own, anywhere after the spoken text):
//   [POINT:x,y:label]            [POINT:x,y:label:screenN]   [POINT:none]
//   [CLICK:x,y:label]            [CLICK:x,y:label:screenN]
//   [DOUBLECLICK:x,y:label]      [DOUBLECLICK:x,y:label:screenN]
//   [TYPE:the text to type]
//   [KEY:enter]                  (enter | tab | escape | space)
//   [OPEN:app or url]
//
// x,y are pixel coordinates in the referenced screenshot's space (same space as
// the existing POINT feature). screenN is 1-based; omitted = the cursor screen.

export type ClickyAction =
  | { kind: "point"; x: number; y: number; label: string; screenNumber: number | null }
  | { kind: "click"; x: number; y: number; label: string; screenNumber: number | null }
  | { kind: "doubleclick"; x: number; y: number; label: string; screenNumber: number | null }
  | { kind: "type"; text: string }
  | { kind: "key"; name: "enter" | "tab" | "escape" | "space" }
  | { kind: "open"; target: string };

export interface ParsedResponse {
  /// Response text with ALL action tags removed — what TTS speaks.
  spokenText: string;
  /// Actions in the order Claude emitted them.
  actions: ClickyAction[];
}

// One regex that matches any single tag. Global + multiline so we can sweep them
// all out of the text regardless of position.
const ANY_TAG =
  /\[(POINT|CLICK|DOUBLECLICK|TYPE|KEY|OPEN):([^\]]*)\]/gi;

const COORD_TAG = /^(?:none|(\d+)\s*,\s*(\d+)(?::([^:]*?))?(?::screen(\d+))?)$/i;

export function parseResponse(responseText: string): ParsedResponse {
  const actions: ClickyAction[] = [];

  // Collect actions in order.
  let match: RegExpExecArray | null;
  ANY_TAG.lastIndex = 0;
  while ((match = ANY_TAG.exec(responseText)) !== null) {
    const tag = match[1].toUpperCase();
    const body = match[2].trim();

    if (tag === "POINT" || tag === "CLICK" || tag === "DOUBLECLICK") {
      const coord = COORD_TAG.exec(body);
      if (!coord) continue;
      // [POINT:none] / coordinate-less → only meaningful for POINT (no-op).
      if (coord[1] === undefined) {
        continue;
      }
      const action = {
        x: parseInt(coord[1], 10),
        y: parseInt(coord[2], 10),
        label: coord[3] ? coord[3].trim() : "",
        screenNumber: coord[4] ? parseInt(coord[4], 10) : null,
      };
      if (tag === "POINT") actions.push({ kind: "point", ...action });
      else if (tag === "CLICK") actions.push({ kind: "click", ...action });
      else actions.push({ kind: "doubleclick", ...action });
    } else if (tag === "TYPE") {
      if (body.length > 0) actions.push({ kind: "type", text: body });
    } else if (tag === "KEY") {
      const name = body.toLowerCase();
      if (name === "enter" || name === "tab" || name === "escape" || name === "space") {
        actions.push({ kind: "key", name });
      }
    } else if (tag === "OPEN") {
      if (body.length > 0) actions.push({ kind: "open", target: body });
    }
  }

  // Strip every tag (and tidy whitespace) to get the spoken text.
  const spokenText = responseText.replace(ANY_TAG, "").replace(/\s+/g, " ").trim();

  return { spokenText, actions };
}
