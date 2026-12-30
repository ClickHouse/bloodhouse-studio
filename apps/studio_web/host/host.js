// Thin WebGPU (with WebGL2 fallback) GPU draw-list host for BloodBaas Studio WASM.
// Zero UI frameworks; the GPU canvas remains the main Studio surface.
// All layout, hit-testing, SQL syntax highlighting, and state run inside studio.wasm (100% Blood).

const EV_TICK = 1;
const EV_RESIZE = 2;
const EV_MOVE = 3;
const EV_DOWN = 4;
const EV_UP = 5;
const EV_SCROLL = 6;

const KEY_ESCAPE = 11;
const KEY_RUN_SHORTCUT = 12;
const KEY_SAVE_SHORTCUT = 13;
const KEY_SIDEBAR_SHORTCUT = 15;
const KEY_NEW_QUERY_SHORTCUT = 16;

const MAX_QUADS = 8192;
const MAX_RUNS = 8192;
const MAX_TEXT = 262144;
const ACTION_CAP = 1024 * 1024;
const CONNECTION_TIMEOUT_MS = 10000;
const QUAD_F32_FLOATS = 20;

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

function unpackBloodQuads(memBuf, ptr, count, stride) {
  const dv = new DataView(memBuf, ptr, count * stride);
  const out = new Float32Array(count * QUAD_F32_FLOATS);
  for (let i = 0; i < count; i++) {
    const b = i * stride;
    const o = i * QUAD_F32_FLOATS;
    out[o + 0] = dv.getFloat32(b + 0, true);
    out[o + 1] = dv.getFloat32(b + 4, true);
    out[o + 2] = dv.getFloat32(b + 8, true);
    out[o + 3] = dv.getFloat32(b + 12, true);
    out[o + 4] = dv.getFloat32(b + 16, true);
    out[o + 5] = dv.getFloat32(b + 20, true);
    out[o + 6] = dv.getFloat32(b + 24, true);
    out[o + 7] = dv.getFloat32(b + 28, true);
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
  return out;
}

function rasterizeTextLayer(offscreen, ctx, memBuf, runsPtr, runCount, runStride, textPtr, textBytes, vw, vh, dpr) {
  const pw = Math.max(1, Math.round(vw * dpr));
  const ph = Math.max(1, Math.round(vh * dpr));
  if (offscreen.width !== pw || offscreen.height !== ph) {
    offscreen.width = pw;
    offscreen.height = ph;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, vw, vh);
  if (runCount === 0 || textBytes === 0) return;

  const dv = new DataView(memBuf, runsPtr, runCount * runStride);
  const txtSlice = new Uint8Array(memBuf, textPtr, textBytes);
  const snapScale = dpr > 0 ? dpr : 1;
  const capMetricsCache = new Map();
  ctx.textBaseline = "top";
  for (let i = 0; i < runCount; i++) {
    const b = i * runStride;
    const shiftX = dv.getFloat32(b + 48, true) || 0;
    const shiftY = dv.getFloat32(b + 52, true) || 0;
    const x = dv.getFloat32(b + 0, true) + shiftX;
    const y = dv.getFloat32(b + 4, true) + shiftY;
    const w = dv.getFloat32(b + 8, true);
    const h = dv.getFloat32(b + 12, true);
    const cx = dv.getFloat32(b + 16, true);
    const cy = dv.getFloat32(b + 20, true);
    const cw = dv.getFloat32(b + 24, true);
    const ch = dv.getFloat32(b + 28, true);
    const byteOff = dv.getUint32(b + 32, true);
    const byteLen = dv.getUint32(b + 36, true);
    const sizePt = Math.max(9, dv.getUint16(b + 40, true) / 16.0);
    const face = dv.getUint8(b + 42);
    const align = dv.getUint8(b + 43) & 3;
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
  }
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
      if (d > 0.5) { discard; }
      let bw = in.radius_bw.y;
      var col = in.fill;
      if (bw > 0.0 && d > -bw && in.border.a > 0.0) {
        col = in.border;
      }
      let aa = clamp(0.5 - d, 0.0, 1.0);
      return vec4<f32>(col.rgb * (col.a * aa), col.a * aa);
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
  const quadBuf = device.createBuffer({ size: MAX_QUADS * QUAD_F32_FLOATS * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
  const uniformBG = device.createBindGroup({
    layout: quadPipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer: uniformBuf } }],
  });
  const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
  let textTex = null;
  let textBG = null;

  return {
    name: "webgpu",
    draw(quadData, quadCount, textCanvas, vw, vh) {
      device.queue.writeBuffer(uniformBuf, 0, new Float32Array([vw, vh, 0, 0]));
      if (quadCount > 0) device.queue.writeBuffer(quadBuf, 0, quadData);
      if (!textTex || textTex.width !== textCanvas.width || textTex.height !== textCanvas.height) {
        if (textTex) textTex.destroy();
        textTex = device.createTexture({
          size: [textCanvas.width, textCanvas.height],
          format: "rgba8unorm",
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
        });
        textBG = device.createBindGroup({
          layout: textPipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: sampler },
            { binding: 1, resource: textTex.createView() },
          ],
        });
      }
      // Match the premultiplied blend factors so antialiased glyph edges stay thin.
      device.queue.copyExternalImageToTexture({ source: textCanvas }, { texture: textTex, premultipliedAlpha: true }, [textCanvas.width, textCanvas.height]);
      const encCmd = device.createCommandEncoder();
      const pass = encCmd.beginRenderPass({
        colorAttachments: [{
          view: context.getCurrentTexture().createView(),
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: 0.078, g: 0.078, b: 0.078, a: 1.0 },
        }],
      });
      if (quadCount > 0) {
        pass.setPipeline(quadPipeline);
        pass.setBindGroup(0, uniformBG);
        pass.setVertexBuffer(0, quadBuf);
        pass.draw(6, quadCount, 0, 0);
      }
      pass.setPipeline(textPipeline);
      pass.setBindGroup(0, textBG);
      pass.draw(6, 1, 0, 0);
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
      if (v_clip.z > 0.0 && v_clip.w > 0.0) {
        if (v_world.x < v_clip.x || v_world.y < v_clip.y ||
            v_world.x > v_clip.x + v_clip.z || v_world.y > v_clip.y + v_clip.w) discard;
      }
      vec2 halfSz = v_size * 0.5;
      float r = min(v_rbw.x, min(halfSz.x, halfSz.y));
      vec2 p = abs(v_local - halfSz) - (halfSz - vec2(r));
      float d = length(max(p, vec2(0.0))) + min(max(p.x, p.y), 0.0) - r;
      if (d > 0.5) discard;
      vec4 col = (v_rbw.y > 0.0 && d > -v_rbw.y && v_border.a > 0.0) ? v_border : v_fill;
      float aa = clamp(0.5 - d, 0.0, 1.0);
      outColor = vec4(col.rgb * (col.a * aa), col.a * aa);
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
  return {
    name: "webgl2",
    draw(quadData, quadCount, textCanvas, vw, vh) {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.clearColor(0.078, 0.078, 0.078, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      if (quadCount > 0) {
        gl.useProgram(quadProg);
        gl.uniform2f(uViewport, vw, vh);
        gl.bindVertexArray(quadVao);
        gl.bindBuffer(gl.ARRAY_BUFFER, quadVbo);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, quadData);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, quadCount);
      }
      gl.useProgram(textProg);
      gl.bindVertexArray(textVao);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, textTex);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, textCanvas);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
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
  const textPtr = alloc(MAX_TEXT);
  const actionPtr = alloc(ACTION_CAP);
  const dialogPtr = alloc(ACTION_CAP);
  const editCap = 1024 * 1024;
  const editPtr = alloc(editCap);
  const editors = new Map();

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
  const recentKey = "bloodbaas.studio.lastService.v1";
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
    fields[2].placeholder = isPg ? "bloodbaas" : "default";
    fields[4].placeholder = isPg ? "bloodbaas" : "default";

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
      const r = await timedFetch("/api/v1/schema", { headers: authHeaders() });
      if (r.ok) writeBytes(ex.studio_ingest_schema, await r.text());
    } catch {}
  }

  async function writeClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {}
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.left = "-9999px";
      ta.style.top = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }

  function engineVariant(slug) {
    return slug === "postgres" ? "Postgres" : (slug === "clickhouse" ? "ClickHouse" : null);
  }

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
              writeBytes(ex.studio_set_error, "Could not reach BloodBaas server.");
            }
          } else if (act.kind === "load_services") {
            await refreshServices();
          } else if (act.kind === "load_schema") {
            await refreshSchema();
          } else if (act.kind === "open_connection_dialog") {
            syncDialog();
          } else if (act.kind === "load_all") {
            const [qRes, sRes] = await Promise.all([
              fetch("/api/v1/queries", { headers: authHeaders() }),
              fetch("/api/v1/schema", { headers: authHeaders() }),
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
                  accessToken = "";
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
          } else if (act.kind === "run") {
            const pairs = Array.isArray(act.param_pairs) && act.param_pairs.length > 0
              ? act.param_pairs
              : (act.param_name ? [{ name: act.param_name, value: act.param_value }] : []);
            const query = pairs
              .filter((p) => p && p.name)
              .map((p) => `${encodeURIComponent(p.name)}=${encodeURIComponent(p.value ?? "")}`)
              .join("&");
            const qs = query ? `?${query}` : "";
            const t0 = performance.now();
            const r = await fetch(`/q/${encodeURIComponent(act.engine)}/${encodeURIComponent(act.name)}${qs}`, {
              headers: authHeaders(),
              redirect: "error",
            });
            const body = await r.text();
            const ms = Math.max(0, Math.round(performance.now() - t0));
            if (r.ok) {
              if (ex.studio_set_exec_ms) ex.studio_set_exec_ms(handle, BigInt(ms));
              writeBytes(ex.studio_ingest_result, body);
            } else {
              writeBytes(ex.studio_set_error, `HTTP ${r.status}: ${body}`);
            }
          } else if (act.kind === "run_sql") {
            const values = act.param_pairs || [];
            const params = values.map(({ name, value }) => ({
              name,
              ty: /^-?\d+$/.test(value) ? "Int64" : "Text",
              required: true,
            }));
            const t0 = performance.now();
            const r = await fetch("/api/v1/queries/execute", {
              method: "POST",
              headers: authHeaders({ "Content-Type": "application/json" }),
              redirect: "error",
              body: JSON.stringify({
                sql: act.sql,
                params,
                values,
                expected_epoch: act.expected_epoch,
                connection_id: act.connection_id,
              }),
            });
            const ms = Math.max(0, Math.round(performance.now() - t0));
            if (r.ok) {
              const body = await r.text();
              if (ex.studio_set_exec_ms) ex.studio_set_exec_ms(handle, BigInt(ms));
              writeBytes(ex.studio_ingest_result, body);
              if (/^\s*(CREATE|DROP|ALTER|TRUNCATE|RENAME)\b/i.test(act.sql || "")) {
                await refreshSchema();
              }
            } else if (r.status === 401) {
              writeBytes(ex.studio_set_error, "Enter a valid BloodBaas access token in Connect / Services.");
            } else if (r.status === 409) {
              writeBytes(ex.studio_set_error, "Active connection changed. Refresh or re-select your Service.");
            } else {
              writeBytes(ex.studio_set_error, await readErrorMessage(r, "SQL execution failed"));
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
          } else if (act.kind === "copy" || act.kind === "copy_result_json") {
            const text = act.kind === "copy_result_json"
              ? document.getElementById("result-json")?.value : act.copy_text;
            const ok = text && await writeClipboard(text);
            if (!ok) writeBytes(ex.studio_set_error, "Clipboard copy blocked by browser");
          }
        } catch (err) {
          if (["connect", "connect_service", "save_service_and_connect", "delete_service"].includes(act.kind)) {
            act.password = "";
            fields[3].value = "";
            if (err.status === 401 || err.status === 403) {
              accessToken = "";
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

    const quadData = copiedQ > 0 ? unpackBloodQuads(ex.memory.buffer, quadsPtr, copiedQ, quadStride) : new Float32Array(0);
    rasterizeTextLayer(textCanvas, textCtx, ex.memory.buffer, runsPtr, copiedR, runStride, textPtr, copiedT, vw, vh, dpr());
    renderer.draw(quadData, copiedQ, textCanvas, vw, vh);
    const focusCode = ex.studio_focus_state ? (ex.studio_focus_state(handle) >>> 0) : 0;
    const cursorCode = ex.studio_cursor_code ? (ex.studio_cursor_code(handle) >>> 0) : (focusCode === 1 ? 2 : 0);
    const cursorStyle = cursorCode === 1 ? "pointer" : cursorCode === 2 ? "text" : "default";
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
    syncDialog();
    window.__bloodbaas = {
      renderer: renderer.name,
      viewport: `${vw}x${vh}`,
      layout: canvas.dataset.layout,
      focus: focusCode,
      cursor: cursorStyle,
      quads: copiedQ,
      runs: copiedR,
      textBytes: copiedT,
      wasmBytes: wasmBytes.byteLength,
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

  function readResultJson() {
    const n = ex.studio_result_json(handle, editPtr, editCap) >>> 0;
    if (n <= editCap) return dec.decode(new Uint8Array(ex.memory.buffer, editPtr, n));
    const p = alloc(n);
    try {
      ex.studio_result_json(handle, p, n);
      return dec.decode(new Uint8Array(ex.memory.buffer, p, n));
    } finally { ex.blood_free(p, n); }
  }

  function createEditor(field) {
    const {kind, index} = field;
    const box = document.createElement("div");
    box.className = "edit-box";
    box.dataset.kind = kind;
    const control = document.createElement(kind === 1 || kind === 7 ? "textarea" : "input");
    const edit = { box, control, kind, index };
    if (kind === 7) {
      control.id = "result-json";
      control.setAttribute("aria-label", "Query results as JSON");
      control.readOnly = true;
      control.spellcheck = false;
      control.value = readResultJson();
      box.append(control);
      document.body.append(box);
      return edit;
    }
    const labels = {1:"SQL editor", 2:"Query name", 3:`Parameter ${field.name || index + 1}`, 5:"Search resources", 6:"Search results"};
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
      for (const layer of [edit.lines, edit.colors]) {
        layer.setAttribute("aria-hidden", "true");
        box.append(layer);
      }
      edit.scroll = () => {
        edit.lines.scrollTop = edit.colors.scrollTop = control.scrollTop;
        edit.colors.scrollLeft = control.scrollLeft;
      };
      control.addEventListener("scroll", edit.scroll);
    } else if (kind === 3 && field.name) {
      const label = document.createElement("span");
      label.className = "param-name";
      label.textContent = `:${field.name} =`;
      box.append(label);
    } else if (kind >= 5) {
      control.type = "search";
      control.placeholder = labels[kind];
    }
    const caret = () => enc.encode(control.value.slice(0,
      control.selectionDirection === "backward" ? control.selectionStart : control.selectionEnd)).length;
    const focus = () => {
      if (document.activeElement === control && !dialog.open)
        ex.studio_edit_focus(handle, kind, index, caret());
    };
    control.addEventListener("focus", focus);
    control.addEventListener("selectionchange", focus);
    control.addEventListener("blur", () => {
      if (!dialog.open && box.isConnected) ex.studio_edit_focus(handle, 0, 0, 0);
    });
    control.addEventListener("input", () => {
      const ok = withText(control.value, (p, len) => ex.studio_edit_value(handle, kind, index, caret(), p, len));
      if (!ok) writeBytes(ex.studio_set_error, "Could not apply edit");
      render(EV_TICK, 0, 0, 0);
      drainActions();
    });
    box.append(control);
    document.body.append(box);
    return edit;
  }

  function syncEditors() {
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
      Object.assign(box.style, {left:`${x}px`, top:`${y}px`, width:`${w}px`, height:`${h}px`});
      if (field.kind === 7) continue;
      if (control.value !== field.value) control.value = field.value;
      paintEditor(edit);
      if (created && field.kind === 1 && !dialog.open && ex.studio_focus_state(handle) === 1) {
        control.focus({preventScroll: true});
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
    if (e.key === "Escape") dispatchKeyCode(KEY_ESCAPE, mods);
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
    if (tokenInput.value.trim()) accessToken = tokenInput.value.trim();
    dialogCommand(10);
    render(EV_TICK, 0, 0, 0);
    drainActions();
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (tokenInput.value.trim()) accessToken = tokenInput.value.trim();
    dialogCommand(6);
    render(EV_TICK, 0, 0, 0);
    drainActions();
  });

  servicesListEl.addEventListener("click", (event) => {
    const targetEl = event.target;
    if (!(targetEl instanceof HTMLElement)) return;
    const connBtn = targetEl.closest("button[data-connect-service]");
    if (connBtn) {
      if (tokenInput.value.trim()) accessToken = tokenInput.value.trim();
      dialogCommand(8, 0, connBtn.dataset.connectService || "");
      render(EV_TICK, 0, 0, 0);
      drainActions();
      return;
    }
    const delBtn = targetEl.closest("button[data-delete-service]");
    if (delBtn) {
      if (tokenInput.value.trim()) accessToken = tokenInput.value.trim();
      dialogCommand(9, 0, delBtn.dataset.deleteService || "");
      render(EV_TICK, 0, 0, 0);
      drainActions();
    }
  });

  const pt16 = (v) => Math.round(v * 16);
  let touchDrag = null;
  canvas.addEventListener("pointerdown", (e) => {
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (e.pointerType === "touch") {
      touchDrag = { id: e.pointerId, startX: x, startY: y, lastX: x, lastY: y, scrolled: false };
      try { canvas.setPointerCapture(e.pointerId); } catch {}
    }
    render(EV_MOVE, 0, pt16(x), pt16(y));
    render(EV_DOWN, 0, pt16(x), pt16(y));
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
  canvas.addEventListener("pointerup", (e) => {
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const wasScroll = touchDrag && e.pointerId === touchDrag.id && touchDrag.scrolled;
    if (touchDrag && e.pointerId === touchDrag.id) touchDrag = null;
    if (wasScroll) {
      render(EV_UP, 0, pt16(-100), pt16(-100));
    } else {
      render(EV_UP, 0, pt16(x), pt16(y));
      drainActions();
    }
  });
  canvas.addEventListener("pointercancel", () => { touchDrag = null; });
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

boot().catch((err) => { console.error("BloodBaas Studio boot failed:", err); });
