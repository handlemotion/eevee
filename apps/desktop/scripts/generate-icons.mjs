import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

/**
 * Pure Node.js antialiased PNG generator for Eevee's:
 * - macOS & Windows menu-bar ball icons (idle, animated listening pulse, muted)
 * - macOS / Windows / Linux app icons: Eevee's signature two-tone speech ball
 *   centered over a pitch-black (dark) or pitch-white (light) macOS squircle.
 * - macOS Asset Catalog (Assets.car) with Light + Dark AppIcon appearances when
 *   `xcrun actool` is available on macOS.
 */

const here = dirname(fileURLToPath(import.meta.url));
const assetsDir = join(dirname(here), 'assets');
const trayDir = join(assetsDir, 'tray');
const macosAssetsDir = join(assetsDir, 'macos');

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

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp01((x - edge0) / (edge1 - edge0 || 1e-6));
  return t * t * (3 - 2 * t);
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

/**
 * Draws Eevee's menu-bar ball glyph (18pt / 36px @2x).
 * - Idle: crisp centered solid ball.
 * - Listening frames: gently breathing ball with a subtle concentric halo ring.
 * - Muted: ball with a crisp diagonal slash cut through it.
 */
const LIVE_BALL_FRAMES = [
  { radius: 0.255, ringRadius: 0.375, ringAlpha: 0.32 },
  { radius: 0.285, ringRadius: 0.405, ringAlpha: 0.48 },
  { radius: 0.305, ringRadius: 0.43, ringAlpha: 0.38 },
  { radius: 0.275, ringRadius: 0.39, ringAlpha: 0.28 },
];

