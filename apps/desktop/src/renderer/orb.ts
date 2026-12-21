import {
  getDaytimeOrbPalette,
  getFractionalHour,
  presetToHour,
  type DaytimeOrbPalette,
} from './daytime-palette.js';

/**
 * Real-time WebGL shader speech indicator orb for Granola.
 *
 * Behavior:
 * - Preserves a clean, spherical obsidian-glass silhouette (with only a tiny
 *   organic breath/micro-wiggle) and zero outer glow.
 * - Drifts smoothly with layered, vibrancy-preserving orange + blue silk
 *   gradients curved subtly inside the glass sphere.
 * - Comes alive with a clean inner sheen, subtle specular glint, and gliding
 *   optical rim highlight when the AI speaks (`uLevel` / `uEnergy`).
 * - Shifts its orange + blue gradient palette continuously with the time of day
 *   (warmer orange-first in the morning, blue-first midday, sunset evening,
 *   deeper sapphire-blue with warm ember at night).
 *
 * Includes a high-DPI Canvas 2D fallback if WebGL is unavailable.
 */

type OrbPhase = 'hidden' | 'connecting' | 'live' | 'muted';

const VERTEX_SHADER = `
  attribute vec2 aPos;
  varying vec2 vUv;
  void main() {
    vUv = aPos * 0.5 + 0.5;
    gl_Position = vec4(aPos, 0.0, 1.0);
  }
`;

