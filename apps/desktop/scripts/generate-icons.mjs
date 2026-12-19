import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

/**
 * Pure Node.js antialiased PNG generator for Granola's macOS menu-bar template
 * waveform icons (static, animated listening frames, muted) and app icon.
 * Zero external image dependencies.
 */

const here = dirname(fileURLToPath(import.meta.url));
const assetsDir = join(dirname(here), 'assets');
const trayDir = join(assetsDir, 'tray');

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePng(width, height, rgba) {
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0; // filter none
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function sdCapsule(px, py, x1, y1, x2, y2, r) {
  const pax = px - x1;
  const pay = py - y1;
  const bax = x2 - x1;
  const bay = y2 - y1;
  const h = Math.max(0, Math.min(1, (pax * bax + pay * bay) / (bax * bax + bay * bay || 1)));
  const dx = pax - bax * h;
  const dy = pay - bay * h;
  return Math.hypot(dx, dy) - r;
}

function sdRoundedBox(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - hw + r;
  const qy = Math.abs(py - cy) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function clamp01(v) {
  return Math.max(0, Math.min(1, v));
}

function blendPixel(buf, idx, r, g, b, a) {
  const srcA = clamp01(a);
  if (srcA <= 0) return;
  const dstA = buf[idx + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) return;
  buf[idx] = Math.round((r * srcA + buf[idx] * dstA * (1 - srcA)) / outA);
  buf[idx + 1] = Math.round((g * srcA + buf[idx + 1] * dstA * (1 - srcA)) / outA);
  buf[idx + 2] = Math.round((b * srcA + buf[idx + 2] * dstA * (1 - srcA)) / outA);
  buf[idx + 3] = Math.round(outA * 255);
}

const DEFAULT_WAVE_HEIGHTS = [0.22, 0.48, 0.68, 0.42, 0.22];

const LIVE_WAVE_FRAMES = [
  [0.24, 0.56, 0.74, 0.46, 0.20],
  [0.36, 0.68, 0.48, 0.72, 0.30],
  [0.20, 0.44, 0.76, 0.58, 0.34],
  [0.32, 0.72, 0.54, 0.38, 0.24],
];

/** Draws a crisp 5-bar Apple-native macOS menu-bar waveform glyph. */
function renderTrayIcon(size, color, options = {}) {
  const rgba = Buffer.alloc(size * size * 4);
  const heights = options.heights ?? DEFAULT_WAVE_HEIGHTS;
  const xs = [0.16, 0.33, 0.5, 0.67, 0.84];
  const barRadius = 0.052;
  const aa = 1.15 / size;

  for (let y = 0; y < size; y++) {
    const py = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const px = (x + 0.5) / size;
      let d = 10;
      for (let i = 0; i < xs.length; i++) {
        const h = heights[i] ?? 0.3;
        const half = Math.max(0.02, h / 2 - barRadius);
        const bd = sdCapsule(px, py, xs[i], 0.5 - half, xs[i], 0.5 + half, barRadius);
        if (bd < d) d = bd;
      }
      let alpha = clamp01(0.5 - d / aa);

      if (options.slash) {
        const slashD = sdCapsule(px, py, 0.14, 0.86, 0.86, 0.14, 0.048);
        const cutD = sdCapsule(px, py, 0.14, 0.86, 0.86, 0.14, 0.105);
        const cutMask = clamp01(0.5 - cutD / aa);
        const slashAlpha = clamp01(0.5 - slashD / aa);
        alpha = clamp01(alpha * (1 - cutMask) + slashAlpha);
      }

      if (alpha > 0) {
        blendPixel(rgba, (y * size + x) * 4, color[0], color[1], color[2], alpha);
      }
    }
  }
  return encodePng(size, size, rgba);
}

/** Draws the 512x512 macOS app icon (warm charcoal squircle + cream wave bars). */
function renderAppIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const aa = 1.5 / size;
  const bars = [
    { x: 0.25, h: 0.16 },
    { x: 0.375, h: 0.36 },
    { x: 0.5, h: 0.48 },
    { x: 0.625, h: 0.32 },
    { x: 0.75, h: 0.16 },
  ];
  const barRadius = 0.038;

  for (let y = 0; y < size; y++) {
    const py = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const px = (x + 0.5) / size;
      const idx = (y * size + x) * 4;

      const bgD = sdRoundedBox(px, py, 0.5, 0.5, 0.41, 0.41, 0.185);
      const bgA = clamp01(0.5 - bgD / aa);
      if (bgA > 0) {
        const t = clamp01((py - 0.09) / 0.82);
        const r = Math.round(33 - t * 14);
        const g = Math.round(32 - t * 13);
        const b = Math.round(30 - t * 12);
        blendPixel(rgba, idx, r, g, b, bgA);

        const ring = clamp01(1 - Math.abs(bgD + 0.008) / 0.009);
        if (ring > 0) {
          blendPixel(rgba, idx, 255, 252, 245, ring * 0.12 * bgA);
        }
      }

      let waveD = 10;
      for (const bar of bars) {
        const bd = sdCapsule(px, py, bar.x, 0.5 - bar.h / 2, bar.x, 0.5 + bar.h / 2, barRadius);
        if (bd < waveD) waveD = bd;
      }
      const waveA = clamp01(0.5 - waveD / aa);
      if (waveA > 0) {
        blendPixel(rgba, idx, 248, 246, 241, waveA);
      }

      const dotD = Math.hypot(px - 0.75, py - 0.31) - 0.032;
      const dotA = clamp01(0.5 - dotD / aa);
      if (dotA > 0) {
        blendPixel(rgba, idx, 240, 148, 72, dotA);
      }
    }
  }
  return encodePng(size, size, rgba);
}

