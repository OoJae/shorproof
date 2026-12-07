"use client";

import { useEffect, useRef, useState } from "react";
import { brokenCurves, latticeRing, rosette } from "@/lib/guilloche";
import { getLenis, prefersReducedMotion } from "@/lib/lenis";
import { Art } from "@/components/brand/Art";

/*
 * The signature element: one set of hairline strands that the vertex shader morphs between
 *   0 lattice ring (sealed) → 1 rosette (today's seal) → 2 broken elliptic curves (Q-Day) → 3 lattice ring.
 * Scroll sets a single `phase` uniform from [data-seal-step] anchors. Nothing else on the page moves the GPU.
 */

const VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 a_p0;
layout(location=1) in vec3 a_p1;
layout(location=2) in vec3 a_p2;
layout(location=3) in vec2 a_meta; // x: strand index in [0,1], y: position along strand
uniform float u_phase, u_spin0, u_spin1, u_time, u_aspect, u_scale, u_alpha, u_intro;
uniform vec2 u_offset, u_look;
out vec4 v_color;

const vec3 COPPER = vec3(0.851, 0.467, 0.247);
const vec3 BONE = vec3(0.929, 0.910, 0.875);

float easeInOut(float x) { return x < 0.5 ? 4.0 * x * x * x : 1.0 - pow(-2.0 * x + 2.0, 3.0) * 0.5; }
vec3 rotZ(vec3 p, float a) { float c = cos(a), s = sin(a); return vec3(c * p.x - s * p.y, s * p.x + c * p.y, p.z); }
vec3 rotX(vec3 p, float a) { float c = cos(a), s = sin(a); return vec3(p.x, c * p.y - s * p.z, s * p.y + c * p.z); }
vec3 rotY(vec3 p, float a) { float c = cos(a), s = sin(a); return vec3(c * p.x + s * p.z, p.y, -s * p.x + c * p.z); }

