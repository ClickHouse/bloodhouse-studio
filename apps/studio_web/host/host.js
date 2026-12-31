// Thin WebGPU (with WebGL2 fallback) GPU draw-list host for Bloodhouse Studio WASM.
// Zero UI frameworks; the GPU canvas remains the main Studio surface.
// All layout, hit-testing, SQL syntax highlighting, and state run inside studio.wasm (100% Blood).

import { openResults } from "./results.js";

const EV_TICK = 1;
const EV_RESIZE = 2;
const EV_MOVE = 3;
const EV_DOWN = 4;
const EV_UP = 5;
const EV_SCROLL = 6;

const KEY_ENTER = 3;
const KEY_TAB = 4;
const KEY_UP = 7;
const KEY_DOWN = 8;
const KEY_ESCAPE = 11;
const KEY_RUN_SHORTCUT = 12;
const KEY_SAVE_SHORTCUT = 13;
const KEY_SIDEBAR_SHORTCUT = 15;
const KEY_NEW_QUERY_SHORTCUT = 16;
const KEY_PAGE_UP = 17;
const KEY_PAGE_DOWN = 18;

const MAX_QUADS = 8192;
const MAX_RUNS = 8192;
const MAX_STROKES = 8192;
const MAX_TEXT = 262144;
const ACTION_CAP = 1024 * 1024;
const CONNECTION_TIMEOUT_MS = 10000;
const QUAD_F32_FLOATS = 20;
const MAX_CLIPS = 4096;
const QUAD_CLIP_INDEX = 32;
const RUN_CLIP_INDEX = 64;

const dec = new TextDecoder();
const enc = new TextEncoder();

function f16ToF32(h) {
  const s = (h >> 15) & 1;
  const e = (h >> 10) & 0x1f;
  const f = h & 0x3ff;
  let v;
  if (e === 0) v = (f === 0) ? 0 : Math.pow(2, -14) * (f / 1024);
  else if (e === 31) v = (f === 0) ? Infinity : NaN;
  else v = Math.pow(2, e - 15) * (1 + f / 1024);
  return s ? -v : v;
}

function linToSrgb(c) {
  const x = Math.max(0, Math.min(1, c));
  return x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
}

function unpackBloodQuads(memBuf, ptr, count, stride, clipAt) {
  const dv = new DataView(memBuf, ptr, count * stride);
  let baseCount = 0;
  let overlayCount = 0;
  for (let i = 0; i < count; i++) {
    if ((dv.getUint32(i * stride + 36, true) & 4) !== 0) overlayCount++;
    else baseCount++;
  }
  const base = new Float32Array(baseCount * QUAD_F32_FLOATS);
  const overlay = new Float32Array(overlayCount * QUAD_F32_FLOATS);
  let bi = 0;
  let oi = 0;
  for (let i = 0; i < count; i++) {
    const b = i * stride;
    const isOverlay = (dv.getUint32(b + 36, true) & 4) !== 0;
    const out = isOverlay ? overlay : base;
    const o = (isOverlay ? oi++ : bi++) * QUAD_F32_FLOATS;
    out[o + 0] = dv.getFloat32(b + 0, true);
    out[o + 1] = dv.getFloat32(b + 4, true);
    out[o + 2] = dv.getFloat32(b + 8, true);
    out[o + 3] = dv.getFloat32(b + 12, true);
    out[o + 4] = dv.getFloat32(b + 16, true);
    out[o + 5] = dv.getFloat32(b + 20, true);
    out[o + 6] = dv.getFloat32(b + 24, true);
    out[o + 7] = dv.getFloat32(b + 28, true);
    const flags = dv.getUint32(b + 36, true);
    const shared = (flags & QUAD_CLIP_INDEX) !== 0 && clipAt(flags >>> 16);
    if (shared) out.set(shared, o + 4);
    out[o + 8] = f16ToF32(dv.getUint16(b + 40, true));
    out[o + 9] = f16ToF32(dv.getUint16(b + 42, true));
    out[o + 10] = f16ToF32(dv.getUint16(b + 44, true));
    out[o + 11] = f16ToF32(dv.getUint16(b + 48, true));
    const fa = Math.max(0, Math.min(1, f16ToF32(dv.getUint16(b + 62, true))));
    const invFa = fa > 1e-4 ? 1 / fa : 0;
    out[o + 12] = linToSrgb(f16ToF32(dv.getUint16(b + 56, true)) * invFa);
    out[o + 13] = linToSrgb(f16ToF32(dv.getUint16(b + 58, true)) * invFa);
    out[o + 14] = linToSrgb(f16ToF32(dv.getUint16(b + 60, true)) * invFa);
    out[o + 15] = fa;
    const ba = Math.max(0, Math.min(1, f16ToF32(dv.getUint16(b + 70, true))));
    const invBa = ba > 1e-4 ? 1 / ba : 0;
    out[o + 16] = linToSrgb(f16ToF32(dv.getUint16(b + 64, true)) * invBa);
    out[o + 17] = linToSrgb(f16ToF32(dv.getUint16(b + 66, true)) * invBa);
    out[o + 18] = linToSrgb(f16ToF32(dv.getUint16(b + 68, true)) * invBa);
    out[o + 19] = ba;
  }
  return { base, baseCount, overlay, overlayCount };
}

function rasterizeTextLayer(offscreen, ctx, memBuf, runsPtr, runCount, runStride, textPtr, textBytes, vw, vh, dpr, wantOverlay, clipAt) {
  const pw = Math.max(1, Math.round(vw * dpr));
  const ph = Math.max(1, Math.round(vh * dpr));
  if (offscreen.width !== pw || offscreen.height !== ph) {
    offscreen.width = pw;
    offscreen.height = ph;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, vw, vh);
  if (runCount === 0 || textBytes === 0) return 0;

  const dv = new DataView(memBuf, runsPtr, runCount * runStride);
  const txtSlice = new Uint8Array(memBuf, textPtr, textBytes);
  const snapScale = dpr > 0 ? dpr : 1;
  const capMetricsCache = new Map();
  ctx.textBaseline = "top";
  let drawn = 0;
  for (let i = 0; i < runCount; i++) {
    const b = i * runStride;
    const shiftX = dv.getFloat32(b + 48, true) || 0;
    const shiftY = dv.getFloat32(b + 52, true) || 0;
    const x = dv.getFloat32(b + 0, true) + shiftX;
    const y = dv.getFloat32(b + 4, true) + shiftY;
    const w = dv.getFloat32(b + 8, true);
    const h = dv.getFloat32(b + 12, true);
    // Shared clip areas are sent once in a list, and the run holds a position in it.
    const shared = (dv.getUint8(b + 43) & RUN_CLIP_INDEX) !== 0 && clipAt(dv.getUint32(b + 16, true));
    const [cx, cy, cw, ch] = shared || [16, 20, 24, 28].map((at) => dv.getFloat32(b + at, true));
    const byteOff = dv.getUint32(b + 32, true);
    const byteLen = dv.getUint32(b + 36, true);
    const sizePt = Math.max(9, dv.getUint16(b + 40, true) / 16.0);
    const face = dv.getUint8(b + 42);
    const alignRaw = dv.getUint8(b + 43);
    if (((alignRaw & 0x80) !== 0) !== wantOverlay) continue;
    const align = alignRaw & 3;
    const r = dv.getUint8(b + 44);
    const g = dv.getUint8(b + 45);
    const bl = dv.getUint8(b + 46);
    const a = dv.getUint8(b + 47) / 255.0;
    const text = dec.decode(txtSlice.subarray(byteOff, byteOff + byteLen));

    const isMono = face === 4 || face === 6;
    const family = isMono
      ? "\"JetBrains Mono\", ui-monospace, SFMono-Regular, Menlo, monospace"
      : "\"Inter\", -apple-system, BlinkMacSystemFont, system-ui, sans-serif";
    const weight = face === 3 ? "600" : (face === 2 ? "500" : "400");
    const drawPt = isMono ? (sizePt * 0.89) : (sizePt * 0.96);
    const fontSpec = `${weight} ${drawPt.toFixed(1)}px ${family}`;
    ctx.save();
    if (cw > 0 && ch > 0) {
      ctx.beginPath();
      ctx.rect(cx, cy, cw, ch);
      ctx.clip();
    }
    ctx.font = fontSpec;
    ctx.fillStyle = `rgba(${r},${g},${bl},${a.toFixed(3)})`;
    ctx.textBaseline = "alphabetic";
    const metrics = ctx.measureText(text);
    const measured = metrics.width;
    const constrained = w > 6 && measured > w + 2.0;
    const isMultiline = text.includes("\n") || text.includes("\r") ||
      (align === 0 && h >= sizePt * 2.2 && constrained);

    let drawX = x;
    if (w > 1 && align === 1) {
      ctx.textAlign = "center";
      drawX = x + w * 0.5;
    } else if (w > 1 && align === 2) {
      ctx.textAlign = "right";
      drawX = x + w;
    } else {
      ctx.textAlign = "left";
    }

    let drawY = y;
    if (!isMono && !isMultiline && h > 0) {
      let cap = capMetricsCache.get(fontSpec);
      if (!cap) {
        const cm = ctx.measureText("H");
        if (Number.isFinite(cm.actualBoundingBoxAscent) && cm.actualBoundingBoxAscent > 0) {
          const desc = Number.isFinite(cm.actualBoundingBoxDescent) ? cm.actualBoundingBoxDescent : 0;
          cap = { asc: cm.actualBoundingBoxAscent, desc };
        } else if (Number.isFinite(cm.fontBoundingBoxAscent) && cm.fontBoundingBoxAscent > 0) {
          const desc = Number.isFinite(cm.fontBoundingBoxDescent) ? cm.fontBoundingBoxDescent : 0;
          cap = { asc: cm.fontBoundingBoxAscent, desc };
        } else {
          cap = { asc: drawPt * 0.72, desc: 0 };
        }
        capMetricsCache.set(fontSpec, cap);
      }
      // Icons and mixed labels can extend above or below the font's capitals.
      // Center their visible bounds; keep ordinary text on a common baseline.
      const { actualBoundingBoxAscent: asc, actualBoundingBoxDescent: desc } = metrics;
      const offset = align === 1 && asc + desc > 0 ? asc - desc : cap.asc - cap.desc;
      drawY = Math.round((y + (h + offset) * 0.5) * snapScale) / snapScale;
    } else {
      ctx.textBaseline = "top";
    }

    if (constrained) {
      ctx.fillText(text, drawX, drawY, w);
    } else {
      ctx.fillText(text, drawX, drawY);
    }
    ctx.restore();
    drawn++;
  }
  return drawn;
}