const FRAGMENT_SHADER = `
  precision highp float;

  varying vec2 vUv;
  uniform float uTime;           // Steady wall clock for seamless breathing & wiggle
  uniform float uFlowTime;       // Energy-accelerated phase accumulator for silk gradient
  uniform float uLevel;          // Responsive AI speech amplitude (0..1)
  uniform float uEnergy;         // Smoother AI speaking presence envelope (0..1)
  uniform float uUserLevel;      // Responsive user microphone amplitude (0..1)
  uniform float uUserEnergy;     // Smoother user speaking presence envelope (0..1)
  uniform float uPhase;          // 0 = connecting, 1 = live, 2 = muted
  uniform float uReducedMotion;
  uniform float uLightMode;      // 0 = dark (pitch black), 1 = light (glossy porcelain white)
  uniform float uBlueBalance;    // 0 = warm orange-first, 1 = blue-first
  uniform vec3 uCoreDark;
  uniform vec3 uCoreMid;
  uniform vec3 uOrangeDeep;
  uniform vec3 uOrangeBright;
  uniform vec3 uBlueDeep;
  uniform vec3 uBlueLight;
  uniform vec3 uRimWarm;
  uniform vec3 uRimBlue;
  uniform vec3 uRimTop;

  float hash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
  }

  vec3 boostSaturation(vec3 c, float sat) {
    float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
    return max(vec3(0.0), mix(vec3(l), c, sat));
  }

  void main() {
    float isMuted = step(1.5, uPhase);
    float isConnecting = 1.0 - step(0.5, uPhase);
    float motionScale = mix(1.0, 0.12, uReducedMotion);

    float aiLevel = uLevel;
    float aiEnergy = uEnergy;
    float userLevel = mix(uUserLevel, 0.0, isMuted);
    float userEnergy = mix(uUserEnergy, 0.0, isMuted);
    float level = max(aiLevel, userLevel);
    float energy = max(aiEnergy, userEnergy);
    float t = uTime;
    float ft = uFlowTime;

    // Gentle living float (tiny drift, stays well inside canvas)
    vec2 centerShift = vec2(
      sin(t * 0.52) * 0.004,
      sin(t * 0.78 + 0.8) * 0.006 + (aiEnergy - userEnergy * 0.65) * 0.005
    ) * motionScale * (1.0 - isMuted * 0.65);

    vec2 p = (vUv * 2.0 - 1.0) - centerShift;
    float r = length(p);
    float theta = atan(p.y, p.x);

    // Near-perfect sphere with subtle breathing and lively dual-side speech swell & micro-wiggle
    float breath = (sin(t * 1.12) * 0.0042 + sin(t * 0.58 + 1.3) * 0.0020) * motionScale;
    float speakSwell = energy * 0.018 + userEnergy * 0.016 + level * 0.010 + userLevel * 0.010;
    float wiggleAmp =
      (0.0012 + aiEnergy * 0.0026 + userEnergy * 0.0038 + level * 0.0034 + userLevel * 0.0028) *
      motionScale *
      (1.0 - isMuted * 0.55);
    float wobble =
      sin(theta * 2.0 + t * 1.35) * 0.45 +
      sin(theta * 3.0 - t * 1.85 + 1.1) * 0.35 +
      sin(theta * 4.0 + t * 2.45 + 2.4) * 0.20;

    float radius = 0.715 + breath + speakSwell + wiggleAmp * wobble;
    float d = r - radius;

    // Crisp anti-aliased boundary — strictly zero outer glow
    float circleAlpha = 1.0 - smoothstep(-0.006, 0.006, d);
    if (circleAlpha <= 0.001) {
      gl_FragColor = vec4(0.0);
      return;
    }

    vec2 np = p / radius;
    float nr = clamp(r / radius, 0.0, 1.0);

    // --- 1. Flat pitch-black core (no background gradient) ---
    vec3 col = vec3(0.0);

    // --- 2. Clean two-tone stacked gradient lens (saturated orange + ice-cyan) ---
    // Subtle living glide & tilt — smooth low-frequency motion, zero cloudy noise
    vec2 lensCenter = vec2(
      sin(ft * 0.44) * (0.055 + energy * 0.045),
      -0.17 + cos(ft * 0.34) * (0.028 + energy * 0.022) + energy * 0.045
    );
    float lensTilt = sin(ft * 0.38) * (0.065 + energy * 0.085);
    float ct = cos(lensTilt);
    float st = sin(lensTilt);
    vec2 lq = mat2(ct, -st, st, ct) * (np - lensCenter);

    // Silky dual-side waves travelling along the arch & horizon seam:
    // Upper wave responds to Eevee's speech, counter-wave responds to user's speech
    float aiWave =
      sin(lq.x * 2.9 + ft * 0.92) * (0.018 + aiEnergy * 0.032 + aiLevel * 0.014) +
      sin(lq.x * 4.6 - ft * 0.68) * (0.006 + aiEnergy * 0.014);
    float userWave =
      sin(lq.x * 3.4 - ft * 1.28 + 1.4) * (userEnergy * 0.042 + userLevel * 0.022) +
      sin(lq.x * 5.8 + ft * 1.65) * (userEnergy * 0.016);
    float wave = aiWave + userWave;

    // Daytime-aware band proportions + live shift toward the active speaker
    float splitY =
      mix(-0.075, -0.015, uBlueBalance) +
      sin(ft * 0.52) * 0.014 +
      userEnergy * 0.13 -
      aiEnergy * 0.06;
    float rx = 0.60 + energy * 0.085 + level * 0.030;
    float ry = 0.34 + energy * 0.075 + level * 0.024;

    // Slight gentle curve on the upper dome arch so it feels spherical inside the lens
    float domeCurve = lq.x * lq.x * 0.24;
    vec2 envCoord = vec2(lq.x / rx, (lq.y + domeCurve * 0.22 - wave * 0.45) / ry);
    float envDist = length(envCoord);

    // Soft velvety falloff into pure obsidian, tighter top edge for crisp arch clarity
    float topArchTight = mix(1.0, 1.32, smoothstep(-0.05, 0.45, lq.y));
    float lensAlpha = exp(-pow(envDist * topArchTight, 2.55) * 1.48);
    // Keep strictly tucked inside the glass rim
    float lensContain = smoothstep(0.95, 0.72, nr);
    lensAlpha *= lensContain;

    // Pure, ultra-saturated warm orange -> amber-gold (upper band — Eevee's speech)
    vec3 fireDeep = boostSaturation(mix(uOrangeDeep, vec3(1.0, 0.24, 0.0), 0.42), 1.22);
    vec3 fireBright = boostSaturation(mix(uOrangeBright, vec3(1.0, 0.76, 0.04), 0.46), 1.18);
    float warmShadeT = smoothstep(0.28, -0.04, lq.y - wave - splitY);
    vec3 warmBandCol = mix(fireDeep, fireBright, warmShadeT) * (0.94 + aiEnergy * 0.36 + aiLevel * 0.14);

    // Crisp, bright luminous ice-cyan (lower band — user's speech)
    vec3 coolDeep = boostSaturation(mix(uBlueLight, vec3(0.18, 0.72, 0.96), 0.45), 1.12);
    vec3 coolBright = mix(uBlueLight, vec3(0.90, 1.0, 1.0), 0.56 + userEnergy * 0.28 + userLevel * 0.12);
    float coolCenter = exp(-pow(lq.x / (rx * (0.66 + userEnergy * 0.16)), 2.0) * 1.15) *
                       smoothstep(-0.34, -0.04, lq.y - wave - splitY);
    vec3 coolBandCol = mix(coolDeep, coolBright, clamp(coolCenter * (1.20 + userEnergy * 0.35), 0.0, 1.0)) *
                       (0.94 + userEnergy * 0.42 + userLevel * 0.18);

    // Subtle glowing amber-to-ice horizon seam (avoids muddy taupe/brown RGB overlap)
    float hy = lq.y - wave - splitY;
    float coolMask = smoothstep(0.055, -0.085, hy);
    // Slight inward narrowing on the cyan pocket so the warm orange wraps warmly around its sides
    float sideWrap = smoothstep(rx * 0.88, rx * 0.26, abs(lq.x));
    coolMask *= mix(0.20 + userEnergy * 0.28, 1.0, sideWrap);

    vec3 lensCol = mix(warmBandCol, coolBandCol, coolMask);

    // Dual horizon sheen: warm gold when Eevee speaks, luminous ice-cyan when user speaks
    float horizonSheen = exp(-pow((hy + 0.015) / 0.075, 2.0)) * sideWrap;
    float sweepX = sin(ft * 1.25) * rx * 0.62;
    float sweepMask = exp(-pow((lq.x - sweepX) / 0.26, 2.0));
    vec3 aiShineCol = mix(fireBright, vec3(1.0, 0.96, 0.82), 0.32);
    vec3 userShineCol = mix(coolBright, vec3(0.86, 0.98, 1.0), 0.40);
    lensCol += aiShineCol * horizonSheen * (0.08 + aiEnergy * 0.30 + aiLevel * 0.12 + sweepMask * aiEnergy * 0.18);
    lensCol += userShineCol * horizonSheen * (userEnergy * 0.36 + userLevel * 0.16 + sweepMask * userEnergy * 0.20);

    // Clear calm idle -> radiant clean speaking lift (dimmed when muted unless Eevee is speaking)
    float mutedFloor = mix(0.24, 0.82, clamp(aiEnergy * 1.4, 0.0, 1.0));
    float stateGain = mix(mix(1.0, 0.74, isConnecting), mutedFloor, isMuted);
    float speakLift = 0.74 + energy * 0.48 + level * 0.16;

    // Slight warm saturation boost against pure obsidian
    lensCol = boostSaturation(lensCol, 1.08);
    col += lensCol * lensAlpha * speakLift * stateGain;

    // --- 3. Tight inner glass refraction hugging the lower sides (exact ref look) ---
    float innerSideBand = smoothstep(0.84, 0.995, nr) * smoothstep(1.0, 0.972, nr);
    float lowerSide = smoothstep(0.22, -0.40, sin(theta)) * pow(abs(cos(theta)), 1.18);
    float innerWarmBleed = innerSideBand * lowerSide * (0.42 + energy * 0.30);
    vec3 bleedCol = mix(fireDeep, fireBright, smoothstep(-0.20, -0.82, sin(theta)) * 0.52);
    col += bleedCol * innerWarmBleed * stateGain;

    // Subtle cool inner bounce tucked tightly along the bottom curve (brightens with user speech)
    float bottomCurve = smoothstep(-0.32, -0.96, sin(theta));
    float innerCoolBleed = innerSideBand * bottomCurve * (0.20 + energy * 0.16 + userEnergy * 0.42);
    col += mix(coolDeep, coolBright, 0.55 + userEnergy * 0.25) * innerCoolBleed * stateGain;

    // --- 4. Razor-thin hairline gradient rim (some edges fade completely into pitch black) ---
    float crispRim = smoothstep(0.976, 0.997, nr);
    float fineGlow = smoothstep(0.946, 0.996, nr);

    // Clean two-tone rim without magenta/purple noise; top & upper arcs drop off to black
    float rimAngle = theta + sin(t * 0.44) * (0.14 + energy * 0.18) * motionScale;
    float sideWeight = pow(abs(cos(rimAngle)), 1.25);
    float bottomWeight = smoothstep(0.05, -0.92, sin(theta));
    // Fade top edge and gentle pockets cleanly to 0 (same pitch black as bg)
    float topFade = smoothstep(0.68, -0.22, sin(theta));
    float gapDrift = sin(t * 0.35) * 0.25 * motionScale;
    float edgeBreak = smoothstep(-0.35, 0.55, cos(theta * 2.0 + 0.9 + gapDrift));
    float rimPresence = topFade * mix(0.0, 1.0, max(bottomWeight * 0.95, edgeBreak * sideWeight));

    vec3 rimWarmCol = boostSaturation(mix(uRimWarm, fireDeep, 0.32), 1.22);
    vec3 rimCyanCol = mix(uBlueLight, vec3(0.84, 0.97, 1.0), 0.38);

    // Pure fiery orange on the lit side arcs, crisp ice-cyan along the bottom curve
    vec3 rimCol = mix(rimWarmCol, rimCyanCol, bottomWeight * (0.94 - sideWeight * 0.26));

    // Gliding subtle optical shine traveling along the lit hairline rim when speaking/connecting
    float runnerSpeed = mix(0.75, 1.35, energy) * motionScale;
    float runnerAngle = -ft * runnerSpeed + sin(t * 0.5) * 0.4;
    float rimRunner = pow(0.5 + 0.5 * cos(theta - runnerAngle), 8.0);
    float runnerAmt = rimRunner * (energy * 0.65 + level * 0.25 + isConnecting * 0.35) * (1.0 - isMuted);
    rimCol = mix(rimCol, vec3(1.0, 0.98, 0.94), clamp(runnerAmt * 0.45, 0.0, 0.45));
    rimCol = mix(rimCol, vec3(0.46, 0.58, 0.74), isMuted * 0.82);

    float rimStrength =
      (crispRim * 1.42 + fineGlow * 0.22) *
      rimPresence *
      (0.84 + energy * 0.50 + runnerAmt * 0.34);
    col += rimCol * rimStrength;

    // --- 5. Hue-preserving soft-shoulder tone map (dark mode) ---
    float peak = max(col.r, max(col.g, col.b));
    float mappedPeak = peak / (1.0 + max(peak - 0.68, 0.0) * 0.62);
    vec3 toneMapped = peak > 0.0001 ? col * (mappedPeak / peak) : col;
    float highlightWhite = smoothstep(1.10, 2.25, peak);
    vec3 darkFinal = mix(toneMapped, vec3(mappedPeak), highlightWhite * 0.35);

    // --- 6. Light mode: glossy porcelain off-white sphere + stronger border contrast ---
    vec3 lightFinal = vec3(0.0);
    if (uLightMode > 0.001) {
      float nz = sqrt(max(0.0, 1.0 - nr * nr));
      vec3 N = vec3(np, nz);

      // Subtle glossy off-white glass body (reads 3D without heavy shading)
      float domeShade = smoothstep(0.0, 1.0, nz * 0.70 + max(np.y * 0.36 - np.x * 0.24, 0.0));
      vec3 lightCol = mix(vec3(0.905, 0.902, 0.920), vec3(0.985, 0.984, 0.979), domeShade);

      // Deeper, punchier two-tone hues so saturation pops cleanly against white glass
      vec3 lightFireDeep = boostSaturation(mix(uOrangeDeep, vec3(1.0, 0.22, 0.0), 0.50), 1.24);
      vec3 lightFireBright = boostSaturation(mix(uOrangeBright, vec3(1.0, 0.68, 0.02), 0.52), 1.20);
      vec3 lightWarmCol = mix(lightFireDeep, lightFireBright, warmShadeT);

      vec3 lightCoolDeep = vec3(0.0, 0.54, 0.94);
      vec3 lightCoolBright = vec3(0.14, 0.80, 0.98);
      vec3 lightCoolCol = mix(lightCoolDeep, lightCoolBright, clamp(coolCenter * 1.15, 0.0, 1.0));

      vec3 lightLensCol = mix(lightWarmCol, lightCoolCol, coolMask);
      // Clean warm horizon shine when speaking
      float lightLensAmt = clamp(lensAlpha * (0.76 + energy * 0.24) * stateGain, 0.0, 0.95);
      lightCol = mix(lightCol, lightLensCol, lightLensAmt);
      lightCol = mix(lightCol, vec3(1.0, 0.95, 0.82), horizonSheen * lightLensAmt * (0.12 + energy * 0.22 + sweepMask * energy * 0.14));

      // Tight translucent color tint hugging the lower inner edge
      float lightSideAmt = clamp(innerSideBand * lowerSide * (0.58 + energy * 0.28) * stateGain, 0.0, 0.92);
      lightCol = mix(lightCol, mix(lightFireDeep, lightFireBright, 0.25), lightSideAmt);
      float lightBotAmt = clamp(innerSideBand * bottomCurve * (0.46 + energy * 0.26) * stateGain, 0.0, 0.88);
      lightCol = mix(lightCol, lightCoolDeep, lightBotAmt);

      // Subtle glossy upper-left porcelain reflection
      vec3 keyL = normalize(vec3(-0.38, 0.56, 0.74));
      float spec = pow(clamp(dot(N, normalize(keyL + vec3(0.0, 0.0, 1.0))), 0.0, 1.0), 34.0);
      float broad = pow(clamp(dot(N, normalize(keyL + vec3(0.0, 0.0, 1.0))), 0.0, 1.0), 7.0);
      lightCol = mix(lightCol, vec3(1.0), (spec * (0.52 + energy * 0.30) + broad * 0.14) * (1.0 - isMuted * 0.5));

      // Crisp stronger hairline border so the sphere never loses contrast on light surfaces
      float lightRimMask = smoothstep(0.962, 0.996, nr);
      float lightTopHair = smoothstep(0.974, 0.997, nr);
      vec3 crownBorder = mix(vec3(0.70, 0.69, 0.73), lightFireDeep, 0.22);
      vec3 sideBorder = mix(lightFireDeep, lightFireBright, 0.12);
      vec3 bottomBorder = mix(lightCoolDeep, vec3(0.0, 0.48, 0.90), 0.35);

      vec3 lightRimCol = mix(crownBorder, sideBorder, smoothstep(0.08, 0.72, sideWeight));
      lightRimCol = mix(lightRimCol, bottomBorder, bottomWeight * (0.94 - sideWeight * 0.25));
      lightRimCol = mix(lightRimCol, vec3(1.0, 0.98, 0.94), clamp(runnerAmt * 0.40, 0.0, 0.40));
      lightRimCol = mix(lightRimCol, vec3(0.56, 0.60, 0.68), isMuted * 0.80);

      float coloredRimPresence = smoothstep(0.72, -0.18, sin(theta));
      float lightBorderAlpha = clamp(
        lightTopHair * 0.58 + lightRimMask * coloredRimPresence * (0.68 + energy * 0.28 + runnerAmt * 0.22),
        0.0,
        1.0
      );
      lightFinal = mix(lightCol, lightRimCol, lightBorderAlpha);
    }

    col = mix(darkFinal, lightFinal, uLightMode);
    float finalPeak = max(col.r, max(col.g, col.b));
    float dither = (hash(gl_FragCoord.xy) - 0.5) / 255.0;
    col = (uLightMode > 0.001 || finalPeak > 0.004) ? clamp(col + dither, 0.0, 1.0) : vec3(0.0);

    // Premultiplied alpha strictly bounded to the sphere contour
    gl_FragColor = vec4(col * circleAlpha, circleAlpha);
  }
`;

