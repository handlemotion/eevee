/**
 * Real-time WebGL shader speech indicator orb for Granola.
 *
 * Visual anatomy:
 * - Geometrically perfect circle (never deforms) with zero outer glow.
 * - Deep obsidian-black interior that contrasts cleanly with the gradients.
 * - Crisp, razor-thin gradient border along the sphere's edge (warm orange/gold
 *   on the sides, ice-cyan along the bottom, fading softly toward the top).
 * - Moving, speech-reactive shader gradient cloud floating inside the sphere
 *   (molten orange/amber/gold above luminous ice-white/cyan).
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

    float isMuted = step(1.5, uPhase);
    float isConnecting = 1.0 - step(0.5, uPhase);

    float motionScale = mix(1.0, 0.12, uReducedMotion);
    float t = uTime * mix(1.0, 0.25, isMuted) * motionScale;
    float energy = mix(uLevel, 0.03, isMuted);

    // Perfect circle — constant radius, never deforms, zero outer glow
    float radius = 0.72;
    float d = r - radius;
    float circleAlpha = 1.0 - smoothstep(-0.009, 0.009, d);

    if (circleAlpha <= 0.001) {
      gl_FragColor = vec4(0.0);
      return;
    }

    // Normalized coordinates inside the perfect circle
    vec2 np = p / radius;
    float nr = clamp(r / radius, 0.0, 1.0);

    // --- 1. Deep dark obsidian/midnight base ---
    vec3 col = mix(
      vec3(0.020, 0.014, 0.048),
      vec3(0.034, 0.022, 0.072),
      smoothstep(0.0, 1.0, 1.0 - nr * 0.6)
    );

    // --- 2. Moving internal shader gradient (reacts to speech & time) ---
    float speed = 0.65 + energy * 0.85;
    vec2 flowUv = np * 1.9 + vec2(sin(t * 0.55) * 0.42, cos(t * 0.42) * 0.30);
    float warp = fbm(flowUv + vec2(t * 0.22, -t * 0.28));
    float warp2 = fbm(flowUv * 1.3 + vec2(warp * 1.1 - t * 0.18, t * 0.24));

    // Floating center moves smoothly inside the lower-mid sphere as speech flows
    vec2 cloudOffset = vec2(
      sin(t * 0.85) * (0.08 + energy * 0.10),
      -0.12 + cos(t * 0.68) * (0.045 + energy * 0.06) + energy * 0.06
    ) * motionScale;

    vec2 cp = np - cloudOffset;
    // Slight organic tilt/drift of the inner gradient only (circle stays fixed)
    float tilt = sin(t * 0.6) * (0.14 + energy * 0.16) * motionScale;
    mat2 rotCloud = mat2(cos(tilt), -sin(tilt), sin(tilt), cos(tilt));
    vec2 q = rotCloud * cp;

    // Horizontal elliptical molten cloud (matching reference proportions)
    vec2 warmSpace = q / vec2(0.68 + energy * 0.10, 0.36 + energy * 0.08);
    float warmDist = length(warmSpace + (vec2(warp, warp2) - 0.5) * (0.28 + energy * 0.22));
    float warmField = exp(-warmDist * warmDist * 2.35);

    // Warm orange -> tangerine -> golden-yellow gradient across upper/mid cloud
    float warmHeight = smoothstep(-0.22, 0.26, q.y + (warp - 0.5) * 0.16);
    vec3 colDeepOrange = vec3(1.0, 0.28, 0.02);
    vec3 colAmber = vec3(1.0, 0.56, 0.04);
    vec3 colGold = vec3(1.0, 0.82, 0.16);
    vec3 warmGradient = mix(colGold, mix(colAmber, colDeepOrange, smoothstep(0.35, 0.95, warmHeight)), smoothstep(0.05, 0.85, warmHeight));

    // Luminous ice-white / pale aqua-cyan lower half of the inner cloud
    vec2 iceCenter = vec2(sin(t * 0.95 + 1.1) * (0.05 + energy * 0.06) * motionScale, -0.15 - energy * 0.02);
    vec2 iceSpace = (q - iceCenter) / vec2(0.50 + energy * 0.08, 0.28 + energy * 0.06);
    float iceDist = length(iceSpace + (vec2(warp2, warp) - 0.5) * (0.24 + energy * 0.18));
    float iceField = exp(-iceDist * iceDist * 2.8);

    vec3 colIceWhite = vec3(0.92, 0.99, 1.0);
    vec3 colIceCyan = vec3(0.46, 0.88, 0.98);
    vec3 iceGradient = mix(colIceCyan, colIceWhite, smoothstep(0.15, 0.85, iceField));

    // Blend connecting/muted palette cleanly
    vec3 activeWarm = mix(warmGradient, vec3(0.14, 0.54, 1.0), isConnecting * 0.45);
    vec3 activeIce = mix(iceGradient, vec3(0.55, 0.92, 1.0), isConnecting * 0.35);

    vec3 innerGlow =
      activeWarm * warmField * (0.95 + energy * 0.35) +
      activeIce * iceField * (0.85 + energy * 0.30);

    // Keep the inner gradient cleanly tucked inside the sphere away from the rim
    float innerContain = smoothstep(0.96, 0.70, nr);
    innerGlow *= innerContain * mix(1.0, 0.25, isMuted);

    // Subtle warm/violet atmospheric bounce inside the lower glass
    float lowerBounce = smoothstep(0.15, -0.85, np.y) * smoothstep(0.4, 0.98, nr);
    vec3 bounceCol = mix(vec3(0.20, 0.08, 0.04), vec3(0.06, 0.14, 0.22), smoothstep(-0.3, -0.85, np.y));
    col += bounceCol * lowerBounce * (0.35 + energy * 0.25) * mix(1.0, 0.2, isMuted);
    col += innerGlow;

    // --- 3. Crisp gradient border along the exact circle edge (no outer glow) ---
    // Sharp inner rim + tight Fresnel gradient hugging the inside edge
    float edgeBand = smoothstep(0.935, 0.996, nr);
    float crispRim = smoothstep(0.972, 0.998, nr);
    float innerFresnel = pow(smoothstep(0.76, 1.0, nr), 4.0);

    // Angular gradient around the border (slowly shifts with time & speech)
    float rimAngle = theta + sin(t * 0.55) * (0.28 + energy * 0.32) * motionScale;
    float sideArc = pow(abs(cos(rimAngle)), 1.45);
    float bottomArc = smoothstep(0.10, -0.92, sin(theta));
    float topFade = mix(0.16, 1.0, smoothstep(0.92, -0.18, sin(theta)));

    vec3 rimOrange = mix(vec3(1.0, 0.36, 0.04), vec3(1.0, 0.78, 0.12), smoothstep(0.2, 0.85, sideArc));
    vec3 rimIce = mix(vec3(0.54, 0.82, 0.98), vec3(0.88, 0.96, 1.0), bottomArc);
    vec3 rimTopPlum = vec3(0.55, 0.22, 0.36);

    vec3 rimColor = mix(rimTopPlum, rimOrange, smoothstep(0.15, 0.75, sideArc));
    rimColor = mix(rimColor, rimIce, bottomArc * (0.85 - sideArc * 0.45));
    rimColor = mix(rimColor, vec3(0.48, 0.58, 0.72), isMuted * 0.8);

    float rimStrength = (crispRim * 1.35 + edgeBand * 0.48 + innerFresnel * 0.32) * topFade * (0.88 + energy * 0.28);
    col += rimColor * rimStrength;

    // Gentle filmic tone-map so saturated oranges and cyans stay crisp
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
      const energy = phase === 'muted' ? 0.03 : level;
      const radius = Math.min(cssWidth, cssHeight) * 0.36;

      // Perfect circle clip (zero outer glow)
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.clip();

      // Deep dark interior
      ctx.fillStyle = '#080614';
      ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);

      // Moving warm amber/orange inner gradient
      const gx = cx + Math.sin(t * 0.85) * radius * (0.08 + energy * 0.1);
      const gy = cy + radius * 0.12 + Math.cos(t * 0.68) * radius * 0.05;
      const warm = ctx.createRadialGradient(gx, gy - radius * 0.04, radius * 0.06, gx, gy, radius * 0.64);
      if (phase === 'muted') {
        warm.addColorStop(0, 'rgba(130, 150, 185, 0.32)');
        warm.addColorStop(1, 'rgba(0, 0, 0, 0)');
      } else {
        warm.addColorStop(0, 'rgba(255, 200, 38, 0.94)');
        warm.addColorStop(0.48, 'rgba(255, 112, 12, 0.78)');
        warm.addColorStop(1, 'rgba(0, 0, 0, 0)');
      }
      ctx.fillStyle = warm;
      ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);

      // Moving ice-cyan lower highlight
      const ice = ctx.createRadialGradient(gx, gy + radius * 0.18, radius * 0.04, gx, gy + radius * 0.18, radius * 0.44);
      if (phase !== 'muted') {
        ice.addColorStop(0, 'rgba(232, 252, 255, 0.94)');
        ice.addColorStop(0.55, 'rgba(116, 224, 248, 0.56)');
        ice.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = ice;
        ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);
      }
      ctx.restore();

      // Crisp gradient border strictly on the circle perimeter
      const rim = ctx.createLinearGradient(cx - radius, cy - radius * 0.3, cx + radius, cy + radius);
      if (phase === 'muted') {
        rim.addColorStop(0, 'rgba(120, 140, 175, 0.25)');
        rim.addColorStop(1, 'rgba(120, 140, 175, 0.6)');
      } else {
        rim.addColorStop(0, 'rgba(170, 68, 96, 0.3)');
        rim.addColorStop(0.45, 'rgba(255, 138, 18, 0.95)');
        rim.addColorStop(0.8, 'rgba(182, 232, 255, 0.95)');
        rim.addColorStop(1, 'rgba(255, 174, 28, 0.92)');
      }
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