// Draws icon lines and curves onto a text layer that rasterizeTextLayer has just cleared.
function drawStrokes(ctx, memBuf, ptr, count, stride, wantOverlay, clipAt) {
  if (count === 0) return 0;
  const dv = new DataView(memBuf, ptr, count * stride);
  let drawn = 0;
  ctx.lineCap = "round";
  for (let i = 0; i < count; i++) {
    const b = i * stride;
    const f = (at) => dv.getFloat32(b + at, true);
    const half = (at) => f16ToF32(dv.getUint16(b + at, true));
    const overlay = (dv.getUint32(b + 56, true) & 4) !== 0;
    // Only lines (0) and quadratic curves (1) are used; arcs (2) store different values.
    if (overlay !== wantOverlay || dv.getUint32(b + 60, true) > 1) continue;
    const alpha = half(46);
    if (alpha <= 0.001) continue;
    const [r, g, bl] = [40, 42, 44].map((at) => Math.round(linToSrgb(half(at) / alpha) * 255));
    const clipIndex = dv.getUint32(b + 48, true);
    const clip = clipIndex === 0xffffffff ? null : clipAt(clipIndex);
    ctx.save();
    if (clip) {
      ctx.beginPath();
      ctx.rect(clip[0], clip[1], clip[2], clip[3]);
      ctx.clip();
    }
    ctx.strokeStyle = `rgba(${r},${g},${bl},${Math.min(1, alpha).toFixed(3)})`;
    ctx.lineWidth = f(24) * 2;
    ctx.beginPath();
    ctx.moveTo(f(0), f(4));
    ctx.quadraticCurveTo(f(8), f(12), f(16), f(20));
    ctx.stroke();
    ctx.restore();
    drawn++;
  }
  return drawn;
}

async function initWebGPU(canvas) {
  if (!navigator.gpu) return null;
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) return null;
  const device = await adapter.requestDevice();
  const context = canvas.getContext("webgpu");
  if (!context) return null;
  const format = navigator.gpu.getPreferredCanvasFormat();
  context.configure({ device, format, alphaMode: "premultiplied" });

  const quadWgsl = `
    struct Uniforms { viewport: vec2<f32>, _pad: vec2<f32> };
    @group(0) @binding(0) var<uniform> u: Uniforms;
    struct VSOut {
      @builtin(position) pos: vec4<f32>,
      @location(0) local: vec2<f32>,
      @location(1) size: vec2<f32>,
      @location(2) world: vec2<f32>,
      @location(3) clip: vec4<f32>,
      @location(4) radius_bw: vec2<f32>,
      @location(5) fill: vec4<f32>,
      @location(6) border: vec4<f32>,
    };
    @vertex fn vs(
      @builtin(vertex_index) vid: u32,
      @location(0) rect: vec4<f32>,
      @location(1) clip: vec4<f32>,
      @location(2) radii_bw: vec4<f32>,
      @location(3) fill: vec4<f32>,
      @location(4) border: vec4<f32>,
    ) -> VSOut {
      var corners = array<vec2<f32>, 6>(
        vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0),
        vec2<f32>(1.0, 0.0), vec2<f32>(1.0, 1.0), vec2<f32>(0.0, 1.0)
      );
      let c = corners[vid];
      let wp = rect.xy + c * rect.zw;
      let ndc = vec2<f32>((wp.x / u.viewport.x) * 2.0 - 1.0, 1.0 - (wp.y / u.viewport.y) * 2.0);
      var out: VSOut;
      out.pos = vec4<f32>(ndc, 0.0, 1.0);
      out.local = c * rect.zw;
      out.size = rect.zw;
      out.world = wp;
      out.clip = clip;
      out.radius_bw = vec2<f32>(radii_bw.x, radii_bw.w);
      out.fill = fill;
      out.border = border;
      return out;
    }
    @fragment fn fs(in: VSOut) -> @location(0) vec4<f32> {
      // Points covered by one screen pixel. Edges are smoothed over exactly that width.
      let px = fwidth(in.world.x);
      if (in.clip.z > 0.0 && in.clip.w > 0.0) {
        if (in.world.x < in.clip.x || in.world.y < in.clip.y ||
            in.world.x > in.clip.x + in.clip.z || in.world.y > in.clip.y + in.clip.w) {
          discard;
        }
      }
      let half = in.size * 0.5;
      let r = min(in.radius_bw.x, min(half.x, half.y));
      let p = abs(in.local - half) - (half - vec2<f32>(r, r));
      let d = length(max(p, vec2<f32>(0.0, 0.0))) + min(max(p.x, p.y), 0.0) - r;
      let bw = in.radius_bw.y;
      var col = vec4<f32>(in.fill.rgb * in.fill.a, in.fill.a);
      if (bw > 0.0 && in.border.a > 0.0) {
        let edge = clamp(0.5 + (d + bw) / px, 0.0, 1.0);
        col = mix(col, vec4<f32>(in.border.rgb * in.border.a, in.border.a), edge);
      }
      return col * clamp(0.5 - d / px, 0.0, 1.0);
    }
  `;

  const textWgsl = `
    @group(0) @binding(0) var samp: sampler;
    @group(0) @binding(1) var tex: texture_2d<f32>;
    struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32> };
    @vertex fn vs(@builtin(vertex_index) vid: u32) -> VSOut {
      var p = array<vec2<f32>, 6>(
        vec2<f32>(-1.0, 1.0), vec2<f32>(1.0, 1.0), vec2<f32>(-1.0, -1.0),
        vec2<f32>(1.0, 1.0), vec2<f32>(1.0, -1.0), vec2<f32>(-1.0, -1.0)
      );
      var uv = array<vec2<f32>, 6>(
        vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0),
        vec2<f32>(1.0, 0.0), vec2<f32>(1.0, 1.0), vec2<f32>(0.0, 1.0)
      );
      var o: VSOut;
      o.pos = vec4<f32>(p[vid], 0.0, 1.0);
      o.uv = uv[vid];
      return o;
    }
    @fragment fn fs(in: VSOut) -> @location(0) vec4<f32> {
      return textureSample(tex, samp, in.uv);
    }
  `;

  const blend = {
    color: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
    alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
  };
  const quadMod = device.createShaderModule({ code: quadWgsl });
  const quadPipeline = device.createRenderPipeline({
    layout: "auto",
    vertex: {
      module: quadMod,
      entryPoint: "vs",
      buffers: [{
        arrayStride: QUAD_F32_FLOATS * 4,
        stepMode: "instance",
        attributes: [
          { shaderLocation: 0, offset: 0, format: "float32x4" },
          { shaderLocation: 1, offset: 16, format: "float32x4" },
          { shaderLocation: 2, offset: 32, format: "float32x4" },
          { shaderLocation: 3, offset: 48, format: "float32x4" },
          { shaderLocation: 4, offset: 64, format: "float32x4" },
        ],
      }],
    },
    fragment: { module: quadMod, entryPoint: "fs", targets: [{ format, blend }] },
  });

  const textMod = device.createShaderModule({ code: textWgsl });
  const textPipeline = device.createRenderPipeline({
    layout: "auto",
    vertex: { module: textMod, entryPoint: "vs" },
    fragment: { module: textMod, entryPoint: "fs", targets: [{ format, blend }] },
  });

  const uniformBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const quadBufBase = device.createBuffer({ size: MAX_QUADS * QUAD_F32_FLOATS * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
  const quadBufOverlay = device.createBuffer({ size: MAX_QUADS * QUAD_F32_FLOATS * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
  const uniformBG = device.createBindGroup({
    layout: quadPipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer: uniformBuf } }],
  });
  const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
  const textTargets = [null, null];

  function ensureTextTarget(slot, textCanvas) {
    let target = textTargets[slot];
    if (!target || target.tex.width !== textCanvas.width || target.tex.height !== textCanvas.height) {
      if (target) target.tex.destroy();
      const tex = device.createTexture({
        size: [textCanvas.width, textCanvas.height],
        format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      const bg = device.createBindGroup({
        layout: textPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: sampler },
          { binding: 1, resource: tex.createView() },
        ],
      });
      target = { tex, bg };
      textTargets[slot] = target;
    }
    // Match the premultiplied blend factors so antialiased glyph edges stay thin.
    device.queue.copyExternalImageToTexture({ source: textCanvas }, { texture: target.tex, premultipliedAlpha: true }, [textCanvas.width, textCanvas.height]);
    return target;
  }

  return {
    name: "webgpu",
    draw(layers, vw, vh) {
      device.queue.writeBuffer(uniformBuf, 0, new Float32Array([vw, vh, 0, 0]));
      if (layers.baseCount > 0) device.queue.writeBuffer(quadBufBase, 0, layers.baseData);
      if (layers.overlayCount > 0) device.queue.writeBuffer(quadBufOverlay, 0, layers.overlayData);
      const baseText = layers.baseTextCount > 0 ? ensureTextTarget(0, layers.baseText) : null;
      const overlayText = layers.overlayTextCount > 0 ? ensureTextTarget(1, layers.overlayText) : null;
      const encCmd = device.createCommandEncoder();
      const pass = encCmd.beginRenderPass({
        colorAttachments: [{
          view: context.getCurrentTexture().createView(),
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: 0.078, g: 0.078, b: 0.078, a: 1.0 },
        }],
      });
      if (layers.baseCount > 0) {
        pass.setPipeline(quadPipeline);
        pass.setBindGroup(0, uniformBG);
        pass.setVertexBuffer(0, quadBufBase);
        pass.draw(6, layers.baseCount, 0, 0);
      }
      if (baseText) {
        pass.setPipeline(textPipeline);
        pass.setBindGroup(0, baseText.bg);
        pass.draw(6, 1, 0, 0);
      }
      if (layers.overlayCount > 0) {
        pass.setPipeline(quadPipeline);
        pass.setBindGroup(0, uniformBG);
        pass.setVertexBuffer(0, quadBufOverlay);
        pass.draw(6, layers.overlayCount, 0, 0);
      }
      if (overlayText) {
        pass.setPipeline(textPipeline);
        pass.setBindGroup(0, overlayText.bg);
        pass.draw(6, 1, 0, 0);
      }
      pass.end();
      device.queue.submit([encCmd.finish()]);
    },
  };
}

