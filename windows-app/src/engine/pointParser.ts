import { PointingParseResult } from "../shared/types";

// Ported from CompanionManager.swift `parsePointingCoordinates`. The regex and
// semantics match the Swift NSRegularExpression exactly so Claude responses are
// interpreted identically:
//
//   \[POINT:(?:none|(\d+)\s*,\s*(\d+)(?::([^\]:\s][^\]:]*?))?(?::screen(\d+))?)\]\s*$
//
// Matches, anchored to the end of the response:
//   [POINT:none]
//   [POINT:1100,42:color inspector]
//   [POINT:400,300:terminal:screen2]
const POINT_TAG_REGEX =
  /\[POINT:(?:none|(\d+)\s*,\s*(\d+)(?::([^\]:\s][^\]:]*?))?(?::screen(\d+))?)\]\s*$/;

/// Splits a Claude response into the spoken text (tag removed) and the optional
/// pointing target. If there is no trailing tag, the whole text is spoken and
/// no coordinate is returned.
export function parsePointingCoordinates(responseText: string): PointingParseResult {
  const match = POINT_TAG_REGEX.exec(responseText);

  if (!match) {
    return {
      spokenText: responseText.trim(),
      coordinate: null,
      elementLabel: null,
      screenNumber: null,
    };
  }

  // Everything before the tag is the spoken text.
  const spokenText = responseText.slice(0, match.index).trim();

  const xString = match[1];
  const yString = match[2];
  const labelString = match[3];
  const screenString = match[4];

  // [POINT:none] — no coordinate, just strip the tag.
  if (xString === undefined || yString === undefined) {
    return { spokenText, coordinate: null, elementLabel: null, screenNumber: null };
  }

  return {
    spokenText,
    coordinate: { x: parseInt(xString, 10), y: parseInt(yString, 10) },
    elementLabel: labelString ? labelString.trim() : null,
    screenNumber: screenString ? parseInt(screenString, 10) : null,
  };
}
