// Generates assets/icon.png — the Clicky app icon (a blue triangle cursor on a
// dark rounded square). electron-builder converts this PNG to a Windows .ico.
// Pure Node (zlib only), so there are no image-library dependencies.

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const SIZE = 256;
const SUPERSAMPLE = 2;

// Colors (from the design system).
const BACKGROUND = [16, 18, 17]; // #101211
const TRIANGLE = [51, 128, 255]; // #3380FF overlay cursor blue
const CORNER_RADIUS = 56;
const ROTATION_DEGREES = 35;

// Triangle vertices in 0..1 space (cursor-like pointer), rotated 35° about center.
const unitVertices = [
  [0.5, 0.16],
  [0.26, 0.84],
  [0.74, 0.84],
];
const angle = (ROTATION_DEGREES * Math.PI) / 180;
const cos = Math.cos(angle);
const sin = Math.sin(angle);
const triangle = unitVertices.map(([x, y]) => {
  const dx = x - 0.5;
  const dy = y - 0.5;
  return [0.5 + dx * cos - dy * sin, 0.5 + dx * sin + dy * cos];
});

function roundedRectContains(px, py) {
  // px, py in 0..1; corner radius normalized.
  const r = CORNER_RADIUS / SIZE;
  const x = Math.min(px, 1 - px);
  const y = Math.min(py, 1 - py);
  if (x >= r || y >= r) return true; // away from corners
  const dx = r - x;
  const dy = r - y;
  return dx * dx + dy * dy <= r * r;
}

function pointInTriangle(px, py) {
  const [ax, ay] = triangle[0];
  const [bx, by] = triangle[1];
  const [cx, cy] = triangle[2];
  const denom = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
  if (denom === 0) return false;
  const a = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / denom;
  const b = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / denom;
  const c = 1 - a - b;
  return a >= 0 && b >= 0 && c >= 0;
}

// Render RGBA with 2×2 supersampled anti-aliasing.
const pixels = Buffer.alloc(SIZE * SIZE * 4);
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    let r = 0;
    let g = 0;
    let b = 0;
    let a = 0;
    for (let sy = 0; sy < SUPERSAMPLE; sy++) {
      for (let sx = 0; sx < SUPERSAMPLE; sx++) {
        const u = (x + (sx + 0.5) / SUPERSAMPLE) / SIZE;
        const v = (y + (sy + 0.5) / SUPERSAMPLE) / SIZE;
        let sr = 0;
        let sg = 0;
        let sb = 0;
        let sa = 0;
        if (roundedRectContains(u, v)) {
          sr = BACKGROUND[0];
          sg = BACKGROUND[1];
          sb = BACKGROUND[2];
          sa = 255;
          if (pointInTriangle(u, v)) {
            sr = TRIANGLE[0];
            sg = TRIANGLE[1];
            sb = TRIANGLE[2];
          }
        }
        r += sr;
        g += sg;
        b += sb;
        a += sa;
      }
    }
    const samples = SUPERSAMPLE * SUPERSAMPLE;
    const offset = (y * SIZE + x) * 4;
    pixels[offset + 0] = Math.round(r / samples);
    pixels[offset + 1] = Math.round(g / samples);
    pixels[offset + 2] = Math.round(b / samples);
    pixels[offset + 3] = Math.round(a / samples);
  }
}

// ── Minimal PNG encoder ──────────────────────────────────────────────────────
function encodePng(rgba, width, height) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  // Raw image data: each scanline prefixed with filter byte 0.
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0;
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  const idat = zlib.deflateSync(raw);

  return Buffer.concat([
    signature,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", idat),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeChunk(type, data) {
  const typeBuffer = Buffer.from(type, "ascii");
  const lengthBuffer = Buffer.alloc(4);
  lengthBuffer.writeUInt32BE(data.length, 0);
  const crcBuffer = Buffer.alloc(4);
  crcBuffer.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])) >>> 0, 0);
  return Buffer.concat([lengthBuffer, typeBuffer, data, crcBuffer]);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return crc ^ 0xffffffff;
}

fs.writeFileSync(path.join(__dirname, "..", "assets", "icon.png"), encodePng(pixels, SIZE, SIZE));
console.log("wrote assets/icon.png");