function compileShader(gl: WebGLRenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (shader === null) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

interface OrbRenderer {
  resize(width: number, height: number, dpr: number): void;
  draw(
    timeSec: number,
    flowTimeSec: number,
    level: number,
    energy: number,
    userLevel: number,
    userEnergy: number,
    phase: OrbPhase,
    reducedMotion: boolean,
    lightMode: number,
    palette: DaytimeOrbPalette,
  ): void;
}

function createWebGLRenderer(canvas: HTMLCanvasElement): OrbRenderer | null {
  const gl = canvas.getContext('webgl', {
    alpha: true,
    antialias: true,
    premultipliedAlpha: true,
    powerPreference: 'low-power',
  });
  if (gl === null) return null;

  const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
  if (vs === null || fs === null) return null;

  const program = gl.createProgram();
  if (program === null) return null;
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }

  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

  const aPos = gl.getAttribLocation(program, 'aPos');
  const uTime = gl.getUniformLocation(program, 'uTime');
  const uFlowTime = gl.getUniformLocation(program, 'uFlowTime');
  const uLevel = gl.getUniformLocation(program, 'uLevel');
  const uEnergy = gl.getUniformLocation(program, 'uEnergy');
  const uUserLevel = gl.getUniformLocation(program, 'uUserLevel');
  const uUserEnergy = gl.getUniformLocation(program, 'uUserEnergy');
  const uPhase = gl.getUniformLocation(program, 'uPhase');
  const uReducedMotion = gl.getUniformLocation(program, 'uReducedMotion');
  const uLightMode = gl.getUniformLocation(program, 'uLightMode');
  const uBlueBalance = gl.getUniformLocation(program, 'uBlueBalance');
  const uCoreDark = gl.getUniformLocation(program, 'uCoreDark');
  const uCoreMid = gl.getUniformLocation(program, 'uCoreMid');
  const uOrangeDeep = gl.getUniformLocation(program, 'uOrangeDeep');
  const uOrangeBright = gl.getUniformLocation(program, 'uOrangeBright');
  const uBlueDeep = gl.getUniformLocation(program, 'uBlueDeep');
  const uBlueLight = gl.getUniformLocation(program, 'uBlueLight');
  const uRimWarm = gl.getUniformLocation(program, 'uRimWarm');
  const uRimBlue = gl.getUniformLocation(program, 'uRimBlue');
  const uRimTop = gl.getUniformLocation(program, 'uRimTop');

  gl.useProgram(program);
  gl.enableVertexAttribArray(aPos);
  gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
  gl.clearColor(0, 0, 0, 0);

  return {
    resize(width, height, dpr) {
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
      gl.viewport(0, 0, canvas.width, canvas.height);
    },
    draw(timeSec, flowTimeSec, level, energy, userLevel, userEnergy, phase, reducedMotion, lightMode, palette) {
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform1f(uTime, timeSec);
      gl.uniform1f(uFlowTime, flowTimeSec);
      gl.uniform1f(uLevel, level);
      gl.uniform1f(uEnergy, energy);
      gl.uniform1f(uUserLevel, userLevel);
      gl.uniform1f(uUserEnergy, userEnergy);
      gl.uniform1f(uPhase, phase === 'muted' ? 2 : phase === 'live' ? 1 : 0);
      gl.uniform1f(uReducedMotion, reducedMotion ? 1 : 0);
      gl.uniform1f(uLightMode, lightMode);
      gl.uniform1f(uBlueBalance, palette.blueBalance);
      gl.uniform3f(uCoreDark, palette.coreDark[0], palette.coreDark[1], palette.coreDark[2]);
      gl.uniform3f(uCoreMid, palette.coreMid[0], palette.coreMid[1], palette.coreMid[2]);
      gl.uniform3f(uOrangeDeep, palette.orangeDeep[0], palette.orangeDeep[1], palette.orangeDeep[2]);
      gl.uniform3f(uOrangeBright, palette.orangeBright[0], palette.orangeBright[1], palette.orangeBright[2]);
      gl.uniform3f(uBlueDeep, palette.blueDeep[0], palette.blueDeep[1], palette.blueDeep[2]);
      gl.uniform3f(uBlueLight, palette.blueLight[0], palette.blueLight[1], palette.blueLight[2]);
      gl.uniform3f(uRimWarm, palette.rimWarm[0], palette.rimWarm[1], palette.rimWarm[2]);
      gl.uniform3f(uRimBlue, palette.rimBlue[0], palette.rimBlue[1], palette.rimBlue[2]);
      gl.uniform3f(uRimTop, palette.rimTop[0], palette.rimTop[1], palette.rimTop[2]);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
  };
}

function rgbCss(rgb: readonly [number, number, number], alpha: number): string {
  return `rgba(${Math.round(rgb[0] * 255)}, ${Math.round(rgb[1] * 255)}, ${Math.round(rgb[2] * 255)}, ${alpha})`;
}

function createCanvas2DRenderer(canvas: HTMLCanvasElement): OrbRenderer {
  const ctx = canvas.getContext('2d');
  let cssWidth = 116;
  let cssHeight = 116;

  return {
    resize(width, height, dpr) {
      cssWidth = width;
      cssHeight = height;
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
      ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
    },
    draw(timeSec, flowTimeSec, level, energy, userLevel, userEnergy, phase, reducedMotion, lightMode, palette) {
      if (ctx === null) return;
      ctx.clearRect(0, 0, cssWidth, cssHeight);

      const isLight = lightMode > 0.5;
      const t = reducedMotion ? 0 : timeSec;
      const ft = reducedMotion ? 0 : flowTimeSec;
      const activeUserEnergy = phase === 'muted' ? 0 : userEnergy;
      const activeUserLevel = phase === 'muted' ? 0 : userLevel;
      const activeEnergy = Math.max(energy, activeUserEnergy);
      const activeLevel = Math.max(level, activeUserLevel);
      const cx = cssWidth / 2;
      const cy = cssHeight / 2 + (reducedMotion ? 0 : Math.sin(t * 0.78) * 0.8);
      const baseRadius = Math.min(cssWidth, cssHeight) * 0.3575;
      const radius = baseRadius * (1 + (reducedMotion ? 0 : Math.sin(t * 1.12) * 0.006) + activeEnergy * 0.024 + activeLevel * 0.01);

      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.clip();

      ctx.fillStyle = isLight ? '#f7f7f4' : '#000000';
      ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);

      const orbit = ft * 0.24;
      const wx = cx + Math.cos(orbit + Math.PI * palette.blueBalance) * radius * (0.20 + activeEnergy * 0.08);
      const wy = cy + Math.sin(orbit + 0.5) * radius * (0.14 + activeEnergy * 0.06);
      const warm = ctx.createRadialGradient(wx, wy, radius * 0.04, wx, wy, radius * 0.72);
      warm.addColorStop(0, rgbCss(palette.orangeBright, phase === 'muted' ? 0.18 : 0.62 + activeEnergy * 0.26));
      warm.addColorStop(0.5, rgbCss(palette.orangeDeep, phase === 'muted' ? 0.1 : 0.42 + activeEnergy * 0.22));
      warm.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = warm;
      ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);

      const bx = cx - Math.cos(orbit + Math.PI * palette.blueBalance) * radius * (0.20 + activeEnergy * 0.08);
      const by = cy - Math.sin(orbit + 0.5) * radius * (0.14 + activeEnergy * 0.06);
      const blue = ctx.createRadialGradient(bx, by, radius * 0.04, bx, by, radius * 0.72);
      blue.addColorStop(0, rgbCss(palette.blueLight, phase === 'muted' ? 0.18 : 0.62 + activeEnergy * 0.26));
      blue.addColorStop(0.5, rgbCss(palette.blueDeep, phase === 'muted' ? 0.1 : 0.42 + activeEnergy * 0.22));
      blue.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = blue;
      ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);

      const sheen = ctx.createRadialGradient(
        cx - radius * 0.34,
        cy - radius * 0.44,
        radius * 0.02,
        cx - radius * 0.28,
        cy - radius * 0.38,
        radius * 0.42,
      );
      sheen.addColorStop(0, `rgba(255, 255, 255, ${phase === 'muted' ? 0.03 : 0.08 + activeEnergy * 0.16})`);
      sheen.addColorStop(1, 'rgba(255, 255, 255, 0)');
      ctx.fillStyle = sheen;
      ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);
      ctx.restore();

      const rim = ctx.createLinearGradient(cx - radius, cy - radius * 0.3, cx + radius, cy + radius);
      rim.addColorStop(0, isLight ? 'rgba(178, 174, 184, 0.75)' : rgbCss(palette.rimTop, 0.32));
      rim.addColorStop(0.45, rgbCss(palette.rimWarm, isLight ? 0.96 : 0.85 + activeEnergy * 0.15));
      rim.addColorStop(0.8, isLight ? 'rgba(0, 138, 240, 0.96)' : rgbCss(palette.rimBlue, 0.88 + activeEnergy * 0.12));
      rim.addColorStop(1, rgbCss(palette.rimWarm, isLight ? 0.94 : 0.82 + activeEnergy * 0.16));
      ctx.strokeStyle = rim;
      ctx.lineWidth = isLight ? 2.0 : 1.6;
      ctx.beginPath();
      ctx.arc(cx, cy, radius - 0.8, 0, Math.PI * 2);
      ctx.stroke();
    },
  };
}