function initWebGL2(canvas) {
  const gl = canvas.getContext("webgl2", { antialias: true, alpha: false, premultipliedAlpha: true });
  if (!gl) return null;

  function compile(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  }
  function link(vs, fs) {
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return p;
  }

  const quadProg = link(`#version 300 es
    uniform vec2 u_viewport;
    layout(location=0) in vec4 a_rect;
    layout(location=1) in vec4 a_clip;
    layout(location=2) in vec4 a_radii_bw;
    layout(location=3) in vec4 a_fill;
    layout(location=4) in vec4 a_border;
    out vec2 v_local, v_size, v_world, v_rbw;
    out vec4 v_clip, v_fill, v_border;
    void main() {
      const vec2 C[6] = vec2[6](vec2(0,0), vec2(1,0), vec2(0,1), vec2(1,0), vec2(1,1), vec2(0,1));
      vec2 c = C[gl_VertexID];
      vec2 wp = a_rect.xy + c * a_rect.zw;
      gl_Position = vec4((wp.x / u_viewport.x) * 2.0 - 1.0, 1.0 - (wp.y / u_viewport.y) * 2.0, 0.0, 1.0);
      v_local = c * a_rect.zw;
      v_size = a_rect.zw;
      v_world = wp;
      v_clip = a_clip;
      v_rbw = vec2(a_radii_bw.x, a_radii_bw.w);
      v_fill = a_fill;
      v_border = a_border;
    }`, `#version 300 es
    precision highp float;
    in vec2 v_local, v_size, v_world, v_rbw;
    in vec4 v_clip, v_fill, v_border;
    out vec4 outColor;
    void main() {
      float px = fwidth(v_world.x);
      if (v_clip.z > 0.0 && v_clip.w > 0.0) {
        if (v_world.x < v_clip.x || v_world.y < v_clip.y ||
            v_world.x > v_clip.x + v_clip.z || v_world.y > v_clip.y + v_clip.w) discard;
      }
      vec2 halfSz = v_size * 0.5;
      float r = min(v_rbw.x, min(halfSz.x, halfSz.y));
      vec2 p = abs(v_local - halfSz) - (halfSz - vec2(r));
      float d = length(max(p, vec2(0.0))) + min(max(p.x, p.y), 0.0) - r;
      vec4 col = vec4(v_fill.rgb * v_fill.a, v_fill.a);
      if (v_rbw.y > 0.0 && v_border.a > 0.0) {
        float edge = clamp(0.5 + (d + v_rbw.y) / px, 0.0, 1.0);
        col = mix(col, vec4(v_border.rgb * v_border.a, v_border.a), edge);
      }
      outColor = col * clamp(0.5 - d / px, 0.0, 1.0);
    }`);

  const textProg = link(`#version 300 es
    out vec2 v_uv;
    void main() {
      const vec2 P[6] = vec2[6](vec2(-1,1), vec2(1,1), vec2(-1,-1), vec2(1,1), vec2(1,-1), vec2(-1,-1));
      const vec2 U[6] = vec2[6](vec2(0,0), vec2(1,0), vec2(0,1), vec2(1,0), vec2(1,1), vec2(0,1));
      gl_Position = vec4(P[gl_VertexID], 0.0, 1.0);
      v_uv = U[gl_VertexID];
    }`, `#version 300 es
    precision highp float;
    uniform sampler2D u_tex;
    in vec2 v_uv;
    out vec4 outColor;
    void main() { outColor = texture(u_tex, v_uv); }`);

  const quadVao = gl.createVertexArray();
  const quadVbo = gl.createBuffer();
  gl.bindVertexArray(quadVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, quadVbo);
  gl.bufferData(gl.ARRAY_BUFFER, MAX_QUADS * QUAD_F32_FLOATS * 4, gl.DYNAMIC_DRAW);
  for (let loc = 0; loc < 5; loc++) {
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, QUAD_F32_FLOATS * 4, loc * 16);
    gl.vertexAttribDivisor(loc, 1);
  }
  gl.bindVertexArray(null);

  const textVao = gl.createVertexArray();
  const textTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, textTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  const uViewport = gl.getUniformLocation(quadProg, "u_viewport");
  function drawQuads(quadData, quadCount, vw, vh) {
    if (quadCount <= 0) return;
    gl.useProgram(quadProg);
    gl.uniform2f(uViewport, vw, vh);
    gl.bindVertexArray(quadVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, quadVbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, quadData);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, quadCount);
  }
  function drawText(textCanvas) {
    gl.useProgram(textProg);
    gl.bindVertexArray(textVao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, textTex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, textCanvas);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }
  return {
    name: "webgl2",
    draw(layers, vw, vh) {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.clearColor(0.078, 0.078, 0.078, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      drawQuads(layers.baseData, layers.baseCount, vw, vh);
      if (layers.baseTextCount > 0) drawText(layers.baseText);
      drawQuads(layers.overlayData, layers.overlayCount, vw, vh);
      if (layers.overlayTextCount > 0) drawText(layers.overlayText);
    },
  };
}

function cleanConnectionStatus(status) {
  return {
    mode: status.mode,
    engine: status.engine,
    epoch: status.epoch,
    connection_id: status.connection_id,
    target_summary: status.target_summary,
    configured_profiles: status.configured_profiles || [],
    runtime_dsn_allowed: Boolean(status.runtime_dsn_allowed),
    active_service_id: status.active_service_id ?? null,
    active_service_name: status.active_service_name ?? "",
  };
}

async function readErrorMessage(response, fallback) {
  try {
    const body = await response.json();
    if (body && typeof body.message === "string" && body.message.trim()) return body.message;
  } catch {}
  return `${fallback} (HTTP ${response.status})`;
}

