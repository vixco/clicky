// Generates the tray icon at runtime so we don't need to ship a binary asset.
// Mirrors the macOS menu bar icon: a small triangle cursor rotated 35°.
// We rasterize a white triangle (with 2×2 supersampled anti-aliasing) into a
// BGRA bitmap and hand it to nativeImage.createFromBitmap.

import { nativeImage, NativeImage } from "electron";

const ICON_SIZE = 32; // logical pixels; Windows scales as needed
const SUPERSAMPLE = 2; // anti-aliasing samples per axis
const ROTATION_DEGREES = 35;

export function createTrayIcon(): NativeImage {
  const renderSize = ICON_SIZE * SUPERSAMPLE;

  // Triangle vertices in unit space (cursor-like pointer), then rotated 35°.
  const unitVertices: Array<[number, number]> = [
    [0.5, 0.08], // tip
    [0.18, 0.9], // bottom-left
    [0.82, 0.9], // bottom-right
  ];
  const angleRadians = (ROTATION_DEGREES * Math.PI) / 180;
  const cos = Math.cos(angleRadians);
  const sin = Math.sin(angleRadians);
  const rotatedVertices = unitVertices.map(([x, y]) => {
    const dx = x - 0.5;
    const dy = y - 0.5;
    return [0.5 + dx * cos - dy * sin, 0.5 + dx * sin + dy * cos] as [number, number];
  });

  // Coverage at supersampled resolution.
  const coverage = new Float32Array(ICON_SIZE * ICON_SIZE);
  for (let py = 0; py < renderSize; py++) {
    for (let px = 0; px < renderSize; px++) {
      const u = (px + 0.5) / renderSize;
      const v = (py + 0.5) / renderSize;
      if (pointInTriangle(u, v, rotatedVertices)) {
        const targetIndex =
          Math.floor(py / SUPERSAMPLE) * ICON_SIZE + Math.floor(px / SUPERSAMPLE);
        coverage[targetIndex] += 1;
      }
    }
  }

  const samplesPerPixel = SUPERSAMPLE * SUPERSAMPLE;
  const bitmap = Buffer.alloc(ICON_SIZE * ICON_SIZE * 4);
  for (let i = 0; i < ICON_SIZE * ICON_SIZE; i++) {
    const alpha = Math.round((coverage[i] / samplesPerPixel) * 255);
    const offset = i * 4;
    // Electron expects premultiplied BGRA. White triangle → B=G=R=alpha.
    bitmap[offset + 0] = alpha; // B
    bitmap[offset + 1] = alpha; // G
    bitmap[offset + 2] = alpha; // R
    bitmap[offset + 3] = alpha; // A
  }

  return nativeImage.createFromBitmap(bitmap, { width: ICON_SIZE, height: ICON_SIZE });
}

function pointInTriangle(
  px: number,
  py: number,
  vertices: Array<[number, number]>
): boolean {
  const [ax, ay] = vertices[0];
  const [bx, by] = vertices[1];
  const [cx, cy] = vertices[2];
  const denominator = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
  if (denominator === 0) return false;
  const a = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / denominator;
  const b = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / denominator;
  const c = 1 - a - b;
  return a >= 0 && b >= 0 && c >= 0;
}
