import { useEffect, useRef } from 'react';

const VERT_SRC = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

/**
 * Obsidian black sphere with organic, inconsistent internal rim glow:
 * warm Eevee amber and cool cyan light pools unevenly along shifting sides
 * inside the ball while leaving other arcs dark.
 */
const FRAG_SRC = `
precision mediump float;
varying vec2 v_uv;
uniform float u_time;
uniform float u_seed;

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
    p = p * 2.03 + vec2(13.7, 7.3);
    a *= 0.5;
  }
  return v;
}

void main() {
  vec2 p = v_uv;
  float r = length(p);
  if (r > 1.0) discard;

  float t = u_time + u_seed;
  float edgeAA = 1.0 - smoothstep(0.90, 1.0, r);
  float z = sqrt(max(0.0, 1.0 - r * r));
  vec2 dir = r > 0.001 ? p / r : vec2(0.0, 1.0);

  // Subtle organic warp so the internal glow never reads as a geometric circle
  float n1 = fbm(dir * 1.65 + vec2(t * 0.24, -t * 0.19));
  float n2 = fbm(dir * 2.4 - vec2(t * 0.31, t * 0.22) + vec2(4.2, 1.9));
  float warp = (n1 - 0.5) * 0.24;

  // Rim envelope: stays strictly inside the black sphere, peaking near the inner wall
  float rim = smoothstep(0.30 + warp, 0.92, r) * (1.0 - smoothstep(0.90, 1.0, r));
  float deepRim = pow(clamp(r + warp * 0.4, 0.0, 1.0), 3.4) * smoothstep(0.45, 0.94, r);

  // Two asymmetric, drifting directional lobes so only some sides glow at a time
  float aWarm = t * 0.52 + sin(t * 0.31) * 0.7;
  vec2 warmDir = vec2(cos(aWarm), sin(aWarm));
  float warmArc = pow(max(0.0, dot(dir, warmDir)), 2.4);
  // Organic inconsistency: break up the lobe with fbm + breathing intensity
  float warmMask = warmArc * smoothstep(0.28, 0.78, n1) * (0.72 + 0.28 * sin(t * 0.85));

  float aCool = -t * 0.41 + 2.35 + cos(t * 0.27) * 0.85;
  vec2 coolDir = vec2(cos(aCool), sin(aCool));
  float coolArc = pow(max(0.0, dot(dir, coolDir)), 2.8);
  float coolMask = coolArc * smoothstep(0.32, 0.80, n2) * (0.68 + 0.32 * cos(t * 0.73 + 1.1));

  // Secondary smaller warm wisp on an unrelated arc for irregular organic feel
  float aWisp = t * 0.29 - 1.9;
  vec2 wispDir = vec2(cos(aWisp), sin(aWisp));
  float wispMask = pow(max(0.0, dot(dir, wispDir)), 4.5) * smoothstep(0.42, 0.82, n2) * 0.55;

  // Deep obsidian black sphere base
  vec3 col = vec3(0.032, 0.032, 0.038);

  // Eevee signature warm amber & cool cyan internal caustics
  vec3 warmCol = vec3(1.0, 0.45, 0.07);
  vec3 coolCol = vec3(0.38, 0.86, 1.0);

  float warmEnergy = (warmMask + wispMask) * (rim * 1.15 + deepRim * 0.95);
  float coolEnergy = coolMask * (rim * 1.10 + deepRim * 0.90);

  col += warmCol * warmEnergy * 1.15;
  col += coolCol * coolEnergy * 1.05;

  // Soft pearlescent hotspot where warm & cool internal glows intersect
  float overlap = min(warmEnergy, coolEnergy);
  col += vec3(1.0, 0.96, 0.92) * overlap * 0.85;

  // Subtle dark-glass specular on the upper-left so it reads as a tactile black ball
  float spec = pow(max(0.0, dot(normalize(vec3(p, z)), normalize(vec3(-0.45, 0.55, 0.72)))), 14.0);
  col += vec3(0.14, 0.15, 0.18) * spec * (1.0 - r * 0.4);

  // Faint dark-glass edge definition
  float subtleEdge = smoothstep(0.76, 0.94, r) * 0.06;
  col += vec3(subtleEdge);

  gl_FragColor = vec4(col, edgeAA);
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

export function TaskOrbShader({ size = 16 }: { size?: number }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const seedRef = useRef<number>(Math.random() * 40);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const px = Math.max(16, Math.round(size * dpr));
    canvas.width = px;
    canvas.height = px;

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

    gl.viewport(0, 0, px, px);
    gl.useProgram(program);
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform1f(seedLoc, seedRef.current);

    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    let rafId = 0;
    let disposed = false;
    const start = performance.now();

    const draw = (now: number) => {
      if (disposed || gl.isContextLost()) return;
      if (!document.hidden) {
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
      if (rafId) window.cancelAnimationFrame(rafId);
      gl.deleteBuffer(buf);
      gl.deleteProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
    };
  }, [size]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="block shrink-0 rounded-full"
      style={{ width: size, height: size }}
    />
  );
}
