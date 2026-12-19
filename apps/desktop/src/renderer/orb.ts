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
 * - Geometrically perfect circle (never deforms) with zero outer glow.
 * - Moves smoothly and gently when idle (waiting/listening to the user).
 * - Swells, brightens, and flows expressively when the AI speaks (`uLevel`).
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
  uniform float uTime;
  uniform float uLevel;          // AI speech energy (0 when idle/user talking, 0..1 when AI talks)
  uniform float uPhase;          // 0 = connecting, 1 = live, 2 = muted
  uniform float uReducedMotion;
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

  float noise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    float a = hash(i);
    float b = hash(i + vec2(1.0, 0.0));
    float c = hash(i + vec2(0.0, 1.0));
    float d = hash(i + vec2(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
  }

  float fbm(vec2 p) {
    float v = 0.0;
    float a = 0.5;
    mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);
    for (int i = 0; i < 4; i++) {
      v += a * noise(p);
      p = rot * p * 2.02 + vec2(1.7, 9.2);
      a *= 0.5;
    }
    return v;
  }

  void main() {
    vec2 p = vUv * 2.0 - 1.0;
    float r = length(p);
    float theta = atan(p.y, p.x);

    float isMuted = step(1.5, uPhase);
    float motionScale = mix(1.0, 0.10, uReducedMotion);

    // Smooth continuous drift even when idle; intensifies when the AI speaks
    float aiEnergy = mix(uLevel, 0.0, isMuted);
    float t = uTime * mix(1.0, 0.30, isMuted) * motionScale;

    // Perfect circle — constant radius, never deforms, zero outer glow
    float radius = 0.72;
    float d = r - radius;
    float circleAlpha = 1.0 - smoothstep(-0.009, 0.009, d);

    if (circleAlpha <= 0.001) {
      gl_FragColor = vec4(0.0);
      return;
    }

    vec2 np = p / radius;
    float nr = clamp(r / radius, 0.0, 1.0);

    // --- 1. Deep obsidian/midnight base ---
    vec3 col = mix(uCoreDark, uCoreMid, smoothstep(0.0, 1.0, 1.0 - nr * 0.62));

    // --- 2. Smoothly moving internal shader gradients (idle drift + AI speech surge) ---
    vec2 flowUv = np * 1.85 + vec2(sin(t * 0.45) * 0.38, cos(t * 0.36) * 0.28);
    float warp = fbm(flowUv + vec2(t * 0.20, -t * 0.24));
    float warp2 = fbm(flowUv * 1.32 + vec2(warp * 1.15 - t * 0.16, t * 0.22));

    // Gentle figure-eight idle drift that opens up when the AI talks
    vec2 cloudOffset = vec2(
      sin(t * 0.62) * (0.09 + aiEnergy * 0.12),
      -0.11 + cos(t * 0.48) * (0.055 + aiEnergy * 0.075) + aiEnergy * 0.08
    ) * motionScale;

    vec2 cp = np - cloudOffset;
    float tilt = sin(t * 0.46) * (0.16 + aiEnergy * 0.22) * motionScale;
    mat2 rotCloud = mat2(cos(tilt), -sin(tilt), sin(tilt), cos(tilt));
    vec2 q = rotCloud * cp;

    // Spatially separate orange and blue lobes so complementary hues stay vivid
    // instead of summing into flat white in the middle.
    float warmSpread = mix(1.06, 0.86, uBlueBalance) + aiEnergy * 0.16;
    float blueSpread = mix(0.84, 1.12, uBlueBalance) + aiEnergy * 0.18;

    // Warm orange-amber lobe
    vec2 warmOffset = vec2(
      mix(-0.08, 0.14, uBlueBalance) + sin(t * 0.55 + 0.7) * (0.06 + aiEnergy * 0.08) * motionScale,
      mix(0.08, -0.14, uBlueBalance)
    );
    vec2 warmSpace = (q - warmOffset) / vec2(0.62 * warmSpread, 0.30 * warmSpread);
    float warmDist = length(warmSpace + (vec2(warp, warp2) - 0.5) * (0.26 + aiEnergy * 0.22));
    float warmField = exp(-warmDist * warmDist * 2.55);

    float warmBand = smoothstep(-0.20, 0.24, q.y - warmOffset.y + (warp - 0.5) * 0.16);
    vec3 warmTone = mix(uOrangeBright, uOrangeDeep, smoothstep(0.18, 0.88, warmBand));

    // Blue-cyan lobe
    vec2 blueOffset = vec2(
      mix(0.06, -0.10, uBlueBalance) + cos(t * 0.58 - 0.5) * (0.07 + aiEnergy * 0.08) * motionScale,
      mix(-0.18, 0.06, uBlueBalance)
    );
    vec2 blueSpace = (q - blueOffset) / vec2(0.58 * blueSpread, 0.30 * blueSpread);
    float blueDist = length(blueSpace + (vec2(warp2, warp) - 0.5) * (0.24 + aiEnergy * 0.20));
    float blueField = exp(-blueDist * blueDist * 2.55);

    vec3 blueTone = mix(uBlueDeep, uBlueLight, smoothstep(0.22, 0.90, blueField + warp * 0.20));

    // Blend by relative dominance instead of raw additive RGB sum so both orange
    // and blue stay deeply saturated even where they meet.
    float warmEnergy = warmField * mix(1.08, 0.78, uBlueBalance);
    float blueEnergy = blueField * mix(0.76, 1.12, uBlueBalance);
    float totalField = clamp(warmEnergy + blueEnergy - warmEnergy * blueEnergy * 0.45, 0.0, 1.25);
    float blueRatio = blueEnergy / max(warmEnergy + blueEnergy, 0.0001);
    vec3 blendedHue = mix(warmTone, blueTone, smoothstep(0.18, 0.82, blueRatio));

    float speakBoost = 0.84 + aiEnergy * 0.48;
    vec3 innerGlow = blendedHue * totalField * speakBoost;

    // Keep inner gradient tucked cleanly inside the sphere
    float innerContain = smoothstep(0.96, 0.68, nr);
    innerGlow *= innerContain * mix(1.0, 0.28, isMuted);

    // Subtle atmospheric bounce inside the lower glass
    float lowerBounce = smoothstep(0.18, -0.88, np.y) * smoothstep(0.38, 0.98, nr);
    vec3 bounceCol = mix(uOrangeDeep * 0.24, uBlueDeep * 0.30, uBlueBalance);
    col += bounceCol * lowerBounce * (0.32 + aiEnergy * 0.28) * mix(1.0, 0.20, isMuted);
    col += innerGlow;

    // --- 3. Crisp gradient border along the exact circle edge (no outer glow) ---
    float edgeBand = smoothstep(0.935, 0.996, nr);
    float crispRim = smoothstep(0.972, 0.998, nr);
    float innerFresnel = pow(smoothstep(0.76, 1.0, nr), 4.0);

    // Rim gradient rotates gently on idle and shifts more dynamically when AI talks
    float rimAngle = theta + sin(t * 0.42) * (0.34 + aiEnergy * 0.38) * motionScale;
    float sideArc = pow(abs(cos(rimAngle)), 1.4);
    float bottomArc = smoothstep(0.12, -0.92, sin(theta));
    float topFade = mix(0.18, 1.0, smoothstep(0.92, -0.18, sin(theta)));

    // Daytime-aware rim color mix: both orange and blue present, lead color follows daytime
    vec3 sideLead = mix(uRimWarm, uRimBlue, uBlueBalance * 0.55);
    vec3 bottomLead = mix(uRimBlue, uRimWarm, (1.0 - uBlueBalance) * 0.22);
    vec3 rimColor = mix(uRimTop, sideLead, smoothstep(0.12, 0.78, sideArc));
    rimColor = mix(rimColor, bottomLead, bottomArc * (0.86 - sideArc * 0.38));
    // Add a warm orange glint on the opposite side even during blue-first hours
    float warmGlint = smoothstep(0.45, 0.95, cos(theta - t * 0.35)) * (1.0 - bottomArc * 0.6);
    rimColor = mix(rimColor, uRimWarm, warmGlint * mix(0.45, 0.38, uBlueBalance));
    rimColor = mix(rimColor, vec3(0.48, 0.58, 0.72), isMuted * 0.8);

    float rimStrength = (crispRim * 1.32 + edgeBand * 0.48 + innerFresnel * 0.32) * topFade * (0.86 + aiEnergy * 0.36);
    col += rimColor * rimStrength;

    // Gentle filmic tone-map
    col = col / (1.0 + col * 0.22);

    // Premultiplied alpha strictly bounded to the perfect circle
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
    level: number,
    phase: OrbPhase,
    reducedMotion: boolean,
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
  const uLevel = gl.getUniformLocation(program, 'uLevel');
  const uPhase = gl.getUniformLocation(program, 'uPhase');
  const uReducedMotion = gl.getUniformLocation(program, 'uReducedMotion');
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
    draw(timeSec, level, phase, reducedMotion, palette) {
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform1f(uTime, timeSec);
      gl.uniform1f(uLevel, level);
      gl.uniform1f(uPhase, phase === 'muted' ? 2 : phase === 'live' ? 1 : 0);
      gl.uniform1f(uReducedMotion, reducedMotion ? 1 : 0);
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
    draw(timeSec, level, phase, reducedMotion, palette) {
      if (ctx === null) return;
      ctx.clearRect(0, 0, cssWidth, cssHeight);

      const cx = cssWidth / 2;
      const cy = cssHeight / 2;
      const t = reducedMotion ? 0 : timeSec;
      const energy = phase === 'muted' ? 0 : level;
      const radius = Math.min(cssWidth, cssHeight) * 0.36;

      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.clip();

      ctx.fillStyle = rgbCss(palette.coreDark, 1);
      ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);

      const gx = cx + Math.sin(t * 0.62) * radius * (0.09 + energy * 0.12);
      const gy = cy + radius * 0.11 + Math.cos(t * 0.48) * radius * (0.055 + energy * 0.07);

      const warm = ctx.createRadialGradient(gx, gy - radius * 0.04, radius * 0.05, gx, gy, radius * 0.62);
      warm.addColorStop(0, rgbCss(palette.orangeBright, phase === 'muted' ? 0.22 : 0.85));
      warm.addColorStop(0.5, rgbCss(palette.orangeDeep, phase === 'muted' ? 0.14 : 0.65));
      warm.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = warm;
      ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);

      const blue = ctx.createRadialGradient(gx, gy + radius * 0.14, radius * 0.04, gx, gy + radius * 0.14, radius * 0.56);
      blue.addColorStop(0, rgbCss(palette.blueLight, phase === 'muted' ? 0.2 : 0.85));
      blue.addColorStop(0.55, rgbCss(palette.blueDeep, phase === 'muted' ? 0.12 : 0.6));
      blue.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = blue;
      ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);
      ctx.restore();

      const rim = ctx.createLinearGradient(cx - radius, cy - radius * 0.3, cx + radius, cy + radius);
      rim.addColorStop(0, rgbCss(palette.rimTop, 0.35));
      rim.addColorStop(0.45, rgbCss(palette.rimWarm, 0.92));
      rim.addColorStop(0.8, rgbCss(palette.rimBlue, 0.95));
      rim.addColorStop(1, rgbCss(palette.rimWarm, 0.88));
      ctx.strokeStyle = rim;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(cx, cy, radius - 1, 0, Math.PI * 2);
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

  const params = new URLSearchParams(window.location.search);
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
  let rafId: number | undefined;
  let startTime = performance.now();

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

    if (fixedHour === undefined && now - lastPaletteCheck >= 60_000) {
      lastPaletteCheck = now;
      palette = getDaytimeOrbPalette(getFractionalHour());
    }

    const elapsedSec = (now - startTime) / 1000;
    const rate = targetLevel > smoothLevel ? 0.24 : 0.09;
    smoothLevel += (targetLevel - smoothLevel) * rate;

    renderer.draw(elapsedSec, smoothLevel, phase, reducedMotionQuery.matches, palette);
    rafId = window.requestAnimationFrame(tick);
  };

  const applyState = (next: { visible: boolean; phase: OrbPhase; level?: number }): void => {
    visible = next.visible;
    phase = next.phase;
    if (typeof next.level === 'number' && Number.isFinite(next.level)) {
      targetLevel = Math.max(0, Math.min(1, next.level));
    }

    stage.dataset.visible = visible ? 'true' : 'false';
    stage.dataset.phase = phase;

    if (visible && rafId === undefined) {
      if (fixedHour === undefined) {
        palette = getDaytimeOrbPalette(getFractionalHour());
        lastPaletteCheck = performance.now();
      }
      startTime = performance.now();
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
