import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

/**
 * Pure Node.js antialiased PNG generator for Granola's macOS menu-bar template
 * icons and app icon. Zero external image dependencies.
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

/** Draws a crisp 4-bar Granola acoustic wave glyph in normalized 0..1 coords. */
function renderTrayIcon(size, color, options = {}) {
  const rgba = Buffer.alloc(size * size * 4);
  const bars = [
    { x: 0.22, h: 0.24 },
    { x: 0.405, h: 0.54 },
    { x: 0.595, h: 0.40 },
    { x: 0.78, h: 0.20 },
  ];
  const barRadius = 0.068;
  const aa = 1.25 / size;

  for (let y = 0; y < size; y++) {
    const py = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const px = (x + 0.5) / size;
      let d = 10;
      for (const bar of bars) {
        const bd = sdCapsule(px, py, bar.x, 0.5 - bar.h / 2, bar.x, 0.5 + bar.h / 2, barRadius);
        if (bd < d) d = bd;
      }
      let alpha = clamp01(0.5 - d / aa);

      if (options.slash) {
        const slashD = sdCapsule(px, py, 0.16, 0.84, 0.84, 0.16, 0.055);
        const cutD = sdCapsule(px, py, 0.16, 0.84, 0.84, 0.16, 0.11);
        const cutMask = clamp01(0.5 - cutD / aa);
        const slashAlpha = clamp01(0.5 - slashD / aa);
        alpha = clamp01(alpha * (1 - cutMask) + slashAlpha);
      }

      if (alpha > 0) {
        blendPixel(rgba, (y * size + x) * 4, color[0], color[1], color[2], alpha);
      }

      if (options.dotColor) {
        const dotD = Math.hypot(px - 0.83, py - 0.22) - 0.11;
        const dotAlpha = clamp01(0.5 - dotD / aa);
        if (dotAlpha > 0) {
          blendPixel(rgba, (y * size + x) * 4, options.dotColor[0], options.dotColor[1], options.dotColor[2], dotAlpha);
        }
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
    { x: 0.29, h: 0.17 },
    { x: 0.43, h: 0.40 },
    { x: 0.57, h: 0.28 },
    { x: 0.71, h: 0.14 },
  ];
  const barRadius = 0.044;

  for (let y = 0; y < size; y++) {
    const py = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const px = (x + 0.5) / size;
      const idx = (y * size + x) * 4;

      // Squircle outer pad (macOS HIG icon safe area ~82% of canvas)
      const bgD = sdRoundedBox(px, py, 0.5, 0.5, 0.41, 0.41, 0.185);
      const bgA = clamp01(0.5 - bgD / aa);
      if (bgA > 0) {
        // Subtle vertical warm-obsidian gradient
        const t = clamp01((py - 0.09) / 0.82);
        const r = Math.round(33 - t * 14);
        const g = Math.round(32 - t * 13);
        const b = Math.round(30 - t * 12);
        blendPixel(rgba, idx, r, g, b, bgA);

        // Subtle crisp inner highlight ring
        const ring = clamp01(1 - Math.abs(bgD + 0.008) / (0.009));
        if (ring > 0) {
          blendPixel(rgba, idx, 255, 252, 245, ring * 0.12 * bgA);
        }
      }

      // Warm cream acoustic bars
      let waveD = 10;
      for (const bar of bars) {
        const bd = sdCapsule(px, py, bar.x, 0.5 - bar.h / 2, bar.x, 0.5 + bar.h / 2, barRadius);
        if (bd < waveD) waveD = bd;
      }
      const waveA = clamp01(0.5 - waveD / aa);
      if (waveA > 0) {
        blendPixel(rgba, idx, 248, 246, 241, waveA);
      }

      // Subtle warm amber listening accent dot
      const dotD = Math.hypot(px - 0.71, py - 0.305) - 0.036;
      const dotA = clamp01(0.5 - dotD / aa);
      if (dotA > 0) {
        blendPixel(rgba, idx, 240, 148, 72, dotA);
      }
    }
  }
  return encodePng(size, size, rgba);
}

mkdirSync(trayDir, { recursive: true });

// Standard macOS template icons (black + alpha; macOS auto-inverts for light/dark menu bar)
writeFileSync(join(trayDir, 'trayTemplate.png'), renderTrayIcon(16, [0, 0, 0]));
writeFileSync(join(trayDir, 'trayTemplate@2x.png'), renderTrayIcon(32, [0, 0, 0]));

// Live conversation icon (emerald active bars)
writeFileSync(join(trayDir, 'trayLive.png'), renderTrayIcon(16, [22, 163, 74]));
writeFileSync(join(trayDir, 'trayLive@2x.png'), renderTrayIcon(32, [22, 163, 74]));

// Muted / paused template icon
writeFileSync(join(trayDir, 'trayMutedTemplate.png'), renderTrayIcon(16, [0, 0, 0], { slash: true }));
writeFileSync(join(trayDir, 'trayMutedTemplate@2x.png'), renderTrayIcon(32, [0, 0, 0], { slash: true }));

// High-res app icon for macOS bundle
writeFileSync(join(assetsDir, 'icon.png'), renderAppIcon(512));

console.log(`[generate-icons] Wrote tray icons and icon.png to ${assetsDir}`);