void main() {
  float k = a_meta.x;
  // Staggered transition: later strands follow earlier ones, so shapes unravel rather than cross-fade.
  const float S = 0.45;
  float seg = min(floor(u_phase), 2.0);
  float f = easeInOut(clamp((u_phase - seg - k * S) / (1.0 - S), 0.0, 1.0));
  vec3 w = seg < 0.5 ? vec3(1.0 - f, f, 0.0) : seg < 1.5 ? vec3(0.0, 1.0 - f, f) : vec3(f, 0.0, 1.0 - f);

  vec3 p0 = rotZ(a_p0, u_spin0);
  vec3 p1 = rotZ(a_p1, u_spin1);
  vec3 p2 = a_p2;
  p2.xy += 0.012 * vec2(sin(u_time * 0.5 + k * 17.0), cos(u_time * 0.4 + k * 11.0));

  vec3 p = w.x * p0 + w.y * p1 + w.z * p2;
  p *= (w.x * 1.0 + w.y * 1.08 + w.z * 1.0) * mix(0.82, 1.0, u_intro);
  p = rotX(p, -(w.x * 1.12 + w.y * 0.38 + w.z * 0.1));
  p = rotY(p, u_look.x + w.z * 0.35);
  p = rotX(p, u_look.y);

  const float D = 3.4;
  float zc = D - p.z;
  float F = 2.6 * u_scale;
  gl_Position = vec4(p.x * F / zc / u_aspect + u_offset.x, p.y * F / zc + u_offset.y, 0.0, 1.0);

  float depth = smoothstep(D + 1.4, D - 1.2, zc);
  vec3 shard = mix(BONE * 0.9, COPPER, step(0.84, fract(k * 7.31 + 0.13)));
  vec3 col = w.x * COPPER + w.y * BONE + w.z * shard;
  float a = (0.2 + 0.8 * depth) * (w.x * 0.55 + w.y * 0.34 + w.z * 0.72) * u_alpha * u_intro;
  v_color = vec4(col * a, a);
}`;

const FS = `#version 300 es
precision mediump float;
in vec4 v_color;
out vec4 o;
void main() { o = v_color; }`;

function compile(gl: WebGL2RenderingContext, type: number, src: string) {
  const s = gl.createShader(type)!;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? "shader");
  return s;
}

/** Interleaved geometry: [p0.xyz, p1.xyz, p2.xyz, k, t] per vertex; LINES index pairs per strand. */
function buildGeometry(n: number, m: number) {
  const stride = 11;
  const data = new Float32Array(n * (m + 1) * stride);
  const idx = new Uint32Array(n * m * 2);
  let v = 0;
  let e = 0;
  for (let k = 0; k < n; k++) {
    const base = k * (m + 1);
    for (let i = 0; i <= m; i++) {
      const t = i / m;
      const a = latticeRing(k, n, t);
      const b = rosette(k, n, t);
      const c = brokenCurves(k, n, t);
      data.set([a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], k / (n - 1), t], v);
      v += stride;
      if (i < m) {
        idx[e++] = base + i;
        idx[e++] = base + i + 1;
      }
    }
  }
  return { data, idx, stride };
}

const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export function SealStage() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const fallbackRef = useRef<HTMLDivElement>(null);
  const [fallback, setFallback] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const gl = canvas.getContext("webgl2", { antialias: true, alpha: true, premultipliedAlpha: true, powerPreference: "high-performance" });
    if (!gl) {
      setFallback(true);
      return;
    }

    const reduce = prefersReducedMotion();
    const mobile = window.matchMedia("(max-width: 767px)").matches;
    const coarse = window.matchMedia("(pointer: coarse)").matches;

    let prog: WebGLProgram;
    try {
      prog = gl.createProgram()!;
      gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VS));
      gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FS));
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? "link");
    } catch {
      setFallback(true);
      return;
    }

    const { data, idx, stride } = buildGeometry(mobile ? 52 : 72, mobile ? 360 : 520);
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    const F = 4;
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride * F, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, stride * F, 3 * F);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 3, gl.FLOAT, false, stride * F, 6 * F);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 2, gl.FLOAT, false, stride * F, 9 * F);
    const ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);

    gl.useProgram(prog);
    const U = (name: string) => gl.getUniformLocation(prog, name);
    const u = {
      phase: U("u_phase"),
      spin0: U("u_spin0"),
      spin1: U("u_spin1"),
      time: U("u_time"),
      aspect: U("u_aspect"),
      scale: U("u_scale"),
      alpha: U("u_alpha"),
      intro: U("u_intro"),
      offset: U("u_offset"),
      look: U("u_look"),
    };
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE); // additive: crossings glow like engraved metal catching light
    gl.clearColor(0, 0, 0, 0);

    // Size: cap DPR (2 on desktop, 1.5 on phones) so hairlines stay crisp without melting the GPU.
    let W = 0;
    let H = 0;
    const dprCap = coarse ? 1.5 : 2;
    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, dprCap);
      const w = Math.round(canvas.clientWidth * dpr);
      const h = Math.round(canvas.clientHeight * dpr);
      if (w === W && h === H) return;
      W = canvas.width = w;
      H = canvas.height = h;
      gl.viewport(0, 0, W, H);
    };
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);
    resize();

    // Scroll anchors → phase.
    let centers: number[] = [];
    const measure = () => {
      const steps = Array.from(document.querySelectorAll<HTMLElement>("[data-seal-step]")).sort(
        (a, b) => Number(a.dataset.sealStep) - Number(b.dataset.sealStep),
      );
      centers = steps.map((el) => {
        const r = el.getBoundingClientRect();
        return r.top + window.scrollY + r.height / 2;
      });
    };
    measure();
    const mro = new ResizeObserver(measure);
    mro.observe(document.body);

    const target = () => {
      const vc = window.scrollY + window.innerHeight / 2;
      let phase = 0;
      if (centers.length < 2) return { phase, alpha: 1 };
      const last = centers.length - 1;
      if (vc >= centers[last]) phase = last;
      else
        for (let i = 0; i < last; i++) {
          if (vc < centers[i + 1]) {
            phase = vc <= centers[i] ? i : i + smooth(0.18, 0.82, (vc - centers[i]) / (centers[i + 1] - centers[i]));
            break;
          }
        }
      const alpha = 1 - smooth(0, window.innerHeight * 0.85, vc - centers[last]);
      return { phase, alpha };
    };

    // Pointer parallax (desktop only).
    const look = { x: 0, y: 0, tx: 0, ty: 0 };
    const onPointer = (e: PointerEvent) => {
      look.tx = (e.clientX / window.innerWidth - 0.5) * 0.3;
      look.ty = (e.clientY / window.innerHeight - 0.5) * 0.2;
    };
    if (!coarse && !reduce) window.addEventListener("pointermove", onPointer, { passive: true });

    let raf = 0;
    let prev = performance.now();
    const start = prev;
    let phase = target().phase;
    let spin0 = 0.4;
    let spin1 = 0;
    let lastDrawnAlpha = -1;

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      const dt = Math.min(0.05, (now - prev) / 1000);
      prev = now;
      const tgt = target();
      const intro = reduce ? 1 : 1 - Math.pow(1 - Math.min(1, (now - start) / 1600), 4);
      if (reduce) {
        phase = Math.round(tgt.phase);
      } else {
        phase += (tgt.phase - phase) * Math.min(1, dt * 6);
        const vel = Math.abs(getLenis()?.velocity ?? 0);
        spin0 += dt * (0.16 + Math.min(vel, 60) * 0.012);
        spin1 += dt * (0.05 + Math.min(vel, 60) * 0.004);
        look.x += (look.tx - look.x) * Math.min(1, dt * 3);
        look.y += (look.ty - look.y) * Math.min(1, dt * 3);
      }
      const alpha = tgt.alpha;
      if (alpha <= 0.001 && lastDrawnAlpha <= 0.001) return; // story is over: stop drawing
      lastDrawnAlpha = alpha;

      const aspect = W / Math.max(1, H);
      const wide = aspect > 1.05;
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform1f(u.phase, phase);
      gl.uniform1f(u.spin0, spin0);
      gl.uniform1f(u.spin1, spin1);
      gl.uniform1f(u.time, reduce ? 0 : (now - start) / 1000);
      gl.uniform1f(u.aspect, aspect);
      gl.uniform1f(u.scale, wide ? 1 : Math.max(0.42, Math.min(1, aspect * 1.05)));
      gl.uniform1f(u.alpha, alpha);
      gl.uniform1f(u.intro, intro);
      gl.uniform2f(u.offset, wide ? 0.58 : 0, wide ? 0.0 : 0.42);
      gl.uniform2f(u.look, look.x, look.y);
      gl.drawElements(gl.LINES, idx.length, gl.UNSIGNED_INT, 0);
    };
    raf = requestAnimationFrame(frame);

    const onLost = (e: Event) => {
      e.preventDefault();
      cancelAnimationFrame(raf);
      setFallback(true);
    };
    canvas.addEventListener("webglcontextlost", onLost);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      mro.disconnect();
      window.removeEventListener("pointermove", onPointer);
      canvas.removeEventListener("webglcontextlost", onLost);
      gl.deleteBuffer(vbo);
      gl.deleteBuffer(ibo);
      gl.deleteVertexArray(vao);
      gl.deleteProgram(prog);
    };
  }, []);

  // No WebGL2: a static engraved ring in the hero, fading out with the story.
  useEffect(() => {
    if (!fallback) return;
    const el = fallbackRef.current;
    if (!el) return;
    const onScroll = () => {
      el.style.opacity = String(Math.max(0, 1 - window.scrollY / window.innerHeight));
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [fallback]);

  return (
    <div aria-hidden className="pointer-events-none fixed inset-0 z-0 h-[100lvh] w-full">
      {fallback ? (
        <div ref={fallbackRef} className="absolute inset-0 flex items-start justify-center pt-[12vh] md:items-center md:justify-end md:pr-[2vw] md:pt-0">
          <Art name="ring-fallback" eager className="h-[min(90vw,60vh)] w-[min(90vw,60vh)] md:h-[80vh] md:w-[80vh]" />
        </div>
      ) : (
        <canvas ref={canvasRef} className="h-full w-full" />
      )}
    </div>
  );
}