function renderTrayBallIcon(size, color, options = {}) {
  const rgba = Buffer.alloc(size * size * 4);
  const aa = 1.15 / size;
  const radius = options.radius ?? 0.285;
  const ringRadius = options.ringRadius ?? 0;
  const ringAlpha = options.ringAlpha ?? 0;

  for (let y = 0; y < size; y++) {
    const py = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const px = (x + 0.5) / size;
      const dist = Math.hypot(px - 0.5, py - 0.5);
      let alpha = clamp01(0.5 - (dist - radius) / aa);

      if (ringRadius > 0 && ringAlpha > 0) {
        const ringWidth = 0.045;
        const ringD = Math.abs(dist - ringRadius) - ringWidth / 2;
        const rA = clamp01(0.5 - ringD / aa) * ringAlpha;
        alpha = clamp01(Math.max(alpha, rA));
      }

      if (options.slash) {
        const slashD = sdCapsule(px, py, 0.16, 0.84, 0.84, 0.16, 0.048);
        const cutD = sdCapsule(px, py, 0.16, 0.84, 0.84, 0.16, 0.105);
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

/**
 * Draws Eevee's macOS application icon:
 * The signature two-tone speech orb (orange + cyan glow + luminous bottom rim)
 * centered over a pitch-black (#000000) or pitch-white (#FFFFFF) macOS squircle.
 *
 * When `fullBleed` is true (used inside macOS Asset Catalog AppIcon.appiconset,
 * where macOS applies its own squircle mask), fills the entire canvas with the
 * pitch-black or pitch-white surface. `transparent` skips the surface so only the
 * ball is drawn (the mobile splash screen).
 */
export function renderEeveeAppIcon(size, theme = 'dark', { fullBleed = false, transparent = false } = {}) {
  const rgba = Buffer.alloc(size * size * 4);
  const aa = 1.4 / size;
  const isLight = theme === 'light';

  // Orb geometry: centered inside the squircle (matching Siri-style proportions)
  const orbR = fullBleed ? 0.36 : 0.315;

  for (let y = 0; y < size; y++) {
    const py = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const px = (x + 0.5) / size;
      const idx = (y * size + x) * 4;

      // 1. Background surface (pitch black or pitch white)
      let bgA = 1;
      let bgD = -1;
      if (!fullBleed) {
        bgD = sdRoundedBox(px, py, 0.5, 0.5, 0.412, 0.412, 0.186);
        bgA = clamp01(0.5 - bgD / aa);
      }
      if (bgA <= 0) continue;

      if (!transparent) {
        const surface = isLight ? 255 : 0;
        blendPixel(rgba, idx, surface, surface, surface, bgA);
      }

      // Subtle hairline border on the squircle edge (non-fullBleed only)
      if (!fullBleed) {
        const edgeRing = clamp01(1 - Math.abs(bgD + 0.005) / 0.006);
        if (edgeRing > 0) {
          if (isLight) {
            blendPixel(rgba, idx, 0, 0, 0, edgeRing * 0.07 * bgA);
          } else {
            blendPixel(rgba, idx, 255, 255, 255, edgeRing * 0.1 * bgA);
          }
        }
      }

      // 2. Centered Eevee ball
      const dx = px - 0.5;
      const dy = py - 0.5;
      const dist = Math.hypot(dx, dy);
      const nx = dx / orbR; // normalized -1..1
      const ny = dy / orbR;
      const nr = dist / orbR;

      // Subtle ambient drop glow behind the orb on dark surface
      if (!isLight && nr >= 0.85 && nr < 1.38) {
        const halo = Math.exp(-Math.pow((nr - 0.96) / 0.18, 2)) * smoothstep(-0.1, 0.85, ny);
        if (halo > 0.002) {
          const cyanMix = smoothstep(0.35, 0.95, ny) * (1 - Math.min(1, Math.abs(nx) * 1.15));
          const hr = lerp(255, 76, cyanMix);
          const hg = lerp(96, 206, cyanMix);
          const hb = lerp(24, 255, cyanMix);
          blendPixel(rgba, idx, hr, hg, hb, halo * 0.22 * bgA);
        }
      }

      // Subtle soft shadow under the orb on pitch-white surface
      if (isLight && nr >= 0.92 && nr < 1.24) {
        const shadowDist = Math.hypot(dx, dy - orbR * 0.06) / orbR;
        const sh = Math.exp(-Math.pow(Math.max(0, shadowDist - 0.96) / 0.11, 2));
        blendPixel(rgba, idx, 0, 0, 0, sh * 0.08 * bgA);
      }

      const orbA = clamp01(0.5 - (dist - orbR) / aa) * bgA;
      if (orbA > 0) {
        // Base orb sphere fill
        if (isLight) {
          // Soft luminous pearl sphere matching Eevee light-mode orb
          const grad = clamp01(Math.hypot(nx + 0.28, ny + 0.4) / 1.45);
          const br = Math.round(lerp(251, 232, grad));
          const bg = Math.round(lerp(250, 231, grad));
          const bb = Math.round(lerp(248, 237, grad));
          blendPixel(rgba, idx, br, bg, bb, orbA);
        } else {
          // Pure deep black orb interior
          blendPixel(rgba, idx, 0, 0, 0, orbA);
        }

        // Warm orange elliptical glow (#ff4708 -> #ffad1a)
        const ox = nx / 0.72;
        const oy = (ny - 0.16) / 0.42;
        const oDist2 = ox * ox + oy * oy;
        const orangeGlow = Math.exp(-oDist2 * 1.55) * 0.96;
        if (orangeGlow > 0.002) {
          const ot = clamp01((ny + 0.15) / 0.85);
          const or = lerp(255, 255, ot);
          const og = lerp(71, 173, ot);
          const ob = lerp(8, 26, ot);
          blendPixel(rgba, idx, or, og, ob, orangeGlow * orbA);
        }

        // Bright cyan lower elliptical glow (#38c2fa -> #c2f7ff)
        const cx = nx / 0.56;
        const cy = (ny - 0.52) / 0.32;
        const cDist2 = cx * cx + cy * cy;
        const cyanGlow = Math.exp(-cDist2 * 1.75) * 0.98;
        if (cyanGlow > 0.002) {
          const ct = clamp01((ny - 0.25) / 0.7);
          const cr = lerp(56, 194, ct);
          const cg = lerp(194, 247, ct);
          const cb = lerp(250, 255, ct);
          blendPixel(rgba, idx, cr, cg, cb, cyanGlow * orbA);
        }

        // Inner bottom rim glow (cyan + warm orange reflection along lower edge)
        const innerEdge = smoothstep(0.76, 1.0, nr) * smoothstep(-0.05, 0.85, ny);
        if (innerEdge > 0.002) {
          const centerCyan = Math.exp(-Math.pow(nx / 0.65, 2));
          const ir = lerp(255, 130, centerCyan);
          const ig = lerp(118, 228, centerCyan);
          const ib = lerp(22, 255, centerCyan);
          blendPixel(rgba, idx, ir, ig, ib, innerEdge * 0.68 * orbA);
        }

        // Subtle crisp outer conic rim matching Eevee's .orb-rim-outer
        const rimThickness = 0.032;
        const rimMask = smoothstep(1 - rimThickness, 1 - rimThickness * 0.3, nr);
        if (rimMask > 0.002) {
          const bottomArc = smoothstep(-0.22, 0.72, ny);
          const neutralWeight = 1 - bottomArc;
          if (neutralWeight > 0.002) {
            if (isLight) {
              blendPixel(rgba, idx, 0, 0, 0, rimMask * neutralWeight * 0.09 * orbA);
            } else {
              blendPixel(rgba, idx, 255, 255, 255, rimMask * neutralWeight * 0.08 * orbA);
            }
          }
          if (bottomArc > 0.002) {
            const centerCyan = Math.exp(-Math.pow(nx / 0.45, 2));
            const rr = lerp(255, 143, centerCyan);
            const rg = lerp(112, 235, centerCyan);
            const rb = lerp(20, 255, centerCyan);
            blendPixel(rgba, idx, rr, rg, rb, rimMask * bottomArc * 0.95 * orbA);
          }
        }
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

/**
 * Compiles a macOS Assets.car with Light (pitch-white) and Dark (pitch-black)
 * AppIcon appearances using Xcode's `actool`, when running on macOS.
 */
function buildMacOsAssetCatalog() {
  if (process.platform !== 'darwin') return false;
  try {
    execFileSync('xcrun', ['actool', '--version'], { stdio: 'ignore' });
  } catch {
    return false;
  }

  const workDir = mkdtempSync(join(tmpdir(), 'eevee-appicon-'));
  try {
    const xcassets = join(workDir, 'Assets.xcassets');
    const appiconset = join(xcassets, 'AppIcon.appiconset');
    mkdirSync(appiconset, { recursive: true });
    mkdirSync(macosAssetsDir, { recursive: true });

    writeFileSync(
      join(xcassets, 'Contents.json'),
      JSON.stringify({ info: { author: 'xcode', version: 1 } }, null, 2),
    );

    const sizes = [
      { pt: 16, scale: 1, px: 16 },
      { pt: 16, scale: 2, px: 32 },
      { pt: 32, scale: 1, px: 32 },
      { pt: 32, scale: 2, px: 64 },
      { pt: 128, scale: 1, px: 128 },
      { pt: 128, scale: 2, px: 256 },
      { pt: 256, scale: 1, px: 256 },
      { pt: 256, scale: 2, px: 512 },
      { pt: 512, scale: 1, px: 512 },
      { pt: 512, scale: 2, px: 1024 },
    ];

    const images = [];
    const lightCache = new Map();
    const darkCache = new Map();

    for (const { pt, scale, px } of sizes) {
      const lightFile = `icon-light-${px}.png`;
      const darkFile = `icon-dark-${px}.png`;

      if (!lightCache.has(px)) {
        const png = renderEeveeAppIcon(px, 'light', { fullBleed: false });
        lightCache.set(px, png);
        writeFileSync(join(appiconset, lightFile), png);
      }
      if (!darkCache.has(px)) {
        const png = renderEeveeAppIcon(px, 'dark', { fullBleed: false });
        darkCache.set(px, png);
        writeFileSync(join(appiconset, darkFile), png);
      }

      images.push({
        filename: lightFile,
        idiom: 'mac',
        scale: `${scale}x`,
        size: `${pt}x${pt}`,
      });
      images.push({
        appearances: [{ appearance: 'luminosity', value: 'dark' }],
        filename: darkFile,
        idiom: 'mac',
        scale: `${scale}x`,
        size: `${pt}x${pt}`,
      });
    }

    writeFileSync(
      join(appiconset, 'Contents.json'),
      JSON.stringify({ images, info: { author: 'xcode', version: 1 } }, null, 2),
    );

    execFileSync(
      'xcrun',
      [
        'actool',
        xcassets,
        '--compile',
        macosAssetsDir,
        '--app-icon',
        'AppIcon',
        '--platform',
        'macosx',
        '--minimum-deployment-target',
        '14.0',
        '--output-partial-info-plist',
        join(workDir, 'Info.plist'),
      ],
      { stdio: 'pipe' },
    );
    return true;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function generateDesktopIcons() {
  mkdirSync(trayDir, { recursive: true });

  // Standard macOS 18pt template ball icons (black + alpha; macOS auto-inverts for light/dark menu bar)
  writeFileSync(join(trayDir, 'trayTemplate.png'), renderTrayBallIcon(18, [0, 0, 0]));
  writeFileSync(join(trayDir, 'trayTemplate@2x.png'), renderTrayBallIcon(36, [0, 0, 0]));

  // High-contrast light ball icons for Windows dark taskbar
  writeFileSync(join(trayDir, 'trayLight.png'), renderTrayBallIcon(18, [248, 246, 241]));
  writeFileSync(join(trayDir, 'trayLight@2x.png'), renderTrayBallIcon(36, [248, 246, 241]));

  // Animated listening pulse frames (18pt / 36px @2x)
  LIVE_BALL_FRAMES.forEach((frame, index) => {
    const n = index + 1;
    writeFileSync(join(trayDir, `trayWave${n}Template.png`), renderTrayBallIcon(18, [0, 0, 0], frame));
    writeFileSync(join(trayDir, `trayWave${n}Template@2x.png`), renderTrayBallIcon(36, [0, 0, 0], frame));
    writeFileSync(join(trayDir, `trayWave${n}Light.png`), renderTrayBallIcon(18, [248, 246, 241], frame));
    writeFileSync(join(trayDir, `trayWave${n}Light@2x.png`), renderTrayBallIcon(36, [248, 246, 241], frame));
  });

  // Live conversation fallback icon
  writeFileSync(join(trayDir, 'trayLive.png'), renderTrayBallIcon(18, [22, 163, 74], LIVE_BALL_FRAMES[1]));
  writeFileSync(join(trayDir, 'trayLive@2x.png'), renderTrayBallIcon(36, [22, 163, 74], LIVE_BALL_FRAMES[1]));

  // Muted / paused ball icon with diagonal slash
  writeFileSync(join(trayDir, 'trayMutedTemplate.png'), renderTrayBallIcon(18, [0, 0, 0], { slash: true }));
  writeFileSync(join(trayDir, 'trayMutedTemplate@2x.png'), renderTrayBallIcon(36, [0, 0, 0], { slash: true }));
  writeFileSync(join(trayDir, 'trayMutedLight.png'), renderTrayBallIcon(18, [248, 246, 241], { slash: true }));
  writeFileSync(join(trayDir, 'trayMutedLight@2x.png'), renderTrayBallIcon(36, [248, 246, 241], { slash: true }));

  // High-res app icons (dark pitch-black default + light pitch-white variant)
  writeFileSync(join(assetsDir, 'icon.png'), renderEeveeAppIcon(1024, 'dark'));
  writeFileSync(join(assetsDir, 'icon-light.png'), renderEeveeAppIcon(1024, 'light'));

  // Multi-resolution Windows .ico for NSIS installer, taskbar, and window icon
  const icoSizes = [16, 24, 32, 48, 64, 128, 256];
  writeFileSync(
    join(assetsDir, 'icon.ico'),
    encodeIco(icoSizes.map((size) => ({ size, png: renderEeveeAppIcon(size, 'dark') }))),
  );

  const compiledCar = buildMacOsAssetCatalog();
  console.log(
    `[generate-icons] Wrote Eevee ball tray icons, icon.png (dark), icon-light.png (light), icon.ico${compiledCar ? ', and macOS Assets.car (Light + Dark AppIcon)' : ''} to ${assetsDir}`,
  );
}

// Also imported by apps/mobile/scripts/generate-icons.mjs, which only needs the renderer.
if (process.argv[1] === fileURLToPath(import.meta.url)) generateDesktopIcons();