function bootOrb(): void {
  const stage = document.getElementById('orb-stage');
  const canvas = document.getElementById('orb-canvas') as HTMLCanvasElement | null;
  if (stage === null || canvas === null) return;

  const renderer = createWebGLRenderer(canvas) ?? createCanvas2DRenderer(canvas);
  const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  const lightSchemeQuery = window.matchMedia('(prefers-color-scheme: light)');

  const params = new URLSearchParams(window.location.search);
  const themeParam = params.get('bg') ?? params.get('theme');
  const fixedLightMode =
    themeParam === 'light' ? 1 : themeParam === 'dark' ? 0 : undefined;
  const getTargetLightMode = (): number =>
    fixedLightMode !== undefined ? fixedLightMode : lightSchemeQuery.matches ? 1 : 0;

  const explicitHourParam = params.get('hour');
  const parsedHour = explicitHourParam !== null ? Number(explicitHourParam) : undefined;
  const fixedHour =
    parsedHour !== undefined && Number.isFinite(parsedHour)
      ? parsedHour
      : presetToHour(params.get('time'));

  let palette: DaytimeOrbPalette = getDaytimeOrbPalette(fixedHour ?? getFractionalHour());
  let lastPaletteCheck = performance.now();

  let visible = false;
  let phase: OrbPhase = 'hidden';
  let targetLevel = 0;
  let smoothLevel = 0;
  let smoothEnergy = 0;
  let targetUserLevel = 0;
  let smoothUserLevel = 0;
  let smoothUserEnergy = 0;
  let smoothLightMode = getTargetLightMode();
  let clockTime = 0;
  let flowTime = 0;
  let lastFrameNow = performance.now();
  let rafId: number | undefined;

  const resize = (): void => {
    const rect = stage.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    renderer.resize(rect.width || 116, rect.height || 116, dpr);
  };
  resize();
  window.addEventListener('resize', resize);

  const tick = (now: number): void => {
    rafId = undefined;
    if (!visible) return;

    const dt = Math.min(0.05, Math.max(0.001, (now - lastFrameNow) / 1000));
    lastFrameNow = now;

    if (fixedHour === undefined && now - lastPaletteCheck >= 60_000) {
      lastPaletteCheck = now;
      palette = getDaytimeOrbPalette(getFractionalHour());
    }

    // Framerate-independent asymmetric smoothing for Eevee's speech
    const levelRate = targetLevel > smoothLevel ? 14 : 6.2;
    smoothLevel += (targetLevel - smoothLevel) * (1 - Math.exp(-dt * levelRate));

    const energyRate = targetLevel > smoothEnergy ? 7.5 : 2.8;
    smoothEnergy += (targetLevel - smoothEnergy) * (1 - Math.exp(-dt * energyRate));

    // Snappy smoothing for user's microphone speech so the orb responds immediately
    const effectiveUserTarget = phase === 'muted' ? 0 : targetUserLevel;
    const userLevelRate = effectiveUserTarget > smoothUserLevel ? 18 : 7.5;
    smoothUserLevel += (effectiveUserTarget - smoothUserLevel) * (1 - Math.exp(-dt * userLevelRate));

    const userEnergyRate = effectiveUserTarget > smoothUserEnergy ? 11 : 3.6;
    smoothUserEnergy += (effectiveUserTarget - smoothUserEnergy) * (1 - Math.exp(-dt * userEnergyRate));

    const combinedEnergy = Math.max(smoothEnergy, smoothUserEnergy);
    const motionMult = reducedMotionQuery.matches ? 0.12 : 1.0;
    const phaseSpeed = phase === 'muted' ? 0.35 : phase === 'connecting' ? 0.72 : 1.0;
    clockTime += dt * phaseSpeed;
    // Continuous phase accumulator prevents sudden jumps when speaking starts/stops
    flowTime += dt * (0.78 + combinedEnergy * 1.25) * phaseSpeed * motionMult;

    const targetLight = getTargetLightMode();
    smoothLightMode += (targetLight - smoothLightMode) * (1 - Math.exp(-dt * 8.0));

    renderer.draw(
      clockTime,
      flowTime,
      smoothLevel,
      smoothEnergy,
      smoothUserLevel,
      smoothUserEnergy,
      phase,
      reducedMotionQuery.matches,
      smoothLightMode,
      palette,
    );
    rafId = window.requestAnimationFrame(tick);
  };

  const applyState = (next: { visible: boolean; phase: OrbPhase; level?: number; userLevel?: number }): void => {
    visible = next.visible;
    phase = next.phase;
    if (typeof next.level === 'number' && Number.isFinite(next.level)) {
      targetLevel = Math.max(0, Math.min(1, next.level));
    }
    if (typeof next.userLevel === 'number' && Number.isFinite(next.userLevel)) {
      targetUserLevel = Math.max(0, Math.min(1, next.userLevel));
    }

    stage.dataset.visible = visible ? 'true' : 'false';
    stage.dataset.phase = phase;

    if (visible && rafId === undefined) {
      if (fixedHour === undefined) {
        palette = getDaytimeOrbPalette(getFractionalHour());
        lastPaletteCheck = performance.now();
      }
      lastFrameNow = performance.now();
      rafId = window.requestAnimationFrame(tick);
    } else if (!visible && rafId !== undefined) {
      window.cancelAnimationFrame(rafId);
      rafId = undefined;
    }
  };

  // Preview mode (?preview=live|idle|muted&bg=dark|light&time=morning|midday|evening|night&level=0.72)
  const preview = params.get('preview');
  if (preview !== null || window.granola === undefined) {
    const bg = params.get('bg') ?? 'dark';
    const layout = params.get('layout') ?? 'center';
    document.body.classList.add(layout === 'desktop' ? 'preview-desktop' : 'preview-mode');
    document.body.classList.add(bg === 'light' ? 'preview-light' : 'preview-dark');
    resize();

    const previewPhase: OrbPhase =
      preview === 'connecting' ? 'connecting' : preview === 'muted' ? 'muted' : 'live';
    const defaultLevel = preview === 'idle' ? 0 : previewPhase === 'live' ? 0.64 : 0;
    const baseLevel = Number(params.get('level') ?? defaultLevel);

    applyState({ visible: true, phase: previewPhase, level: baseLevel });

    if (previewPhase === 'live' && baseLevel > 0) {
      window.setInterval(() => {
        const t = performance.now() / 1000;
        const speechPulse = Math.max(
          0.1,
          Math.min(0.95, baseLevel + Math.sin(t * 2.8) * 0.18 + Math.sin(t * 6.4) * 0.08),
        );
        targetLevel = speechPulse;
      }, 60);
    }
    return;
  }

  window.granola.onOrbUpdate((payload) => {
    applyState(payload);
  });
}

bootOrb();
