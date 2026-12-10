// Minimal WebGL2 renderer. All geometry arrives in CSS pixels; the shaders only map to clip space.

const RECT_VS = `#version 300 es
in vec2 a_corner;
in vec4 a_rect;   // x0, y0, x1, y1
in vec4 a_color;
uniform vec2 u_size;
out vec4 v_color;
void main() {
  vec2 p = mix(a_rect.xy, a_rect.zw, a_corner);
  v_color = a_color;
  gl_Position = vec4(p.x / u_size.x * 2.0 - 1.0, 1.0 - p.y / u_size.y * 2.0, 0.0, 1.0);
}`;

const LINE_VS = `#version 300 es
in vec2 a_corner; // x: 0..1 along the segment, y: -1..1 across
in vec2 a_p0;
in vec2 a_p1;
uniform vec2 u_size;
uniform float u_width;
void main() {
  if (a_p0.y > 1e8 || a_p1.y > 1e8) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  vec2 d = a_p1 - a_p0;
  float len = length(d);
  vec2 dir = len > 0.0 ? d / len : vec2(1.0, 0.0);
  vec2 n = vec2(-dir.y, dir.x);
  float hw = u_width * 0.5;
  vec2 p = mix(a_p0, a_p1, a_corner.x) + n * a_corner.y * hw + dir * (a_corner.x * 2.0 - 1.0) * hw * 0.5;
  gl_Position = vec4(p.x / u_size.x * 2.0 - 1.0, 1.0 - p.y / u_size.y * 2.0, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision mediump float;
in vec4 v_color;
out vec4 o;
void main() { o = v_color; }`;

const LINE_FS = `#version 300 es
precision mediump float;
uniform vec4 u_color;
out vec4 o;
void main() { o = u_color; }`;

/** Value for "no point" in line data (NaN does not survive the GPU reliably). */
export const GAP = 1e9;

export type RGBA = [number, number, number, number];

export function parseColor(c: string, alpha = 1): RGBA {
  const m = c.match(/^#([0-9a-f]{6})$/i);
  if (!m) return [0.5, 0.5, 0.5, alpha];
  const n = parseInt(m[1], 16);
  return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, alpha];
}

/** Growable instance buffer of rects: x0, y0, x1, y1 (f32) + RGBA (u8). 20 bytes each. */
export class RectBatch {
  buf = new ArrayBuffer(20 * 1024);
  f = new Float32Array(this.buf);
  u = new Uint8Array(this.buf);
  n = 0;
  clear() { this.n = 0; }
  push(x0: number, y0: number, x1: number, y1: number, c: RGBA) {
    if ((this.n + 1) * 20 > this.buf.byteLength) {
      const nb = new ArrayBuffer(this.buf.byteLength * 2);
      new Uint8Array(nb).set(this.u);
      this.buf = nb;
      this.f = new Float32Array(nb);
      this.u = new Uint8Array(nb);
    }
    const i = this.n * 5;
    this.f[i] = x0; this.f[i + 1] = y0; this.f[i + 2] = x1; this.f[i + 3] = y1;
    const b = this.n * 20 + 16;
    this.u[b] = c[0] * 255; this.u[b + 1] = c[1] * 255; this.u[b + 2] = c[2] * 255; this.u[b + 3] = c[3] * 255;
    this.n++;
  }
}

function compile(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const p = gl.createProgram()!;
  for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? "shader error");
    gl.attachShader(p, s);
  }
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? "link error");
  return p;
}

export class Renderer {
  gl: WebGL2RenderingContext;
  private rect: WebGLProgram;
  private line: WebGLProgram;
  private rectVao: WebGLVertexArrayObject;
  private lineVao: WebGLVertexArrayObject;
  private rectBuf: WebGLBuffer;
  private lineBuf: WebGLBuffer;
  private w = 1;
  private h = 1;
  private dpr = 1;

  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext("webgl2", { antialias: true, premultipliedAlpha: false, alpha: true });
    if (!gl) throw new Error("WebGL2 not available");
    this.gl = gl;
    this.rect = compile(gl, RECT_VS, FS);
    this.line = compile(gl, LINE_VS, LINE_FS);

    const corners = (data: number[]) => {
      const b = gl.createBuffer()!;
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW);
      return b;
    };

    // Rect VAO
    this.rectVao = gl.createVertexArray()!;
    gl.bindVertexArray(this.rectVao);
    corners([0, 0, 1, 0, 0, 1, 1, 1]);
    let loc = gl.getAttribLocation(this.rect, "a_corner");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.rectBuf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.rectBuf);
    loc = gl.getAttribLocation(this.rect, "a_rect");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, 20, 0);
    gl.vertexAttribDivisor(loc, 1);
    loc = gl.getAttribLocation(this.rect, "a_color");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 4, gl.UNSIGNED_BYTE, true, 20, 16);
    gl.vertexAttribDivisor(loc, 1);

    // Line VAO: instance i reads point i (a_p0) and point i+1 (a_p1) from one buffer.
    this.lineVao = gl.createVertexArray()!;
    gl.bindVertexArray(this.lineVao);
    corners([0, -1, 1, -1, 0, 1, 1, 1]);
    loc = gl.getAttribLocation(this.line, "a_corner");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.lineBuf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.lineBuf);
    for (const [name, off] of [["a_p0", 0], ["a_p1", 8]] as const) {
      loc = gl.getAttribLocation(this.line, name);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 8, off);
      gl.vertexAttribDivisor(loc, 1);
    }
    gl.bindVertexArray(null);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  }

  begin(w: number, h: number, dpr: number) {
    const gl = this.gl;
    this.w = w; this.h = h; this.dpr = dpr;
    gl.viewport(0, 0, Math.round(w * dpr), Math.round(h * dpr));
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  /** Restrict drawing to a CSS-pixel rect (top-left origin). */
  clip(x: number, y: number, w: number, h: number) {
    const gl = this.gl, d = this.dpr;
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(Math.round(x * d), Math.round((this.h - y - h) * d), Math.round(w * d), Math.round(h * d));
  }

  rects(b: RectBatch) {
    if (!b.n) return;
    const gl = this.gl;
    gl.useProgram(this.rect);
    gl.uniform2f(gl.getUniformLocation(this.rect, "u_size"), this.w, this.h);
    gl.bindVertexArray(this.rectVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.rectBuf);
    gl.bufferData(gl.ARRAY_BUFFER, b.f.subarray(0, b.n * 5), gl.DYNAMIC_DRAW);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, b.n);
  }

  /** Polyline through pts (x, y pairs). y >= GAP breaks the line. */
  polyline(pts: Float32Array, color: RGBA, width: number) {
    const n = pts.length / 2;
    if (n < 2) return;
    const gl = this.gl;
    gl.useProgram(this.line);
    gl.uniform2f(gl.getUniformLocation(this.line, "u_size"), this.w, this.h);
    gl.uniform1f(gl.getUniformLocation(this.line, "u_width"), width);
    gl.uniform4fv(gl.getUniformLocation(this.line, "u_color"), color);
    gl.bindVertexArray(this.lineVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.lineBuf);
    gl.bufferData(gl.ARRAY_BUFFER, pts, gl.DYNAMIC_DRAW);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n - 1);
  }
}
