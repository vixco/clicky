// Multi-monitor screenshot capture, the Windows/Electron equivalent of
// CompanionScreenCaptureUtility.swift. Captures every display via desktopCapturer,
// resizes to max 1280px on the longest side (JPEG quality 0.8), and labels each
// image so Claude can reason about which monitor the cursor is on.

import { desktopCapturer, screen } from "electron";
import { CompanionScreenCapture } from "../shared/types";

const MAX_DIMENSION = 1280;
const JPEG_QUALITY = 80; // ScreenCaptureKit used compressionFactor 0.8

export async function captureAllScreensAsJPEG(): Promise<CompanionScreenCapture[]> {
  const displays = screen.getAllDisplays();
  const cursorPoint = screen.getCursorScreenPoint();
  const cursorDisplayId = screen.getDisplayNearestPoint(cursorPoint).id;

  // Capture at the largest display's full pixel size so no monitor is upscaled;
  // we downscale each thumbnail individually afterward.
  const maxThumbWidth = Math.max(...displays.map((d) => d.size.width * d.scaleFactor));
  const maxThumbHeight = Math.max(...displays.map((d) => d.size.height * d.scaleFactor));

  const sources = await desktopCapturer.getSources({
    types: ["screen"],
    thumbnailSize: {
      width: Math.round(maxThumbWidth),
      height: Math.round(maxThumbHeight),
    },
  });

  // Pair each Electron display with its capturer source via display_id.
  const pairs = displays
    .map((display) => {
      const source = sources.find((s) => String(s.display_id) === String(display.id));
      return source ? { display, source } : null;
    })
    .filter((pair): pair is { display: (typeof displays)[number]; source: (typeof sources)[number] } => pair !== null);

  // Sort the cursor's display first, matching the macOS ordering.
  pairs.sort((a, b) => {
    const aIsCursor = a.display.id === cursorDisplayId ? 0 : 1;
    const bIsCursor = b.display.id === cursorDisplayId ? 0 : 1;
    return aIsCursor - bIsCursor;
  });

  const totalScreens = pairs.length;

  return pairs.map((pair, index) => {
    const { display, source } = pair;
    const isCursorScreen = display.id === cursorDisplayId;
    const screenNumber = index + 1;

    // Resize to max 1280 on the longest side, preserving aspect ratio.
    let image = source.thumbnail;
    const originalSize = image.getSize();
    if (originalSize.width >= originalSize.height) {
      if (originalSize.width > MAX_DIMENSION) {
        image = image.resize({ width: MAX_DIMENSION, quality: "good" });
      }
    } else {
      if (originalSize.height > MAX_DIMENSION) {
        image = image.resize({ height: MAX_DIMENSION, quality: "good" });
      }
    }
    const finalSize = image.getSize();
    const jpegBuffer = image.toJPEG(JPEG_QUALITY);

    return {
      imageBase64: jpegBuffer.toString("base64"),
      label: buildScreenLabel(screenNumber, totalScreens, isCursorScreen),
      isCursorScreen,
      screenNumber,
      displayBounds: {
        x: display.bounds.x,
        y: display.bounds.y,
        width: display.bounds.width,
        height: display.bounds.height,
      },
      screenshotWidthInPixels: finalSize.width,
      screenshotHeightInPixels: finalSize.height,
    };
  });
}

// Label strings ported verbatim from CompanionScreenCaptureUtility.swift.
function buildScreenLabel(
  screenNumber: number,
  totalScreens: number,
  isCursorScreen: boolean
): string {
  if (totalScreens === 1) {
    return "user's screen (cursor is here)";
  }
  if (isCursorScreen) {
    return `screen ${screenNumber} of ${totalScreens} — cursor is on this screen (primary focus)`;
  }
  return `screen ${screenNumber} of ${totalScreens} — secondary screen`;
}
