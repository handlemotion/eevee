/**
 * Real-time WebGL shader speech indicator ("mushy ball" orb) for Granola.
 *
 * Visual anatomy:
 * - Softly dissolving dark obsidian/velvet spherical core whose top/sides lose
 *   naturally into the background.
 * - Luminous, color-shifting Fresnel border/rim (molten amber-gold, ice cyan,
 *   cobalt blue) with a delicate outer gradient aura that fades cleanly to 0 alpha.
 * - Moving, speech-reactive shader plasma gradient glowing inside the orb.
 * - Organic harmonic wobble ("mushy ball") driven smoothly by live speech level.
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
  uniform float uLevel;
  uniform float uPhase; // 0 = connecting, 1 = live, 2 = muted
  uniform float uReducedMotion;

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
    // Centered coordinates in [-1, 1]
    vec2 p = vUv * 2.0 - 1.0;
    float r = length(p);
    float theta = atan(p.y, p.x);

    float isLive = 1.0 - step(1.5, uPhase) * 0.85;
    float isMuted = step(1.5, uPhase);
    float isConnecting = 1.0 - step(0.5, uPhase);

    float motionScale = mix(1.0, 0.12, uReducedMotion);
    float t = uTime * mix(1.0, 0.25, isMuted) * motionScale;
    float energy = mix(uLevel, 0.04, isMuted);

    // Organic "mushy" radius deformation responding smoothly to speech
    float breathe = sin(t * 1.8) * 0.010;
    float mushAmp = (0.008 + energy * 0.030) * motionScale;
    float wobble =
      sin(theta * 2.0 + t * 1.45) * 0.55 +
      sin(theta * 3.0 - t * 2.05 + 0.8) * 0.30 +
      sin(theta * 5.0 + t * 2.65 - 1.1) * 0.15;
    float radius = 0.46 + breathe + energy * 0.032 + wobble * mushAmp;

    // Signed distance to the organic orb surface (negative inside, positive outside)
    float d = r - radius;
    float insideMask = 1.0 - smoothstep(-0.012, 0.010, d);

    // Normalized radial coordinate inside the sphere
    float nr = clamp(r / max(radius, 0.001), 0.0, 1.0);
    float z = sqrt(max(0.0, 1.0 - nr * nr));

    // --- 1. Dark velvety core that loses softly into the background ---
    vec3 coreBase = mix(
      vec3(0.014, 0.016, 0.038),
      vec3(0.028, 0.030, 0.058),
      smoothstep(0.0, 1.0, z)
    );

    // --- 2. Moving shader gradient INSIDE the sphere ---
    vec2 flowUv = p * 2.25 + vec2(sin(t * 0.52) * 0.32, cos(t * 0.40) * 0.26);
    float warp = fbm(flowUv + vec2(0.0, -t * 0.30));
    float warp2 = fbm(flowUv * 1.35 + vec2(warp * 1.15, t * 0.22));

    // Molten glowing inner cloud floating in the lower-mid hemisphere (ref 4)
    vec2 cloudCenter = vec2(
      sin(t * 0.82) * (0.035 + energy * 0.045),
      -0.065 + cos(t * 0.68) * 0.025 + energy * 0.02
    );
    vec2 q = (p - cloudCenter) / vec2(radius * 0.84, radius * 0.52);
    float cloudDist = length(q + (vec2(warp, warp2) - 0.5) * (0.34 + energy * 0.20));

    // Warm molten amber/orange band (upper part of inner cloud)
    float warmMask = exp(-cloudDist * cloudDist * (2.4 - energy * 0.55));
    float warmBias = smoothstep(-0.22, 0.24, p.y - cloudCenter.y + (warp - 0.5) * 0.14);

    // Luminous ice-cyan heart (lower part of inner cloud)
    vec2 iceCenter = cloudCenter + vec2(cos(t * 0.85) * 0.025, -0.095);
    float iceDist = length((p - iceCenter) / vec2(radius * 0.64, radius * 0.42) + (warp2 - 0.5) * 0.24);
    float iceMask = exp(-iceDist * iceDist * (3.4 - energy * 0.55));

    // Secondary emerald-cyan / cobalt swirl (from refs 2 & 3)
    vec2 aquaCenter = vec2(
      cos(t * 0.64 + 1.4) * 0.12,
      sin(t * 0.54 + 0.6) * 0.09 - 0.04
    );
    float aquaDist = length((p - aquaCenter) / (radius * 0.80) + (warp - 0.5) * 0.32);
    float aquaMask = exp(-aquaDist * aquaDist * 2.8);

    vec3 colAmber = vec3(1.0, 0.38, 0.04);
    vec3 colGold = vec3(1.0, 0.68, 0.08);
    vec3 colIce = vec3(0.68, 0.94, 1.0);
    vec3 colCyan = vec3(0.04, 0.86, 0.98);
    vec3 colEmerald = vec3(0.06, 0.90, 0.56);
    vec3 colCobalt = vec3(0.08, 0.30, 0.98);

    // Blend palette based on state
    vec3 warmTone = mix(colAmber, colGold, clamp(warp2 * 1.15, 0.0, 1.0));
    vec3 coolTone = mix(colCyan, colEmerald, smoothstep(0.28, 0.74, warp));
    coolTone = mix(coolTone, colCobalt, isConnecting * 0.55);

    vec3 innerCloud =
      warmTone * warmMask * (0.58 + warmBias * 0.68) * mix(1.0, 0.42, isConnecting) +
      colIce * iceMask * (0.56 + energy * 0.26) +
      coolTone * aquaMask * (0.32 + energy * 0.40);

    // Deep obsidian dome near upper inner half so the top feels dark & glassy
    float topFade = smoothstep(0.45, -0.22, p.y / max(radius, 0.001));
    innerCloud *= mix(0.42, 1.05, topFade);
    innerCloud *= mix(1.0, 0.28, isMuted);

    // --- 3. Iridescent glowing border / Fresnel rim ---
    float fresnel = pow(smoothstep(0.22, 1.0, nr), 4.6);
    float rimLine = exp(-abs(d) * 58.0);
    float rimGlow = exp(-abs(d) * 18.0);

    // Warm amber/gold on sides, ice-cyan/cobalt on bottom, fading softly at top
    float sideWeight = pow(abs(cos(theta)), 1.55);
    float bottomWeight = smoothstep(0.35, -0.85, sin(theta));
    float topAttenuation = mix(0.20, 1.0, smoothstep(0.95, 0.08, sin(theta)));

    float rimShift = 0.5 + 0.5 * sin(theta * 2.0 - t * 0.85 + warp * 1.8);
    vec3 rimWarm = mix(colAmber, colGold, sideWeight);
    vec3 rimCool = mix(colCobalt, colCyan, bottomWeight * 0.78 + rimShift * 0.22);
    vec3 rimColor = mix(rimCool, rimWarm, sideWeight * (0.82 - isConnecting * 0.35));
    rimColor = mix(rimColor, colEmerald, smoothstep(0.62, 0.92, warp2) * 0.32 * (1.0 - isConnecting));
    rimColor = mix(rimColor, vec3(0.45, 0.56, 0.74), isMuted * 0.75);

    float rimIntensity = (0.82 + energy * 0.45) * topAttenuation;

    // --- 4. Soft luminous outer gradient aura (pure saturated color, zero grey mud on light bg) ---
    float outerDist = max(d, 0.0);
    float outerFalloff = exp(-outerDist * (8.4 - energy * 2.4));
    float edgeClamp = 1.0 - smoothstep(0.76, 0.98, r);
    float outerAlpha = clamp(outerFalloff * edgeClamp * (0.48 + energy * 0.30) * mix(1.0, 0.30, isMuted), 0.0, 1.0);

    float auraAngle = 0.5 + 0.5 * sin(theta - t * 0.6 + warp * 2.2);
    vec3 auraCol = mix(colCobalt, colCyan, auraAngle);
    auraCol = mix(auraCol, colEmerald, smoothstep(0.38, 0.82, warp2) * 0.48 * (1.0 - isConnecting));
    auraCol = mix(auraCol, colAmber, sideWeight * 0.36 * (1.0 - isConnecting));
    auraCol = mix(auraCol, vec3(0.36, 0.48, 0.68), isMuted * 0.8);

    // --- 5. Clean premultiplied compositing (sphere over luminous outer aura) ---
    vec3 insideCol = coreBase + innerCloud + rimColor * (fresnel * 0.78 + rimLine * 1.15) * rimIntensity;
    // Gentle tone-map inside the orb so highlights stay rich and saturated
    insideCol = insideCol / (1.0 + insideCol * 0.32);

    float sphereAlpha = insideMask * (0.92 + 0.08 * bottomWeight);
    float rimOuterAlpha = clamp((rimLine * 0.92 + rimGlow * 0.34) * rimIntensity * edgeClamp, 0.0, 1.0);

    // Composite outer aura -> rim bloom -> dark sphere with inner shader
    vec3 premulOuter = auraCol * outerAlpha;
    vec3 premulRim = rimColor * rimOuterAlpha;
    vec3 premulBg = premulOuter + premulRim * (1.0 - outerAlpha * 0.35);
    float bgAlpha = clamp(max(outerAlpha, rimOuterAlpha), 0.0, 1.0);

    vec3 outPremul = insideCol * sphereAlpha + premulBg * (1.0 - sphereAlpha);
    float outAlpha = clamp(sphereAlpha + bgAlpha * (1.0 - sphereAlpha), 0.0, 1.0);

    gl_FragColor = vec4(outPremul, outAlpha);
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
  draw(timeSec: number, level: number, phase: OrbPhase, reducedMotion: boolean): void;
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
    draw(timeSec, level, phase, reducedMotion) {
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform1f(uTime, timeSec);
      gl.uniform1f(uLevel, level);
      gl.uniform1f(uPhase, phase === 'muted' ? 2 : phase === 'live' ? 1 : 0);
      gl.uniform1f(uReducedMotion, reducedMotion ? 1 : 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
  };
}

function createCanvas2DRenderer(canvas: HTMLCanvasElement): OrbRenderer {
  const ctx = canvas.getContext('2d');
  let cssWidth = 180;
  let cssHeight = 180;

  return {
    resize(width, height, dpr) {
      cssWidth = width;
      cssHeight = height;
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
      ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
    },
    draw(timeSec, level, phase, reducedMotion) {
      if (ctx === null) return;
      ctx.clearRect(0, 0, cssWidth, cssHeight);

      const cx = cssWidth / 2;
      const cy = cssHeight / 2;
      const t = reducedMotion ? 0 : timeSec;
      const energy = phase === 'muted' ? 0.04 : level;
      const baseR = Math.min(cssWidth, cssHeight) * (0.24 + energy * 0.025 + Math.sin(t * 2) * 0.006);

      // Soft outer aura
      const outer = ctx.createRadialGradient(cx, cy, baseR * 0.72, cx, cy, baseR * 1.95);
      if (phase === 'muted') {
        outer.addColorStop(0, 'rgba(90, 115, 160, 0.42)');
        outer.addColorStop(1, 'rgba(90, 115, 160, 0)');
      } else {
        outer.addColorStop(0, 'rgba(20, 100, 255, 0.52)');
        outer.addColorStop(0.45, 'rgba(12, 224, 232, 0.28)');
        outer.addColorStop(0.75, 'rgba(16, 235, 152, 0.10)');
        outer.addColorStop(1, 'rgba(0, 0, 0, 0)');
      }
      ctx.fillStyle = outer;
      ctx.beginPath();
      ctx.arc(cx, cy, baseR * 1.95, 0, Math.PI * 2);
      ctx.fill();

      // Dark sphere core
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, baseR, 0, Math.PI * 2);
      ctx.clip();

      const core = ctx.createRadialGradient(cx, cy - baseR * 0.2, baseR * 0.1, cx, cy, baseR);
      core.addColorStop(0, 'rgba(14, 16, 30, 0.94)');
      core.addColorStop(1, 'rgba(6, 7, 15, 0.92)');
      ctx.fillStyle = core;
      ctx.fillRect(cx - baseR, cy - baseR, baseR * 2, baseR * 2);

      // Moving inner molten gradient
      const gx = cx + Math.sin(t * 0.9) * baseR * 0.14;
      const gy = cy + baseR * 0.18 + Math.cos(t * 0.7) * baseR * 0.06;
      const inner = ctx.createRadialGradient(gx, gy, baseR * 0.05, gx, gy, baseR * 0.82);
      if (phase === 'muted') {
        inner.addColorStop(0, 'rgba(130, 155, 195, 0.35)');
        inner.addColorStop(1, 'rgba(0, 0, 0, 0)');
      } else {
        inner.addColorStop(0, 'rgba(220, 250, 255, 0.92)');
        inner.addColorStop(0.42, 'rgba(255, 148, 28, 0.72)');
        inner.addColorStop(0.76, 'rgba(18, 200, 220, 0.24)');
        inner.addColorStop(1, 'rgba(0, 0, 0, 0)');
      }
      ctx.fillStyle = inner;
      ctx.fillRect(cx - baseR, cy - baseR, baseR * 2, baseR * 2);
      ctx.restore();

      // Glowing gradient border
      const rim = ctx.createLinearGradient(cx - baseR, cy - baseR * 0.4, cx + baseR, cy + baseR);
      if (phase === 'muted') {
        rim.addColorStop(0, 'rgba(130, 150, 190, 0.15)');
        rim.addColorStop(1, 'rgba(130, 150, 190, 0.55)');
      } else {
        rim.addColorStop(0, 'rgba(255, 130, 30, 0.25)');
        rim.addColorStop(0.45, 'rgba(255, 168, 36, 0.92)');
        rim.addColorStop(0.8, 'rgba(140, 232, 255, 0.95)');
        rim.addColorStop(1, 'rgba(255, 168, 36, 0.78)');
      }
      ctx.strokeStyle = rim;
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.arc(cx, cy, baseR, 0, Math.PI * 2);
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

  let visible = false;
  let phase: OrbPhase = 'hidden';
  let targetLevel = 0;
  let smoothLevel = 0;
  let rafId: number | undefined;
  let startTime = performance.now();

  const resize = (): void => {
    const rect = stage.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    renderer.resize(rect.width || 180, rect.height || 180, dpr);
  };
  resize();
  window.addEventListener('resize', resize);

  const tick = (now: number): void => {
    rafId = undefined;
    if (!visible) return;

    const elapsedSec = (now - startTime) / 1000;
    // Fast attack, smooth liquid decay
    const rate = targetLevel > smoothLevel ? 0.26 : 0.11;
    smoothLevel += (targetLevel - smoothLevel) * rate;

    renderer.draw(elapsedSec, smoothLevel, phase, reducedMotionQuery.matches);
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
      startTime = performance.now();
      rafId = window.requestAnimationFrame(tick);
    } else if (!visible && rafId !== undefined) {
      window.cancelAnimationFrame(rafId);
      rafId = undefined;
    }
  };

  // Preview mode for browser verification (?preview=live|connecting|muted&bg=dark|light&level=0.72)
  const params = new URLSearchParams(window.location.search);
  const preview = params.get('preview');
  if (preview !== null || window.granola === undefined) {
    const bg = params.get('bg') ?? 'dark';
    const layout = params.get('layout') ?? 'center';
    document.body.classList.add(layout === 'desktop' ? 'preview-desktop' : 'preview-mode');
    document.body.classList.add(bg === 'light' ? 'preview-light' : 'preview-dark');
    resize();

    const previewPhase: OrbPhase =
      preview === 'connecting' ? 'connecting' : preview === 'muted' ? 'muted' : 'live';
    const baseLevel = Number(params.get('level') ?? (previewPhase === 'live' ? 0.64 : previewPhase === 'connecting' ? 0.32 : 0));

    applyState({ visible: true, phase: previewPhase, level: baseLevel });

    // Subtle synthetic speech cadence in preview so the shader breathes naturally
    if (previewPhase !== 'muted') {
      window.setInterval(() => {
        const t = performance.now() / 1000;
        const speechPulse = Math.max(
          0.12,
          Math.min(0.95, baseLevel + Math.sin(t * 3.1) * 0.18 + Math.sin(t * 7.3) * 0.08),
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