async function boot() {
  const canvas = document.getElementById("gpu-canvas");
  const resp = await fetch("./studio.wasm");
  const wasmBytes = await resp.arrayBuffer();
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const ex = instance.exports;
  if (typeof ex.__wasm_call_ctors === "function") ex.__wasm_call_ctors();

  const renderer = (await initWebGPU(canvas)) || initWebGL2(canvas);
  if (!renderer) throw new Error("Neither WebGPU nor WebGL2 is available");

  const headerWords = ex.studio_header_words() >>> 0;
  const quadStride = ex.studio_quad_stride() >>> 0;
  const runStride = ex.studio_run_stride() >>> 0;

  const alloc = (bytes) => ex.blood_alloc(bytes, 16) >>> 0;
  const headerPtr = alloc(headerWords * 4);
  const quadsPtr = alloc(MAX_QUADS * quadStride);
  const runsPtr = alloc(MAX_RUNS * runStride);
  const strokeStride = ex.studio_stroke_stride() >>> 0;
  const strokesPtr = alloc(MAX_STROKES * strokeStride);
  const textPtr = alloc(MAX_TEXT);
  const clipStride = ex.studio_clip_stride() >>> 0;
  const clipsPtr = alloc(MAX_CLIPS * clipStride);
  const actionPtr = alloc(ACTION_CAP);
  const dialogPtr = alloc(ACTION_CAP);
  const editCap = 1024 * 1024;
  const editPtr = alloc(editCap);
  const editors = new Map();

  const completionPopup = document.createElement("div");
  completionPopup.id = "completion-popup";
  completionPopup.className = "completion-popup";
  completionPopup.setAttribute("role", "listbox");
  completionPopup.setAttribute("aria-label", "SQL completions");
  completionPopup.hidden = true;
  const completionList = document.createElement("div");
  completionList.className = "completion-list";
  completionPopup.append(completionList);
  completionPopup.addEventListener("mousedown", (e) => {
    const target = e.target;
    if (target instanceof Element && target.closest(".completion-item")) e.preventDefault();
  });
  document.body.append(completionPopup);

  const caretMirror = document.createElement("div");
  Object.assign(caretMirror.style, {
    position: "fixed",
    left: "-10000px",
    top: "0",
    visibility: "hidden",
    pointerEvents: "none",
    zIndex: "-1",
    whiteSpace: "pre",
    overflow: "hidden",
    margin: "0",
  });
  document.body.append(caretMirror);

  let completionOpen = false;
  let completionSignature = "";
  let completionSelected = -1;

  const dpr = () => Math.max(1, window.devicePixelRatio || 1);
  const measureViewport = () => {
    const vv = window.visualViewport;
    const w = Math.max(320, Math.round(vv ? vv.width : window.innerWidth));
    const h = Math.max(320, Math.round(vv ? vv.height : window.innerHeight));
    return [w, h];
  };
  let [vw, vh] = measureViewport();
  canvas.width = Math.round(vw * dpr());
  canvas.height = Math.round(vh * dpr());

  const handle = ex.studio_init(vw, vh);
  const macShortcuts = /Mac|iPad|iPhone/.test(navigator.platform);
  ex.studio_set_mac_shortcuts?.(handle, macShortcuts ? 1 : 0);
  const textCanvas = document.createElement("canvas");
  const textCtx = textCanvas.getContext("2d");
  const overlayTextCanvas = document.createElement("canvas");
  const overlayTextCtx = overlayTextCanvas.getContext("2d");

  const dialog = document.getElementById("connection-dialog");
  const form = document.getElementById("connection-form");
  const opener = document.getElementById("connection-opener");
  const closeX = document.getElementById("connection-close-x");
  const engPgBtn = document.getElementById("eng-postgres");
  const engChBtn = document.getElementById("eng-clickhouse");
  const fields = [
    document.getElementById("connection-host"),
    document.getElementById("connection-port"),
    document.getElementById("connection-user"),
    document.getElementById("connection-password"),
    document.getElementById("connection-database"),
    document.getElementById("connection-service-name"),
  ];
  const saveServiceCheck = document.getElementById("connection-save-service");
  const tokenInput = document.getElementById("connection-token");
  const testStatusEl = document.getElementById("connection-test-status");
  const messageEl = document.getElementById("connection-message");
  const testBtn = document.getElementById("connection-test");
  const cancelBtn = document.getElementById("connection-cancel");
  const submitBtn = document.getElementById("connection-submit");
  const servicesListEl = document.getElementById("services-list");
  const servicesCountEl = document.getElementById("services-count");

  let returnFocus = opener;
  let accessToken = "";
  let lastServicesRenderKey = "";
  // The router is shared. A tab may suggest its last service, never switch
  // the server on reload. Store only an opaque service ID, not a DSN or token.
  const recentKey = "bloodhouse-studio.studio.lastService.v1";
  let recentService = null;
  try { recentService = sessionStorage.getItem(recentKey); } catch {}

  function rememberService(id) {
    recentService = id || null;
    try {
      if (recentService) sessionStorage.setItem(recentKey, recentService);
      else sessionStorage.removeItem(recentKey);
    } catch { /* Storage may be disabled; keep the in-memory preference. */ }
  }

  function authHeaders(headers = {}) {
    return accessToken ? { ...headers, Authorization: `Bearer ${accessToken}` } : headers;
  }

  function writeBytes(fn, str) {
    const raw = enc.encode(str);
    const p = alloc(Math.max(1, raw.length));
    new Uint8Array(ex.memory.buffer, p, raw.length).set(raw);
    try { return fn(handle, p, raw.length); }
    finally {
      new Uint8Array(ex.memory.buffer, p, raw.length).fill(0);
      raw.fill(0);
      ex.blood_free(p, Math.max(1, raw.length));
    }
  }

  function dialogCommand(command, arg = 0, text = "") {
    const raw = enc.encode(text);
    const p = alloc(Math.max(1, raw.length));
    try {
      new Uint8Array(ex.memory.buffer, p, raw.length).set(raw);
      ex.studio_dialog_command(handle, command, arg, p, raw.length);
    } finally {
      new Uint8Array(ex.memory.buffer, p, raw.length).fill(0);
      raw.fill(0);
      ex.blood_free(p, Math.max(1, raw.length));
    }
  }

  function renderServicesList(services, activeId, busy) {
    const key = JSON.stringify([services, activeId, recentService, busy]);
    if (key === lastServicesRenderKey) return;
    lastServicesRenderKey = key;
    servicesCountEl.textContent = String(services.length);
    servicesListEl.replaceChildren();
    if (!services.length) {
      const empty = document.createElement("div");
      empty.className = "svc-empty";
      empty.textContent = "No saved services yet. Add a PostgreSQL or ClickHouse connection on the right.";
      servicesListEl.appendChild(empty);
      return;
    }
    const ordered = [...services].sort((a, b) =>
      Number(b.id === recentService) - Number(a.id === recentService));
    for (const svc of ordered) {
      const card = document.createElement("div");
      const isActive = activeId && svc.id === activeId;
      card.className = isActive ? "svc-card is-active" : "svc-card";

      const top = document.createElement("div");
      top.className = "svc-card-top";
      const name = document.createElement("span");
      name.className = "svc-name";
      name.textContent = !isActive && svc.id === recentService
        ? `${svc.name} · Last used in this tab` : svc.name;
      const pill = document.createElement("span");
      const isPg = svc.engine === "Postgres";
      pill.className = `svc-pill ${isPg ? "pg" : "ch"}`;
      pill.textContent = isPg ? "PG" : "CH";
      top.append(name, pill);

      const target = document.createElement("div");
      target.className = "svc-target";
      target.textContent = svc.target_summary || `${svc.host}:${svc.port}/${svc.database}`;

      const actions = document.createElement("div");
      actions.className = "svc-actions";
      const connBtn = document.createElement("button");
      connBtn.type = "button";
      connBtn.className = isActive ? "btn btn-sm" : "btn btn-sm btn-primary";
      connBtn.textContent = isActive ? "Connected" : "Connect";
      connBtn.disabled = busy;
      connBtn.dataset.connectService = svc.id;
      actions.appendChild(connBtn);

      if (!svc.builtin) {
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "btn btn-sm btn-danger";
        delBtn.textContent = "Delete";
        delBtn.disabled = busy;
        delBtn.dataset.deleteService = svc.id;
        actions.appendChild(delBtn);
      }

      card.append(top, target, actions);
      servicesListEl.appendChild(card);
    }
  }

  function syncDialog() {
    const len = ex.studio_dialog_state(handle, dialogPtr, ACTION_CAP) >>> 0;
    if (!len) return;
    const state = JSON.parse(dec.decode(new Uint8Array(ex.memory.buffer, dialogPtr, len)));
    if (state.open && !dialog.open) {
      returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : opener;
      dialog.showModal();
    } else if (!state.open && dialog.open) {
      fields[3].value = "";
      tokenInput.value = "";
      dialog.close();
      if (returnFocus && returnFocus.isConnected) returnFocus.focus();
    }
    if (!dialog.open) return;

    const isPg = state.engine === "postgres";
    engPgBtn.setAttribute("aria-pressed", String(isPg));
    engChBtn.setAttribute("aria-pressed", String(!isPg));
    fields[1].placeholder = isPg ? "5432" : "8123";
    fields[2].placeholder = isPg ? "bloodhouse-studio" : "default";
    fields[4].placeholder = isPg ? "bloodhouse-studio" : "default";

    const syncedVals = [state.host, state.port, state.user, null, state.database, state.service_name];
    syncedVals.forEach((value, i) => {
      if (value !== null && document.activeElement !== fields[i]) fields[i].value = value;
    });

    if (document.activeElement !== saveServiceCheck) {
      saveServiceCheck.checked = Boolean(state.save_as_service);
    }

    const disableAll = Boolean(state.busy);
    for (const ctrl of [engPgBtn, engChBtn, ...fields, saveServiceCheck, tokenInput, submitBtn]) {
      ctrl.disabled = disableAll;
    }
    testBtn.disabled = disableAll || Boolean(state.testing);
    testBtn.textContent = state.testing ? "Testing…" : "Test Connection";
    cancelBtn.disabled = disableAll || !state.can_dismiss;
    cancelBtn.hidden = !state.can_dismiss;
    closeX.disabled = disableAll || !state.can_dismiss;
    closeX.hidden = !state.can_dismiss;

    form.setAttribute("aria-busy", String(disableAll));
    submitBtn.textContent = disableAll
      ? "Connecting…"
      : (state.save_as_service ? "Save & Connect" : "Connect");

    if (state.test_status) {
      testStatusEl.textContent = state.test_status;
      testStatusEl.className = `banner visible ${state.test_ok === true ? "ok" : (state.test_ok === false ? "err" : "info")}`;
    } else {
      testStatusEl.textContent = "";
      testStatusEl.className = "banner";
    }

    if (state.status) {
      messageEl.textContent = state.status;
      messageEl.className = `banner visible ${state.error ? "err" : "info"}`;
    } else {
      messageEl.textContent = "";
      messageEl.className = "banner";
    }

    renderServicesList(Array.isArray(state.services) ? state.services : [], state.active_service_id, disableAll);
  }

  async function timedFetch(url, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CONNECTION_TIMEOUT_MS);
    try {
      return await fetch(url, { ...options, signal: controller.signal, cache: "no-store", redirect: "error" });
    } finally {
      clearTimeout(timer);
    }
  }

  async function connectionFetch(options = {}, ingest = ex.studio_ingest_status) {
    const response = await timedFetch("/api/v1/connection", options);
    if (!response.ok) {
      const msg = await readErrorMessage(response, "Connection request failed");
      throw Object.assign(new Error(msg), { status: response.status });
    }
    const status = await response.json();
    const clean = cleanConnectionStatus(status);
    if (!writeBytes(ingest, JSON.stringify(clean))) throw new Error("Invalid connection status");
    if (options.method === "POST" || !recentService) rememberService(clean.active_service_id);
    return clean;
  }

  async function refreshConnection() {
    try { await connectionFetch(); return true; }
    catch { return false; }
  }

  async function refreshServices() {
    try {
      const r = await timedFetch("/api/v1/services", { headers: authHeaders() });
      if (!r.ok) return false;
      writeBytes(ex.studio_ingest_services, await r.text());
      return true;
    } catch {
      return false;
    }
  }

  async function refreshSchema() {
    try {
      const r = await timedFetch("/api/v1/tables", { headers: authHeaders() });
      if (r.ok) writeBytes(ex.studio_ingest_schema, await r.text());
    } catch {}
  }

  async function loadColumns({ database, name, expected_epoch }) {
    let reply;
    try {
      const query = new URLSearchParams({ schema: database, table: name });
      const r = await timedFetch(`/api/v1/columns?${query}`, { headers: authHeaders() });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      reply = await r.text();
    } catch (err) {
      reply = JSON.stringify({ epoch: expected_epoch, schema: database, table: name, columns: [], error: err.message || "no connection" });
    }
    writeBytes(ex.studio_ingest_columns, reply);
    render(EV_TICK, 0, 0, 0);
    drainActions();
  }

  function copyClipboardSync(text) {
    if (typeof document.execCommand !== "function") return false;
    const container = (dialog && dialog.open) ? dialog : (document.body || document.documentElement);
    if (!container) return false;

    const activeEl = document.activeElement;
    let savedInputSelection = null;
    if (activeEl && typeof activeEl.setSelectionRange === "function") {
      try {
        if (typeof activeEl.selectionStart === "number" && typeof activeEl.selectionEnd === "number") {
          savedInputSelection = {
            start: activeEl.selectionStart,
            end: activeEl.selectionEnd,
            direction: activeEl.selectionDirection || "none",
          };
        }
      } catch {}
    }

    const selection = window.getSelection ? window.getSelection() : null;
    const savedRanges = [];
    if (selection) {
      try {
        for (let i = 0; i < selection.rangeCount; i++) {
          savedRanges.push(selection.getRangeAt(i).cloneRange());
        }
      } catch {}
    }

    const ta = document.createElement("textarea");
    ta.value = text;
    ta.readOnly = true;
    ta.setAttribute("readonly", "");
    ta.setAttribute("aria-hidden", "true");
    ta.tabIndex = -1;
    Object.assign(ta.style, {
      position: "fixed",
      left: "0",
      top: "0",
      width: "1px",
      height: "1px",
      padding: "0",
      border: "0",
      margin: "0",
      outline: "none",
      boxShadow: "none",
      background: "transparent",
      opacity: "0",
      pointerEvents: "none",
      fontSize: "16px",
    });

    try {
      container.appendChild(ta);
      try {
        ta.focus({ preventScroll: true });
      } catch {
        ta.focus();
      }
      ta.select();
      try {
        ta.setSelectionRange(0, ta.value.length);
      } catch {}
      return Boolean(document.execCommand("copy"));
    } catch {
      return false;
    } finally {
      ta.remove();
      if (activeEl && activeEl !== document.body && activeEl.isConnected && typeof activeEl.focus === "function") {
        try {
          activeEl.focus({ preventScroll: true });
        } catch {
          try { activeEl.focus(); } catch {}
        }
      }
      if (savedInputSelection && activeEl && activeEl.isConnected) {
        try {
          activeEl.setSelectionRange(
            savedInputSelection.start,
            savedInputSelection.end,
            savedInputSelection.direction,
          );
        } catch {}
      } else if (selection) {
        try {
          selection.removeAllRanges();
          for (const range of savedRanges) {
            try { selection.addRange(range); } catch {}
          }
        } catch {}
      }
    }
  }

  async function writeClipboardFallback(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {}
    }
    return false;
  }

  let copyReady = null;
  // The browser only allows copying during a click, so it is given a promise for text still being built.
  async function copyWhenReady() {
    copyReady?.reject(new Error("replaced"));
    const text = new Promise((resolve, reject) => { copyReady = { resolve, reject }; });
    text.catch(() => {});
    try {
      if (window.ClipboardItem && navigator.clipboard?.write) {
        const blob = text.then((t) => new Blob([t], { type: "text/plain" }));
        await navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
      } else {
        await navigator.clipboard.writeText(await text);
      }
    } catch (err) {
      if (err.message === "replaced") return;
      const late = await text.catch(() => null);
      if (late !== null && !copyClipboardSync(late)) writeBytes(ex.studio_set_error, "Clipboard copy blocked by browser");
    }
  }

  let commandCap = 65536;
  let commandPtr = alloc(commandCap);
  function sendCommands() {
    while (true) {
      const len = ex.studio_results_command(handle, commandPtr, commandCap) >>> 0;
      if (len === 0) return;
      if (len > commandCap) {
        ex.blood_free(commandPtr, commandCap);
        commandCap = len;
        commandPtr = alloc(commandCap);
        continue;
      }
      results.send(new Uint8Array(ex.memory.buffer, commandPtr, len).slice());
    }
  }

  function writeRaw(raw, fn) {
    const size = Math.max(1, raw.length);
    const p = alloc(size);
    new Uint8Array(ex.memory.buffer, p, raw.length).set(raw);
    try { return fn(p, raw.length); }
    finally { ex.blood_free(p, size); }
  }

  const cellDialog = document.getElementById("cell-dialog");
  const cellPart = (name) => document.getElementById(`cell-${name}`);
  let cellRevision = 0;
  let cellFileName = "value.txt";

  function syncCell() {
    const revision = ex.studio_cell_revision(handle) >>> 0;
    if (revision === cellRevision) return;
    cellRevision = revision;
    if (!revision) {
      if (cellDialog.open) cellDialog.close();
      cellPart("text").value = "";
      return;
    }
    let n = ex.studio_cell_state(handle, editPtr, editCap) >>> 0;
    let json;
    if (n <= editCap) {
      json = dec.decode(new Uint8Array(ex.memory.buffer, editPtr, n));
    } else {
      const p = alloc(n);
      ex.studio_cell_state(handle, p, n);
      json = dec.decode(new Uint8Array(ex.memory.buffer, p, n));
      ex.blood_free(p, n);
    }
    const cell = JSON.parse(json);
    cellFileName = cell.file_name;
    cellPart("title").textContent = cell.title;
    cellPart("size").textContent = cell.size;
    cellPart("range").textContent = cell.range;
    cellPart("note").textContent = cell.error;
    cellPart("text").value = cell.text;
    cellPart("text").scrollTop = 0;
    if (!cellDialog.open) cellDialog.showModal();
  }

  cellDialog.addEventListener("click", (event) => {
    const command = event.target.closest?.("button[data-cell]")?.dataset.cell;
    if (command === undefined) return;
    ex.studio_cell_command(handle, Number(command));
    requestRender();
  });
  cellDialog.addEventListener("close", () => {
    ex.studio_cell_command(handle, 0);
    canvas.focus?.();
    requestRender();
  });
  cellPart("copy").addEventListener("click", async () => {
    const text = cellPart("text").value;
    const ok = await writeClipboardFallback(text);
    cellPart("note").textContent = ok ? "Copied" : "Clipboard copy blocked by browser";
  });

  function saveFile(bytes, name) {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([bytes], { type: "text/plain" }));
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  }

  let frame = 0;
  // Draws once per frame, however many messages arrived, and keeps going while something moves.
  function requestRender() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      render(EV_TICK, 0, 0, 0);
      drainActions();
    });
  }

  function setAccessToken(next) {
    if (next === accessToken) return;
    const had = accessToken !== "";
    accessToken = next;
    results.setToken(next);
    if (had) ex.studio_results_clear(handle);
    requestRender();
  }

  function engineVariant(slug) {
    return slug === "postgres" ? "Postgres" : (slug === "clickhouse" ? "ClickHouse" : null);
  }

  const results = openResults({
    onEvent(event) {
      writeRaw(event, (p, n) => ex.studio_results_event(handle, p, n));
      requestRender();
    },
    onText(event, text) {
      const use = writeRaw(event, (p, n) => writeRaw(text, (tp, tn) => ex.studio_results_text(handle, p, n, tp, tn)));
      if (use === 2) saveFile(text, cellFileName);
      if (use === 1) {
        if (text.length) copyReady?.resolve(dec.decode(text));
        else copyReady?.reject(new Error("empty"));
        copyReady = null;
      }
      requestRender();
    },
    onLost() {
      ex.studio_results_lost(handle);
      requestRender();
    },
    onUnavailable() {
      ex.studio_results_unavailable(handle);
    },
  });
  const calmMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const applyMotion = () => ex.studio_set_reduced_motion(handle, calmMotion.matches ? 1 : 0);
  calmMotion.addEventListener("change", applyMotion);
  applyMotion();

  let draining = false;
  async function drainActions() {
    if (draining) return;
    draining = true;
    try {
      while (true) {
        const len = ex.studio_poll_action(handle, actionPtr, ACTION_CAP) >>> 0;
        if (len === 0) break;
        let act;
        try {
          act = JSON.parse(dec.decode(new Uint8Array(ex.memory.buffer, actionPtr, len)));
        } catch {
          new Uint8Array(ex.memory.buffer, actionPtr, len).fill(0);
          writeBytes(ex.studio_set_error, "Invalid Studio action");
          continue;
        }
        new Uint8Array(ex.memory.buffer, actionPtr, len).fill(0);

        try {
          if (act.kind === "load_status") {
            if (!await refreshConnection()) {
              writeBytes(ex.studio_set_error, "Could not reach Bloodhouse Studio server.");
            }
          } else if (act.kind === "load_services") {
            await refreshServices();
          } else if (act.kind === "load_schema") {
            await refreshSchema();
          } else if (act.kind === "load_columns") {
            // Not awaited, so other work does not wait for it.
            loadColumns(act);
          } else if (act.kind === "open_connection_dialog") {
            syncDialog();
          } else if (act.kind === "load_all") {
            const [qRes, sRes] = await Promise.all([
              fetch("/api/v1/queries", { headers: authHeaders() }),
              fetch("/api/v1/tables", { headers: authHeaders() }),
            ]);
            if (qRes.ok) writeBytes(ex.studio_ingest_queries, await qRes.text());
            if (sRes.ok) writeBytes(ex.studio_ingest_schema, await sRes.text());
            if (!qRes.ok || !sRes.ok) {
              writeBytes(ex.studio_set_error, `Catalog refresh failed (queries HTTP ${qRes.status}, schema HTTP ${sRes.status})`);
            }
          } else if (act.kind === "connect_service") {
            await connectionFetch({
              method: "POST",
              headers: authHeaders({ "Content-Type": "application/json" }),
              body: JSON.stringify({
                target: { Service: { id: act.service_id } },
                expected_epoch: act.expected_epoch,
              }),
            }, ex.studio_ingest_connection);
            await refreshServices();
          } else if (act.kind === "save_service_and_connect") {
            const eng = engineVariant(act.engine);
            if (!eng) throw new Error("Unsupported database engine");
            const payload = {
              name: act.service_name,
              engine: eng,
              host: act.host,
              port: act.port,
              user: act.user,
              password: act.password,
              database: act.database,
              connect: true,
              expected_epoch: act.expected_epoch,
            };
            try {
              const r = await timedFetch("/api/v1/services", {
                method: "POST",
                headers: authHeaders({ "Content-Type": "application/json" }),
                body: JSON.stringify(payload),
              });
              if (!r.ok) {
                const msg = await readErrorMessage(r, "Failed to save service");
                throw Object.assign(new Error(msg), { status: r.status });
              }
              const data = await r.json();
              if (data && data.connection) {
                const clean = cleanConnectionStatus(data.connection);
                if (!writeBytes(ex.studio_ingest_connection, JSON.stringify(clean))) {
                  throw new Error("Invalid connection status");
                }
                rememberService(clean.active_service_id);
              }
              await refreshServices();
            } finally {
              payload.password = "";
              act.password = "";
              fields[3].value = "";
            }
          } else if (act.kind === "delete_service") {
            const r = await timedFetch(`/api/v1/services/${encodeURIComponent(act.service_id)}`, {
              method: "DELETE",
              headers: authHeaders(),
            });
            if (!r.ok) {
              const msg = await readErrorMessage(r, "Failed to delete service");
              throw Object.assign(new Error(msg), { status: r.status });
            }
            if (act.service_id === recentService) rememberService(null);
            await refreshServices();
          } else if (act.kind === "test_connection") {
            const eng = engineVariant(act.engine);
            if (!eng) throw new Error("Unsupported database engine");
            const target = {
              [eng]: {
                "0": {
                  host: act.host,
                  port: act.port,
                  user: act.user,
                  password: act.password,
                  database: act.database,
                },
              },
            };
            try {
              const r = await timedFetch("/api/v1/connection/test", {
                method: "POST",
                headers: authHeaders({ "Content-Type": "application/json" }),
                body: JSON.stringify(target),
              });
              if (r.ok) {
                const rep = await r.json();
                dialogCommand(11, rep.ok ? 1 : 0, rep.ok
                  ? `Connected to ${rep.target_summary} (${rep.latency_ms} ms)`
                  : "Connection probe returned not-ok");
              } else {
                const msg = await readErrorMessage(r, "Connection test failed");
                if (r.status === 401 || r.status === 403) {
                  setAccessToken("");
                  tokenInput.value = "";
                }
                dialogCommand(11, 0, msg);
              }
            } finally {
              target[eng]["0"].password = "";
              act.password = "";
            }
          } else if (act.kind === "connect") {
            const eng = engineVariant(act.engine);
            if (!eng) throw new Error("Invalid connection engine");
            const target = act.connection_target === "profile"
              ? { Profile: { engine: eng } }
              : { [eng]: { "0": { host: act.host, port: act.port, user: act.user, password: act.password, database: act.database } } };
            try {
              await connectionFetch({
                method: "POST",
                headers: authHeaders({ "Content-Type": "application/json" }),
                body: JSON.stringify({ target, expected_epoch: act.expected_epoch }),
              }, ex.studio_ingest_connection);
              await refreshServices();
            } finally {
              if (target[eng] && target[eng]["0"]) target[eng]["0"].password = "";
              act.password = "";
              fields[3].value = "";
            }
          } else if (act.kind === "save") {
            const pairs = Array.isArray(act.param_pairs) ? act.param_pairs : [];
            const valueByName = new Map(pairs.filter((p) => p && p.name).map((p) => [p.name, p.value]));
            const names = Array.isArray(act.params) ? act.params : (act.param_name ? [act.param_name] : []);
            const paramSpecs = names.map((pname) => ({
              name: pname,
              ty: "Int64",
              required: false,
              default_value: valueByName.get(pname) || ((pname === act.param_name && act.param_value) ? act.param_value : (pname === "limit" ? "25" : "0")),
            }));
            const payload = {
              name: act.name,
              description: act.description,
              sql: act.sql,
              params: paramSpecs,
              policy: "Public",
              created_by: "studio_webgpu",
            };
            const r = await fetch("/api/v1/queries", {
              method: "POST",
              headers: authHeaders({ "Content-Type": "application/json" }),
              redirect: "error",
              body: JSON.stringify(payload),
            });
            const body = await r.text();
            if (r.ok) writeBytes(ex.studio_ingest_saved, body);
            else writeBytes(ex.studio_set_error, `Save HTTP ${r.status}: ${body}`);
          } else if (act.kind === "copy_when_ready") {
            await copyWhenReady();
          } else if (act.kind === "copy" || act.kind === "copy_result_json") {
            const text = act.kind === "copy_result_json"
              ? readResultJson() : act.copy_text;
            let ok = false;
            if (text) {
              ok = copyClipboardSync(text);
              if (!ok) ok = await writeClipboardFallback(text);
            }
            if (!ok) writeBytes(ex.studio_set_error, "Clipboard copy blocked by browser");
          }
        } catch (err) {
          if (["connect", "connect_service", "save_service_and_connect", "delete_service"].includes(act.kind)) {
            act.password = "";
            fields[3].value = "";
            if (err.status === 401 || err.status === 403) {
              setAccessToken("");
              tokenInput.value = "";
              dialogCommand(7, 0, "Authentication required. Enter an OIDC access token with admin privileges.");
            } else {
              dialogCommand(7, 0, err.message || "Connection failed.");
            }
          } else if (act.kind === "test_connection") {
            act.password = "";
            dialogCommand(11, 0, err.message || "Connection test failed.");
          } else {
            writeBytes(ex.studio_set_error, String(err));
          }
        }
        render(EV_TICK, 0, 0, 0);
      }
    } finally {
      draining = false;
    }
  }

  function render(kind, mods, a, b) {
    const nowNs = BigInt(Math.round(performance.now() * 1e6));
    ex.studio_step(handle, nowNs, kind, mods, a | 0, b | 0, headerPtr, headerWords);
    const hdr = new Uint32Array(ex.memory.buffer, headerPtr, headerWords);
    const qCount = Math.min(hdr[2], MAX_QUADS);
    const rCount = Math.min(hdr[5], MAX_RUNS);
    const tBytes = Math.min(hdr[10], MAX_TEXT);
    const copiedQ = qCount > 0 ? (ex.studio_copy_quads(handle, quadsPtr, qCount) >>> 0) : 0;
    const copiedR = rCount > 0 ? (ex.studio_copy_runs(handle, runsPtr, rCount) >>> 0) : 0;
    const copiedT = tBytes > 0 ? (ex.studio_copy_text(handle, textPtr, tBytes) >>> 0) : 0;

    const sCount = Math.min(hdr[7], MAX_STROKES);
    const copiedS = sCount > 0 ? (ex.studio_copy_strokes(handle, strokesPtr, sCount) >>> 0) : 0;
    const cCount = Math.min(hdr[9], MAX_CLIPS);
    const copiedC = cCount > 0 ? (ex.studio_copy_clips(handle, clipsPtr, cCount) >>> 0) : 0;
    const clipAt = (i) => (i < copiedC ? new Float32Array(ex.memory.buffer, clipsPtr + i * clipStride, 4) : null);

    const quads = copiedQ > 0
      ? unpackBloodQuads(ex.memory.buffer, quadsPtr, copiedQ, quadStride, clipAt)
      : { base: new Float32Array(0), baseCount: 0, overlay: new Float32Array(0), overlayCount: 0 };
    const baseTextCount = rasterizeTextLayer(textCanvas, textCtx, ex.memory.buffer, runsPtr, copiedR, runStride, textPtr, copiedT, vw, vh, dpr(), false, clipAt) +
      drawStrokes(textCtx, ex.memory.buffer, strokesPtr, copiedS, strokeStride, false, clipAt);
    const overlayTextCount = rasterizeTextLayer(overlayTextCanvas, overlayTextCtx, ex.memory.buffer, runsPtr, copiedR, runStride, textPtr, copiedT, vw, vh, dpr(), true, clipAt) +
      drawStrokes(overlayTextCtx, ex.memory.buffer, strokesPtr, copiedS, strokeStride, true, clipAt);
    renderer.draw({
      baseData: quads.base,
      baseCount: quads.baseCount,
      overlayData: quads.overlay,
      overlayCount: quads.overlayCount,
      baseText: textCanvas,
      baseTextCount,
      overlayText: overlayTextCanvas,
      overlayTextCount,
    }, vw, vh);
    const focusCode = ex.studio_focus_state ? (ex.studio_focus_state(handle) >>> 0) : 0;
    const cursorCode = ex.studio_cursor_code ? (ex.studio_cursor_code(handle) >>> 0) : (focusCode === 1 ? 2 : 0);
    const cursorStyle = cursorCode === 1 ? "pointer" : cursorCode === 2 ? "text" : cursorCode === 3 ? "col-resize" : "default";
    canvas.dataset.renderer = renderer.name;
    canvas.dataset.viewport = `${vw}x${vh}`;
    canvas.dataset.layout = vw < 640 ? "mobile" : "desktop";
    canvas.dataset.focus = String(focusCode);
    canvas.dataset.cursor = cursorStyle;
    canvas.dataset.quads = String(copiedQ);
    canvas.dataset.runs = String(copiedR);
    canvas.dataset.textBytes = String(copiedT);
    canvas.dataset.wasmBytes = String(wasmBytes.byteLength);
    canvas.style.cursor = cursorStyle;
    syncEditors();
    syncCompletion();
    syncDialog();
    syncCell();
    sendCommands();
    if (ex.studio_needs_tick(handle)) requestRender();
    window.__bloodhouse_studio = {
      renderer: renderer.name,
      viewport: `${vw}x${vh}`,
      layout: canvas.dataset.layout,
      focus: focusCode,
      cursor: cursorStyle,
      quads: copiedQ,
      runs: copiedR,
      textBytes: copiedT,
      wasmBytes: wasmBytes.byteLength,
      completionOpen: completionOpen,
      completionCount: Number(completionPopup.dataset.count || 0),
      completionSelected: Number(completionPopup.dataset.selected || -1),
    };
  }

  // Keep the same native control across GPU frames. Reassigning its value or
  // recreating it on every keypress loses the browser's selection and undo stack.
  function withText(text, fn) {
    const bytes = enc.encode(text);
    const size = Math.max(1, bytes.length);
    const p = alloc(size);
    try {
      new Uint8Array(ex.memory.buffer, p, bytes.length).set(bytes);
      return fn(p, bytes.length);
    } finally { ex.blood_free(p, size); }
  }

  function paintEditor(edit) {
    const { control, colors, lines } = edit;
    if (!colors || edit.painted === control.value) return;
    edit.painted = control.value;
    const n = withText(control.value, (p, len) => ex.studio_editor_tokens(p, len, editPtr, editCap));
    const fragment = document.createDocumentFragment();
    if (n) {
      const tokens = JSON.parse(dec.decode(new Uint8Array(ex.memory.buffer, editPtr, n)));
      for (const token of tokens) {
        if (!token.tone) fragment.append(token.text);
        else {
          const span = document.createElement("span");
          span.className = token.tone;
          span.textContent = token.text;
          fragment.append(span);
        }
      }
    } else fragment.append(control.value);
    fragment.append("\u200b");
    colors.replaceChildren(fragment);
    lines.textContent = control.value.split("\n").map((_, i) => i + 1).join("\n");
    edit.scroll();
  }

  // Which statements ran and how they ended. Blood decides what to show; this only places it by line.
  const MARK_LINE = 23, MARK_TOP = 9;
  function syncMarks(edit, marks) {
    const signature = JSON.stringify(marks);
    if (edit.markSignature === signature) return;
    edit.markSignature = signature;
    const behind = [], front = [];
    const lines = edit.control.value.split("\n");
    for (const mark of marks) {
      const top = `${MARK_TOP + mark.first * MARK_LINE}px`;
      const height = `${(mark.last - mark.first + 1) * MARK_LINE}px`;
      if (mark.hover) {
        const band = document.createElement("div");
        band.className = "mark-band";
        Object.assign(band.style, { top, height });
        behind.push(band);
      }
      const note = document.createElement("div");
      note.className = `mark-note ${mark.tone}`;
      note.classList.toggle("active", mark.active);
      const words = document.createElement("span");
      words.textContent = mark.note;
      note.append(words);
      note.style.top = top;
      // Only where it does not cover the statement. The note has the editor's font, so 1ch is one letter of it.
      note.style.maxWidth = `max(0px, calc(100% - ${lines[mark.first]?.length ?? 0}ch - 80px))`;
      behind.push(note);
      const bar = document.createElement("button");
      bar.type = "button";
      bar.tabIndex = -1;
      bar.className = `mark-bar ${mark.tone}`;
      bar.classList.toggle("active", mark.active || mark.hover);
      bar.disabled = !mark.open;
      bar.setAttribute("aria-label", `Statement ${mark.step + 1}: ${mark.note}`);
      Object.assign(bar.style, { top, height });
      bar.addEventListener("pointerdown", (event) => event.preventDefault());
      bar.addEventListener("click", () => {
        ex.studio_show_step(handle, mark.step);
        requestRender();
      });
      front.push(bar);
    }
    edit.behind.firstChild.replaceChildren(...behind);
    edit.front.firstChild.replaceChildren(...front);
    edit.scroll();
  }

  function readResultJson() {
    const n = ex.studio_result_json(handle, editPtr, editCap) >>> 0;
    if (n <= editCap) return dec.decode(new Uint8Array(ex.memory.buffer, editPtr, n));
    const p = alloc(n);
    try {
      ex.studio_result_json(handle, p, n);
      return dec.decode(new Uint8Array(ex.memory.buffer, p, n));
    } finally { ex.blood_free(p, n); }
  }

  function utf8ByteToJsIndex(text, byteOffset) {
    let bytes = 0;
    let i = 0;
    const target = Math.max(0, Number(byteOffset) || 0);
    while (i < text.length && bytes < target) {
      const cp = text.codePointAt(i);
      const units = cp > 0xffff ? 2 : 1;
      const len = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
      if (bytes + len > target) break;
      bytes += len;
      i += units;
    }
    return i;
  }

  function currentSqlEdit() {
    let found = null;
    for (const edit of editors.values()) {
      if (edit.kind === 1 && edit.box.isConnected) found = edit;
    }
    return found;
  }

  function focusedSqlEdit() {
    const edit = currentSqlEdit();
    return edit && document.activeElement === edit.control ? edit : null;
  }

  function readCompletionState() {
    if (!ex.studio_completion_state) return null;
    const n = ex.studio_completion_state(handle, editPtr, editCap) >>> 0;
    if (!n) return null;
    if (n <= editCap) {
      try {
        return JSON.parse(dec.decode(new Uint8Array(ex.memory.buffer, editPtr, n)));
      } catch {
        return null;
      }
    }
    const p = alloc(n);
    try {
      ex.studio_completion_state(handle, p, n);
      return JSON.parse(dec.decode(new Uint8Array(ex.memory.buffer, p, n)));
    } catch {
      return null;
    } finally { ex.blood_free(p, n); }
  }

  function caretPoint(control, byteOffset) {
    const style = window.getComputedStyle(control);
    const props = [
      "boxSizing", "width", "height",
      "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
      "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
      "fontStyle", "fontVariant", "fontWeight", "fontStretch", "fontSize",
      "lineHeight", "fontFamily", "textAlign", "textTransform", "textIndent",
      "letterSpacing", "wordSpacing", "tabSize",
    ];
    for (const prop of props) caretMirror.style[prop] = style[prop];
    caretMirror.style.whiteSpace = "pre";
    caretMirror.style.overflow = "hidden";
    const jsIndex = utf8ByteToJsIndex(control.value, byteOffset);
    caretMirror.replaceChildren();
    caretMirror.append(document.createTextNode(control.value.slice(0, jsIndex)));
    const marker = document.createElement("span");
    marker.textContent = "\u200b";
    caretMirror.append(marker);
    const controlRect = control.getBoundingClientRect();
    const markerRect = marker.getBoundingClientRect();
    const mirrorRect = caretMirror.getBoundingClientRect();
    const relX = markerRect.left - mirrorRect.left;
    const relY = markerRect.top - mirrorRect.top;
    const lineH = markerRect.height || parseFloat(style.lineHeight) || 20;
    const y = controlRect.top + relY - control.scrollTop;
    return {
      x: controlRect.left + relX - control.scrollLeft,
      y,
      bottom: y + lineH,
    };
  }

  function positionCompletion(control, caretByte) {
    const point = caretPoint(control, caretByte);
    const margin = 8;
    const width = Math.min(420, Math.max(220, window.innerWidth - margin * 2));
    completionPopup.style.width = `${width}px`;
    completionPopup.style.maxHeight = `${Math.max(120, Math.min(280, window.innerHeight - margin * 2))}px`;
    completionPopup.hidden = false;
    const popupH = completionPopup.offsetHeight;
    let left = point.x;
    if (left + width > window.innerWidth - margin) left = window.innerWidth - margin - width;
    if (left < margin) left = margin;
    let top = point.bottom + 4;
    if (top + popupH > window.innerHeight - margin) {
      top = point.y - popupH - 4;
    }
    if (top < margin) top = margin;
    completionPopup.style.left = `${Math.round(left)}px`;
    completionPopup.style.top = `${Math.round(top)}px`;
    completionPopup.style.maxHeight = `${Math.max(60, Math.min(280, Math.floor(window.innerHeight - top - margin)))}px`;
    completionPopup.dataset.caret = String(caretByte);
  }

  function hideCompletion() {
    completionOpen = false;
    if (!completionPopup.hidden) completionPopup.hidden = true;
    if (completionSignature) {
      completionSignature = "";
      completionList.replaceChildren();
    }
    completionSelected = -1;
    completionPopup.dataset.open = "0";
    completionPopup.dataset.count = "0";
    delete completionPopup.dataset.selected;
    delete completionPopup.dataset.caret;
  }

  function selectCompletion(index) {
    if (completionSelected === index || !ex.studio_completion_select) return;
    ex.studio_completion_select(handle, index);
    render(EV_TICK, 0, 0, 0);
  }

  function acceptCompletion(index) {
    if (!ex.studio_completion_accept) return;
    ex.studio_completion_accept(handle, index);
    render(EV_TICK, 0, 0, 0);
    const sqlEdit = currentSqlEdit();
    if (sqlEdit && document.activeElement !== sqlEdit.control) {
      try {
        sqlEdit.control.focus({ preventScroll: true });
      } catch {
        try { sqlEdit.control.focus(); } catch {}
      }
      render(EV_TICK, 0, 0, 0);
    }
    drainActions();
  }

  function syncCompletion() {
    const state = readCompletionState();
    const open = Boolean(state && state.open && Array.isArray(state.items) && state.items.length > 0);
    if (!open) {
      hideCompletion();
      return;
    }
    const items = state.items;
    const sig = items.map((it) =>
      `${it.label || ""}\u0001${it.kind || ""}\u0001${it.detail || ""}\u0001${it.new_text || ""}`
    ).join("\u0002");
    if (sig !== completionSignature) {
      completionSignature = sig;
      completionList.replaceChildren();
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const row = document.createElement("div");
        row.className = "completion-item";
        row.setAttribute("role", "option");
        row.dataset.index = String(i);
        const kind = document.createElement("span");
        kind.className = "completion-kind";
        kind.dataset.kind = item.kind || "";
        kind.textContent = item.kind || "";
        const label = document.createElement("span");
        label.className = "completion-label";
        label.textContent = item.label || item.new_text || "";
        const detail = document.createElement("span");
        detail.className = "completion-detail";
        detail.textContent = item.detail || "";
        row.append(kind, label, detail);
        row.addEventListener("pointermove", () => selectCompletion(i));
        row.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          acceptCompletion(i);
        });
        completionList.append(row);
      }
      completionSelected = -1;
    }
    const selected = Math.max(0, Math.min(items.length - 1, Math.trunc(Number(state.selected) || 0)));
    for (let i = 0; i < completionList.children.length; i++) {
      completionList.children[i].setAttribute("aria-selected", i === selected ? "true" : "false");
    }
    const sqlEdit = currentSqlEdit();
    if (!sqlEdit) {
      hideCompletion();
      return;
    }
    completionOpen = true;
    completionPopup.dataset.open = "1";
    completionPopup.dataset.count = String(items.length);
    completionPopup.dataset.selected = String(selected);
    positionCompletion(sqlEdit.control, Number(state.caret) || 0);
    if (selected !== completionSelected) {
      const row = completionList.children[selected];
      if (row) {
        const rr = row.getBoundingClientRect();
        const lr = completionList.getBoundingClientRect();
        if (rr.top < lr.top) completionList.scrollTop -= (lr.top - rr.top);
        else if (rr.bottom > lr.bottom) completionList.scrollTop += (rr.bottom - lr.bottom);
      }
      completionSelected = selected;
    }
  }

  // Lines per block. Only blocks near the visible part are laid out and coloured, so a long document
  // opens as fast as a short one.
  const JSON_BLOCK_LINES = 200;
  const JSON_TONES = ["", "string", "number", "boolean", "null"];

  function colourJsonBlock(block) {
    const text = block.textContent;
    const count = withText(text, (p, len) => ex.studio_json_tones(p, len, editPtr, editCap));
    const lines = text.split("\n");
    if (!count || lines.length !== count) return;
    const tones = new Uint8Array(ex.memory.buffer, editPtr, count).slice();
    const parts = document.createDocumentFragment();
    const token = (tone, value) => {
      const span = document.createElement("span");
      span.className = tone;
      span.textContent = value;
      parts.append(span);
    };
    for (let i = 0; i < count; i++) {
      const line = lines[i];
      if (i) parts.append("\n");
      if (!tones[i]) {
        parts.append(line);
        continue;
      }
      // Blood emits one property per line. Only an unescaped quote ends a key.
      const key = /^\s*"(?:[^"\\]|\\.)*"(?=: )/.exec(line)?.[0];
      if (!key) return;
      token("key", key);
      parts.append(": ");
      const comma = line.endsWith(",");
      token(JSON_TONES[tones[i]], line.slice(key.length + 2, comma ? -1 : undefined));
      if (comma) parts.append(",");
    }
    block.replaceChildren(parts);
  }

  function createJsonView(control) {
    control.id = "result-json";
    control.tabIndex = 0;
    control.setAttribute("role", "region");
    control.setAttribute("aria-label", "Query results as JSON");
    const lines = readResultJson().split("\n");
    const near = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        near.unobserve(entry.target);
        colourJsonBlock(entry.target);
      }
    }, { root: control, rootMargin: "800px" });
    for (let i = 0; i < lines.length; i += JSON_BLOCK_LINES) {
      const part = lines.slice(i, i + JSON_BLOCK_LINES);
      const block = document.createElement("pre");
      block.textContent = part.join("\n");
      block.style.containIntrinsicSize = `auto ${part.length * 1.6}em`;
      control.append(block);
      near.observe(block);
    }
    control.addEventListener("keydown", (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a") {
        event.preventDefault();
        getSelection().selectAllChildren(control);
      }
    });
  }

  function createEditor(field) {
    const {kind, index} = field;
    const box = document.createElement("div");
    box.className = "edit-box";
    box.dataset.kind = kind;
    const control = document.createElement(kind === 7 ? "div" : kind === 1 ? "textarea" : "input");
    const edit = { box, control, kind, index };
    if (kind === 7) {
      createJsonView(control);
      box.append(control);
      document.body.append(box);
      return edit;
    }
    const labels = {1:"SQL editor", 2:"Query name", 3:`Parameter ${field.name || index + 1}`, 5:"Search resources", 6:"Search results", 8:"Filter expression", 9:"Page number"};
    control.setAttribute("aria-label", labels[kind]);
    control.spellcheck = false;
    control.autocomplete = "off";
    control.autocapitalize = "off";
    control.setAttribute("autocorrect", "off");
    if (kind === 1) {
      control.wrap = "off";
      edit.lines = document.createElement("pre");
      edit.colors = document.createElement("pre");
      edit.lines.className = "line-numbers";
      edit.colors.className = "sql-colors";
      for (const name of ["behind", "front"]) {
        edit[name] = document.createElement("div");
        edit[name].className = `marks-${name}`;
        edit[name].append(document.createElement("div"));
      }
      box.append(edit.behind);
      for (const layer of [edit.lines, edit.colors]) {
        layer.setAttribute("aria-hidden", "true");
        box.append(layer);
      }
      edit.scroll = () => {
        edit.lines.scrollTop = edit.colors.scrollTop = control.scrollTop;
        edit.colors.scrollLeft = control.scrollLeft;
        for (const layer of [edit.behind, edit.front]) layer.firstChild.style.transform = `translateY(${-control.scrollTop}px)`;
      };
      control.addEventListener("scroll", edit.scroll);
      control.addEventListener("scroll", () => {
        if (completionOpen) syncCompletion();
      });
    } else if (kind === 3 && field.name) {
      const label = document.createElement("span");
      label.className = "param-name";
      label.textContent = `:${field.name} =`;
      box.append(label);
    } else if (kind === 5 || kind === 6) {
      control.type = "search";
      control.placeholder = labels[kind];
    } else if (kind === 8) {
      control.type = "text";
      control.placeholder = "toDate({{col}}) >= today() - 7";
    } else if (kind === 9) {
      control.inputMode = "numeric";
      control.style.textAlign = "center";
      control.addEventListener("keydown", (e) => {
        if (e.isComposing || (e.key !== "Enter" && e.key !== "Escape")) return;
        if (e.key === "Enter") {
          e.preventDefault();
          dispatchKeyCode(KEY_ENTER, 0);
        }
        control.blur();
      });
    }
    const caret = () => enc.encode(control.value.slice(0,
      control.selectionDirection === "backward" ? control.selectionStart : control.selectionEnd)).length;
    const focus = () => {
      if (document.activeElement === control && !dialog.open) {
        ex.studio_edit_focus(handle, kind, index, caret());
        syncCompletion();
      }
    };
    control.addEventListener("focus", focus);
    control.addEventListener("selectionchange", focus);
    control.addEventListener("blur", () => {
      if (!dialog.open && box.isConnected) {
        ex.studio_edit_focus(handle, 0, 0, 0);
        syncCompletion();
      }
    });
    control.addEventListener("input", () => {
      const ok = withText(control.value, (p, len) => ex.studio_edit_value(handle, kind, index, caret(), p, len));
      if (!ok) writeBytes(ex.studio_set_error, "Could not apply edit");
      render(EV_TICK, 0, 0, 0);
      drainActions();
    });
    box.append(control);
    if (edit.front) box.append(edit.front);
    document.body.append(box);
    return edit;
  }

  // Text boxes sit above the canvas, so cut out the part a menu or tooltip covers.
  function cutOut({x, y, w, h}, cover) {
    if (!cover) return "";
    const left = Math.max(cover[0] - x, 0), top = Math.max(cover[1] - y, 0);
    const right = Math.min(cover[0] + cover[2] - x, w), bottom = Math.min(cover[1] + cover[3] - y, h);
    if (left >= right || top >= bottom) return "";
    return `path(evenodd, "M0 0H${w}V${h}H0ZM${left} ${top}H${right}V${bottom}H${left}Z")`;
  }

  function syncEditors() {
    const cover = ex.studio_covered_rect(handle, editPtr, 4)
      ? Array.from(new Float32Array(ex.memory.buffer, editPtr, 4)) : null;
    const n = ex.studio_edit_fields(handle, editPtr, editCap);
    if (!n) return;
    const visible = JSON.parse(dec.decode(new Uint8Array(ex.memory.buffer, editPtr, n)));
    const keep = new Set();
    for (const field of visible) {
      const key = `${field.key}:${field.kind}:${field.index}`;
      keep.add(key);
      const created = !editors.has(key);
      if (created) editors.set(key, createEditor(field));
      const edit = editors.get(key);
      const {box, control} = edit;
      const {x,y,w,h} = field;
      Object.assign(box.style, {left:`${x}px`, top:`${y}px`, width:`${w}px`, height:`${h}px`, clipPath:cutOut(field, cover)});
      if (field.kind === 7) continue;
      const previousValue = control.value;
      if (control.value !== field.value) control.value = field.value;
      paintEditor(edit);
      if (field.kind === 1) {
        syncMarks(edit, field.marks || []);
        const desiredByte = Number(field.caret) || 0;
        const caretIndex = utf8ByteToJsIndex(control.value, desiredByte);
        if (created && !dialog.open && ex.studio_focus_state(handle) === 1) {
          control.focus({preventScroll: true});
          try { control.setSelectionRange(caretIndex, caretIndex); } catch {}
          if (ex.studio_edit_focus) ex.studio_edit_focus(handle, 1, 0, desiredByte);
        } else if (previousValue !== control.value && document.activeElement === control) {
          try { control.setSelectionRange(caretIndex, caretIndex); } catch {}
          if (ex.studio_edit_focus) ex.studio_edit_focus(handle, 1, 0, desiredByte);
        }
      }
    }
    for (const [key, edit] of editors) {
      if (keep.has(key)) continue;
      edit.box.remove();
      editors.delete(key);
    }
  }

  function dispatchKeyCode(code, mods) {
    if (!ex.studio_key_event) return;
    ex.studio_key_event(handle, code, mods);
    render(EV_TICK, 0, 0, 0);
    drainActions();
  }

  function handleKeyDown(e) {
    if (dialog.open || e.target === opener || e.isComposing) return;
    const mods = (e.metaKey ? 1 : 0) | (e.shiftKey ? 2 : 0) | (e.altKey ? 4 : 0) | (e.ctrlKey ? 8 : 0);
    const cmdOrCtrl = e.metaKey || e.ctrlKey;
    // Option+N can report "Dead" on macOS, so use the physical key there.
    if (e.altKey && !e.shiftKey && (macShortcuts
      ? e.metaKey && !e.ctrlKey && e.code === "KeyN"
      : e.ctrlKey && !e.metaKey && !e.getModifierState("AltGraph") && e.key.toLowerCase() === "n")) {
      e.preventDefault();
      if (!e.repeat) dispatchKeyCode(KEY_NEW_QUERY_SHORTCUT, mods);
      return;
    }
    if (cmdOrCtrl && e.key === "Enter") {
      e.preventDefault();
      dispatchKeyCode(KEY_RUN_SHORTCUT, mods);
      return;
    }
    if (cmdOrCtrl && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "b" && vw >= 640) {
      e.preventDefault();
      dispatchKeyCode(KEY_SIDEBAR_SHORTCUT, mods);
      return;
    }
    if (cmdOrCtrl && (e.key === "s" || e.key === "S")) {
      e.preventDefault();
      dispatchKeyCode(KEY_SAVE_SHORTCUT, mods);
      return;
    }
    const sqlEdit = focusedSqlEdit();
    if (sqlEdit && e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey &&
        (e.code === "Space" || e.key === " ")) {
      e.preventDefault();
      if (!e.repeat) {
        if (ex.studio_completion_invoke) ex.studio_completion_invoke(handle);
        render(EV_TICK, 0, 0, 0);
        drainActions();
      }
      return;
    }
    if (completionOpen && sqlEdit && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const navKey = e.key === "ArrowDown" ? KEY_DOWN
        : e.key === "ArrowUp" ? KEY_UP
        : e.key === "PageDown" ? KEY_PAGE_DOWN
        : e.key === "PageUp" ? KEY_PAGE_UP
        : 0;
      if (navKey && !e.shiftKey) {
        e.preventDefault();
        dispatchKeyCode(navKey, mods);
        return;
      }
      if (!e.shiftKey && e.key === "Enter") {
        e.preventDefault();
        dispatchKeyCode(KEY_ENTER, mods);
        return;
      }
      if (!e.shiftKey && e.key === "Tab") {
        e.preventDefault();
        dispatchKeyCode(KEY_TAB, mods);
        return;
      }
      if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End" || e.shiftKey) {
        if (ex.studio_completion_dismiss) ex.studio_completion_dismiss(handle);
        render(EV_TICK, 0, 0, 0);
        return;
      }
    }
    if (e.key === "Escape") {
      if (completionOpen) e.preventDefault();
      dispatchKeyCode(KEY_ESCAPE, mods);
    }
  }

  window.addEventListener("keydown", handleKeyDown);

  opener.addEventListener("click", () => {
    dialogCommand(1);
    render(EV_TICK, 0, 0, 0);
    drainActions();
  });

  const dismissDialog = () => {
    dialogCommand(2);
    render(EV_TICK, 0, 0, 0);
    drainActions();
  };
  cancelBtn.addEventListener("click", dismissDialog);
  closeX.addEventListener("click", dismissDialog);
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (!cancelBtn.disabled) dismissDialog();
  });

  engPgBtn.addEventListener("click", () => {
    dialogCommand(4, 0);
    render(EV_TICK, 0, 0, 0);
  });
  engChBtn.addEventListener("click", () => {
    dialogCommand(4, 1);
    render(EV_TICK, 0, 0, 0);
  });

  fields.forEach((field, index) => {
    field.addEventListener("input", () => {
      dialogCommand(3, index, field.value);
      render(EV_TICK, 0, 0, 0);
    });
  });

  saveServiceCheck.addEventListener("change", () => {
    dialogCommand(5, saveServiceCheck.checked ? 1 : 0);
    render(EV_TICK, 0, 0, 0);
  });

  testBtn.addEventListener("click", () => {
    if (tokenInput.value.trim()) setAccessToken(tokenInput.value.trim());
    dialogCommand(10);
    render(EV_TICK, 0, 0, 0);
    drainActions();
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (tokenInput.value.trim()) setAccessToken(tokenInput.value.trim());
    dialogCommand(6);
    render(EV_TICK, 0, 0, 0);
    drainActions();
  });

  servicesListEl.addEventListener("click", (event) => {
    const targetEl = event.target;
    if (!(targetEl instanceof HTMLElement)) return;
    const connBtn = targetEl.closest("button[data-connect-service]");
    if (connBtn) {
      if (tokenInput.value.trim()) setAccessToken(tokenInput.value.trim());
      dialogCommand(8, 0, connBtn.dataset.connectService || "");
      render(EV_TICK, 0, 0, 0);
      drainActions();
      return;
    }
    const delBtn = targetEl.closest("button[data-delete-service]");
    if (delBtn) {
      if (tokenInput.value.trim()) setAccessToken(tokenInput.value.trim());
      dialogCommand(9, 0, delBtn.dataset.deleteService || "");
      render(EV_TICK, 0, 0, 0);
      drainActions();
    }
  });

  const pt16 = (v) => Math.round(v * 16);
  let touchDrag = null;
  canvas.addEventListener("pointerdown", (e) => {
    if (e.button === 2) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (e.pointerType === "touch") {
      touchDrag = { id: e.pointerId, startX: x, startY: y, lastX: x, lastY: y, scrolled: false };
    }
    // Keeps a drag, such as the results scrollbar, going when the pointer leaves the canvas.
    try { canvas.setPointerCapture(e.pointerId); } catch {}
    const mods = e.shiftKey ? 2 : 0;
    render(EV_MOVE, mods, pt16(x), pt16(y));
    render(EV_DOWN, mods, pt16(x), pt16(y));
  });
  canvas.addEventListener("pointermove", (e) => {
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (touchDrag && e.pointerId === touchDrag.id) {
      const dx = x - touchDrag.lastX;
      const dy = y - touchDrag.lastY;
      touchDrag.lastX = x;
      touchDrag.lastY = y;
      if (!touchDrag.scrolled && Math.hypot(x - touchDrag.startX, y - touchDrag.startY) > 8) {
        touchDrag.scrolled = true;
      }
      if (touchDrag.scrolled) {
        render(EV_SCROLL, 0, pt16(dx), pt16(dy));
        return;
      }
    }
    render(EV_MOVE, 0, pt16(x), pt16(y));
  });
  // A press on a text box never reaches the canvas, so pass it on when it should close a menu.
  document.addEventListener("pointerdown", (e) => {
    if (dialog.open || !e.target.closest?.(".edit-box") || ex.studio_covered_rect(handle, editPtr, 4) !== 2) return;
    const rect = canvas.getBoundingClientRect();
    const x = pt16(e.clientX - rect.left), y = pt16(e.clientY - rect.top);
    render(EV_MOVE, 0, x, y);
    render(EV_DOWN, 0, x, y);
    render(EV_UP, 0, x, y);
  }, true);
  canvas.addEventListener("pointerup", (e) => {
    if (e.button === 2) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const wasScroll = touchDrag && e.pointerId === touchDrag.id && touchDrag.scrolled;
    if (touchDrag && e.pointerId === touchDrag.id) touchDrag = null;
    if (wasScroll) {
      render(EV_UP, 0, pt16(-100), pt16(-100));
    } else {
      render(EV_UP, e.shiftKey ? 2 : 0, pt16(x), pt16(y));
      drainActions();
    }
  });
  canvas.addEventListener("contextmenu", (e) => {
    if (dialog.open) return;
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const x = pt16(e.clientX - rect.left);
    const y = pt16(e.clientY - rect.top);
    const rightMods = 1 << 16;
    render(EV_MOVE, 0, x, y);
    render(EV_DOWN, rightMods, x, y);
    render(EV_UP, rightMods, x, y);
    drainActions();
  });
  canvas.addEventListener("pointercancel", () => {
    touchDrag = null;
    render(EV_UP, 0, pt16(-100), pt16(-100));
  });
  canvas.addEventListener("pointerleave", (e) => {
    if (!e.buttons) render(EV_MOVE, 0, pt16(-100), pt16(-100));
  });
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    render(EV_MOVE, 0, pt16(e.clientX - rect.left), pt16(e.clientY - rect.top));
    render(EV_SCROLL, 0, pt16(-e.deltaX), pt16(-e.deltaY));
  }, { passive: false });

  const handleResize = () => {
    const [nw, nh] = measureViewport();
    if (nw === vw && nh === vh) return;
    vw = nw;
    vh = nh;
    canvas.width = Math.round(vw * dpr());
    canvas.height = Math.round(vh * dpr());
    render(EV_RESIZE, 0, pt16(vw), pt16(vh));
  };
  window.addEventListener("resize", handleResize);
  if (window.visualViewport) window.visualViewport.addEventListener("resize", handleResize);

  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      render(EV_TICK, 0, 0, 0);
    }).catch(() => {});
  }

  render(EV_TICK, 0, 0, 0);
  await drainActions();
}

boot().catch((err) => { console.error("Bloodhouse Studio boot failed:", err); });
