import { useEffect, useRef } from 'react';

const VERT_SRC = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

/**
 * Rounded-pill (capsule) SDF shader: renders an obsidian black pill with
 * organic, inconsistent warm amber & cool cyan internal rim glow pooling
 * along shifting sides of the pill's inner border while other sides stay dark.
 */
const FRAG_SRC = `
precision mediump float;
varying vec2 v_uv;
uniform float u_time;
uniform float u_seed;
uniform vec2 u_res;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i + vec2(0.0, 0.0)), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 3; i++) {
    v += a * noise(p);
    p = p * 2.04 + vec2(11.3, 5.7);
    a *= 0.5;
  }
  return v;
}

// Signed distance to a rounded box (capsule when r == half-height) in pixel space.
float sdRoundedBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + vec2(r);
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

void main() {
  vec2 res = max(u_res, vec2(1.0));
  vec2 p = (v_uv - 0.5) * res;
  vec2 halfSize = res * 0.5;
  float radius = min(halfSize.x, halfSize.y);

  float d = sdRoundedBox(p, halfSize, radius);
  if (d > 0.5) discard;

  float t = u_time + u_seed;

  // Normalized perimeter direction around the pill (stretched into unit space so
  // sides and caps both participate organically).
  vec2 normP = p / max(halfSize, vec2(1.0));
  float lenN = length(normP);
  vec2 dir = lenN > 0.001 ? normP / lenN : vec2(1.0, 0.0);

  // Distance inward from the pill's outer edge (0 at border, positive inward)
  float insetPx = max(0.0, -d);

  // Organic noise along the perimeter so the glow width and intensity are uneven
  float n1 = fbm(normP * vec2(2.2, 1.8) + vec2(t * 0.22, -t * 0.17));
  float n2 = fbm(normP * vec2(2.8, 2.1) - vec2(t * 0.27, t * 0.19) + vec2(5.4, 2.1));

  // Crisp inner border glow + soft inward bleed (in logical CSS-proportional px)
  float edgeBand = radius * 0.42;
  float sharpRim = exp(-insetPx / max(1.6, radius * 0.14));
  float softBleed = exp(-insetPx / max(4.5, edgeBand * (0.75 + 0.55 * n1)));

  // Drifting asymmetric lobes so only SOME sides of the pill glow at any moment
  float aWarm = t * 0.44 + sin(t * 0.29) * 0.65;
  vec2 warmDir = vec2(cos(aWarm), sin(aWarm));
  float warmArc = pow(max(0.0, dot(dir, warmDir)), 2.2);
  float warmMask = warmArc * smoothstep(0.24, 0.78, n1) * (0.74 + 0.26 * sin(t * 0.8));

  float aCool = -t * 0.36 + 2.45 + cos(t * 0.25) * 0.75;
  vec2 coolDir = vec2(cos(aCool), sin(aCool));
  float coolArc = pow(max(0.0, dot(dir, coolDir)), 2.6);
  float coolMask = coolArc * smoothstep(0.28, 0.80, n2) * (0.70 + 0.30 * cos(t * 0.68 + 0.9));

  // Secondary smaller warm wisp on an opposite/unrelated edge
  float aWisp = t * 0.26 - 1.85;
  vec2 wispDir = vec2(cos(aWisp), sin(aWisp));
  float wispMask = pow(max(0.0, dot(dir, wispDir)), 4.0) * smoothstep(0.38, 0.82, n2) * 0.52;

  // Base obsidian black pill surface
  vec3 col = vec3(0.078, 0.078, 0.086);

  vec3 warmCol = vec3(1.0, 0.45, 0.07);
  vec3 coolCol = vec3(0.40, 0.86, 1.0);

  float warmEnergy = (warmMask + wispMask) * (sharpRim * 0.95 + softBleed * 0.48);
  float coolEnergy = coolMask * (sharpRim * 0.90 + softBleed * 0.44);

  col += warmCol * warmEnergy;
  col += coolCol * coolEnergy;

  // Subtle pearlescent blend where warm and cool arcs cross
  float overlap = min(warmEnergy, coolEnergy);
  col += vec3(1.0, 0.96, 0.92) * overlap * 0.7;

  // Faint neutral glass highlight along the very edge so dark arcs still read cleanly
  col += vec3(0.08) * exp(-insetPx / max(1.1, radius * 0.07));

  float alpha = 1.0 - smoothstep(-0.75, 0.5, d);
  gl_FragColor = vec4(col, alpha);
}
`;

function compileShader(gl: WebGLRenderingContext, type: number, src: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

export function TaskPillShader() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const seedRef = useRef<number>(Math.random() * 40);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const gl = canvas.getContext('webgl', {
      alpha: true,
      antialias: true,
      premultipliedAlpha: false,
      powerPreference: 'low-power',
    });
    if (!gl || gl.isContextLost()) return;

    const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    if (!vs || !fs) return;

    const program = gl.createProgram();
    if (!program) return;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return;
    }

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW,
    );

    const posLoc = gl.getAttribLocation(program, 'a_pos');
    const timeLoc = gl.getUniformLocation(program, 'u_time');
    const seedLoc = gl.getUniformLocation(program, 'u_seed');
    const resLoc = gl.getUniformLocation(program, 'u_res');

    gl.useProgram(program);
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform1f(seedLoc, seedRef.current);

    let cssW = 0;
    let cssH = 0;

    const syncSize = () => {
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const nextW = Math.round(rect.width * dpr);
      const nextH = Math.round(rect.height * dpr);
      if (canvas.width !== nextW || canvas.height !== nextH) {
        canvas.width = nextW;
        canvas.height = nextH;
      }
      cssW = nextW;
      cssH = nextH;
      gl.viewport(0, 0, nextW, nextH);
      gl.uniform2f(resLoc, nextW, nextH);
    };

    syncSize();
    const ro = new ResizeObserver(syncSize);
    ro.observe(canvas);

    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    let rafId = 0;
    let disposed = false;
    const start = performance.now();

    const draw = (now: number) => {
      if (disposed || gl.isContextLost()) return;
      if (!document.hidden && cssW > 0 && cssH > 0) {
        const elapsed = (now - start) / 1000;
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.uniform1f(timeLoc, elapsed);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
      }
      if (!reducedMotion) {
        rafId = window.requestAnimationFrame(draw);
      }
    };

    draw(start);

    return () => {
      disposed = true;
      ro.disconnect();
      if (rafId) window.cancelAnimationFrame(rafId);
      gl.deleteBuffer(buf);
      gl.deleteProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 h-full w-full"
    />
  );
}
