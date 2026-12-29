// Flames around the glass pentagon, drawn by the graphics chip. The unit is half the width of the icon's drawing.
const VERTEX = "attribute vec2 at; void main() { gl_Position = vec4(at, 0.0, 1.0); }";
const FRAGMENT = `
precision highp float;
uniform vec2 size;
uniform float reach; // half the width of the canvas, in units
uniform float time;
uniform float heat;  // height of the flames, 1 at rest
uniform float swirl; // how far the flames have run around the edge

float hash(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}
float fbm(vec2 p) {
  float sum = 0.0, part = 0.5;
  for (int i = 0; i < 4; i++) {
    sum += part * noise(p);
    p = mat2(1.6, 1.2, -1.2, 1.6) * p + 7.3;
    part *= 0.5;
  }
  return sum / 0.94;
}
// Distance to the glass, negative inside. The same rounded shape as the drawing.
float glass(vec2 p) {
  const vec2 a = vec2(-0.809017, 0.587785), b = vec2(0.809017, 0.587785);
  const float round = 0.42, side = 0.8246 - round;
  p = vec2(abs(p.x), -p.y);
  p -= 2.0 * min(dot(a, p), 0.0) * a;
  p -= 2.0 * min(dot(b, p), 0.0) * b;
  p -= vec2(clamp(p.x, -side * 0.726543, side * 0.726543), side);
  return length(p) * sign(p.y) - round;
}
void main() {
  vec2 p = (2.0 * gl_FragCoord.xy - size) / size.x * reach;
  float turn = swirl;
  vec2 q = mat2(cos(turn), sin(turn), -sin(turn), cos(turn)) * p;
  // Hot air rises: the noise moves up, and more so far from the edge.
  float bend = fbm(q * 2.6 - vec2(0.0, time * 0.9)) - 0.5;
  float fine = fbm(q * 5.5 + bend * 1.6 - vec2(0.0, time * 2.1));
  float d = glass(p);
  float out_ = max(d, 0.0);
  float licks = glass(p - vec2(bend * 0.55, 0.42 + 0.3 * fine) * out_);
  float top = 0.5 + 0.5 * smoothstep(-0.9, 0.9, p.y);
  float height = heat * (0.09 + 0.62 * fine * fine) * top;
  float flame = 1.0 - smoothstep(0.0, height + 0.02, licks);
  flame *= 0.55 + 0.75 * fine;
  // Inside, only a thin burning rim and a warm shine on the glass.
  flame *= smoothstep(-0.11, -0.005, d);
  float rim = exp(-abs(d + 0.012) * 42.0) * (0.7 + 0.6 * fine);
  float shine = exp(-abs(d) * 7.0) * 0.2 * heat;
  float glow = clamp(flame, 0.0, 1.0);

  vec3 color = mix(vec3(0.75, 0.05, 0.0), vec3(1.0, 0.33, 0.02), smoothstep(0.05, 0.45, glow));
  color = mix(color, vec3(1.0, 0.72, 0.16), smoothstep(0.4, 0.8, glow));
  color = mix(color, vec3(1.0, 0.97, 0.8), smoothstep(0.85, 1.1, glow + rim * 0.5));
  float alpha = clamp(smoothstep(0.02, 0.5, glow) + rim + shine, 0.0, 1.0);
  alpha *= 1.0 - smoothstep(reach * 0.86, reach, max(abs(p.x), abs(p.y))); // never a cut edge
  gl_FragColor = vec4(color * alpha, alpha);
}`;

const FRAME_MS = 1000 / 30;
const CALM_FRAME_MS = 1000 / 20;

export interface Fire {
  /** `heat` 1 is a small calm flame. `spin` is how fast the flames run around the edge. */
  set(heat: number, spin: number): void;
  /** A window that Electron hides still gets frames, so the shell has to say when it is on the screen. */
  show(on: boolean): void;
}

/** Draws one picture. Without WebGL it returns null, and the glass stays without fire. */
export function painter(canvas: HTMLCanvasElement, reach: number, keep = false) {
  const gl = canvas.getContext("webgl", { alpha: true, premultipliedAlpha: true, antialias: false, powerPreference: "low-power", preserveDrawingBuffer: keep });
  if (!gl) return null;
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    console.warn("The fire could not be drawn.", gl.getProgramInfoLog(program));
    return null;
  }
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const at = gl.getAttribLocation(program, "at");
  gl.enableVertexAttribArray(at);
  gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
  const uniform = (name: string) => gl.getUniformLocation(program, name);
  const [size, far, time, hot, swirl] = ["size", "reach", "time", "heat", "swirl"].map(uniform);
  return (px: number, seconds: number, heat: number, turned: number) => {
    if (canvas.width !== px) canvas.width = canvas.height = px;
    gl.viewport(0, 0, px, px);
    gl.uniform2f(size, px, px);
    gl.uniform1f(far, reach);
    gl.uniform1f(time, seconds);
    gl.uniform1f(hot, heat);
    gl.uniform1f(swirl, turned);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
}

/** Burns while it is shown. */
export function burn(canvas: HTMLCanvasElement, reach: number): Fire | null {
  const paint = painter(canvas, reach);
  if (!paint) return null;
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  let [heat, spin, wantHeat, wantSpin, turned, seconds, last, frame] = [1, 0, 1, 0, 0, 5, 0, 0];
  const tick = (now: number) => {
    frame = requestAnimationFrame(tick);
    const passed = now - last;
    if (last && passed < (wantHeat > 1 ? FRAME_MS : CALM_FRAME_MS) - 4) return;
    // After a pause the flames go on, they do not jump.
    const step = Math.min(passed, 100) / 1000;
    last = now;
    if (still.matches) [heat, spin] = [1, 0];
    else {
      const ease = 1 - Math.exp(-step * 7);
      heat += (wantHeat - heat) * ease;
      spin += (wantSpin - spin) * ease;
      turned += spin * step;
      seconds += step;
    }
    paint(Math.round(canvas.clientWidth * devicePixelRatio), seconds, heat, turned);
  };
  return {
    set: (h, s) => ([wantHeat, wantSpin] = [h, s]),
    show(on) {
      cancelAnimationFrame(frame);
      if (on) frame = requestAnimationFrame(tick);
    },
  };
}