/** Encodes multiple PNG images into a valid multi-resolution Windows .ico file. */
function encodeIco(pngEntries) {
  const count = pngEntries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = ICO
  header.writeUInt16LE(count, 4);

  const dirEntries = [];
  let offset = 6 + count * 16;
  for (const { size, png } of pngEntries) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0; // color palette
    entry[3] = 0; // reserved
    entry.writeUInt16LE(1, 4); // color planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += png.length;
  }

  return Buffer.concat([header, ...dirEntries, ...pngEntries.map((e) => e.png)]);
}

mkdirSync(trayDir, { recursive: true });

// Standard macOS 18pt template icons (black + alpha; macOS auto-inverts for light/dark menu bar)
// Also used on Windows when the taskbar is in Light theme.
writeFileSync(join(trayDir, 'trayTemplate.png'), renderTrayIcon(18, [0, 0, 0]));
writeFileSync(join(trayDir, 'trayTemplate@2x.png'), renderTrayIcon(36, [0, 0, 0]));

// High-contrast light icons for Windows dark taskbar (Windows ignores macOS template inversion)
writeFileSync(join(trayDir, 'trayLight.png'), renderTrayIcon(18, [248, 246, 241]));
writeFileSync(join(trayDir, 'trayLight@2x.png'), renderTrayIcon(36, [248, 246, 241]));

// Animated listening waveform template frames (18pt / 36px @2x) + Windows dark-taskbar light frames
LIVE_WAVE_FRAMES.forEach((heights, index) => {
  const n = index + 1;
  writeFileSync(join(trayDir, `trayWave${n}Template.png`), renderTrayIcon(18, [0, 0, 0], { heights }));
  writeFileSync(join(trayDir, `trayWave${n}Template@2x.png`), renderTrayIcon(36, [0, 0, 0], { heights }));
  writeFileSync(join(trayDir, `trayWave${n}Light.png`), renderTrayIcon(18, [248, 246, 241], { heights }));
  writeFileSync(join(trayDir, `trayWave${n}Light@2x.png`), renderTrayIcon(36, [248, 246, 241], { heights }));
});

// Live conversation fallback icon
writeFileSync(join(trayDir, 'trayLive.png'), renderTrayIcon(18, [22, 163, 74], { heights: LIVE_WAVE_FRAMES[0] }));
writeFileSync(join(trayDir, 'trayLive@2x.png'), renderTrayIcon(36, [22, 163, 74], { heights: LIVE_WAVE_FRAMES[0] }));

// Muted / paused template icon + Windows dark-taskbar light icon
writeFileSync(join(trayDir, 'trayMutedTemplate.png'), renderTrayIcon(18, [0, 0, 0], { slash: true }));
writeFileSync(join(trayDir, 'trayMutedTemplate@2x.png'), renderTrayIcon(36, [0, 0, 0], { slash: true }));
writeFileSync(join(trayDir, 'trayMutedLight.png'), renderTrayIcon(18, [248, 246, 241], { slash: true }));
writeFileSync(join(trayDir, 'trayMutedLight@2x.png'), renderTrayIcon(36, [248, 246, 241], { slash: true }));

// High-res app icon for macOS/Linux bundle
writeFileSync(join(assetsDir, 'icon.png'), renderAppIcon(512));

// Multi-resolution Windows .ico for NSIS installer, taskbar, and window icon
const icoSizes = [16, 24, 32, 48, 64, 128, 256];
writeFileSync(
  join(assetsDir, 'icon.ico'),
  encodeIco(icoSizes.map((size) => ({ size, png: renderAppIcon(size) }))),
);

console.log(`[generate-icons] Wrote 5-bar waveform tray icons (macOS + Windows), icon.png, and icon.ico to ${assetsDir}`);
