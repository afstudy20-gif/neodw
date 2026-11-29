/**
 * Multi-layer WebGL2 PBR + SSAO + Directional Shadow Map + Per-Layer Section
 * Plane renderer for KaloLumen-style anatomical surface visualization.
 *
 * Zero external 3D library dependencies: runs directly on WebGL2 core features
 * (`RGBA8` + `DEPTH_COMPONENT24` + `Uint32Array` indices).
 */
import type { IndexedMesh } from '../core/isoSurface';
import { clampSunAngles, sunAnglesToLightPosition } from '../core/volumeAppearance';
import {
  FULLSCREEN_VS,
  GBUFFER_FS,
  GBUFFER_VS,
  PBR_FS,
  PBR_VS,
  SHADOW_FS,
  SHADOW_VS,
  SSAO_BLUR_FS,
  SSAO_FS,
} from './lumenShaders';
import {
  m4Identity,
  m4Invert,
  m4LookAt,
  m4Multiply,
  m4Ortho,
  m4Perspective,
  m4RotateAxis,
  m4Translate,
  resolveLayerClipPlanes,
  transformDirByMat4Transpose,
  type LumenLayerConfig,
  type LumenLayerId,
  type Mat4,
  type SectionPlaneSlot,
} from './lumenTypes';

interface LayerGPU {
  vao: WebGLVertexArrayObject;
  posBuf: WebGLBuffer;
  normBuf: WebGLBuffer;
  idxBuf: WebGLBuffer;
  indexCount: number;
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
}

interface ProgramBundle {
  prog: WebGLProgram;
  uniforms: Record<string, WebGLUniformLocation | null>;
}

export type CameraOrientationPreset =
  | 'anterior'
  | 'posterior'
  | 'lao30'
  | 'rao30'
  | 'left'
  | 'right'
  | 'superior'
  | 'inferior';

export interface LumenStudioOptions {
  aoStrength: number;
  shadowStrength: number;
  bgColor: [number, number, number];
}

const SHADOW_SIZE = 1536;

function compileProgram(
  gl: WebGL2RenderingContext,
  vsSrc: string,
  fsSrc: string,
  uniformNames: string[],
): ProgramBundle | null {
  const compile = (type: number, src: string): WebGLShader | null => {
    const s = gl.createShader(type);
    if (!s) return null;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      console.error('[Lumen3D] Shader compile error:', gl.getShaderInfoLog(s));
      gl.deleteShader(s);
      return null;
    }
    return s;
  };

  const vs = compile(gl.VERTEX_SHADER, vsSrc);
  const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
  if (!vs || !fs) return null;

  const prog = gl.createProgram();
  if (!prog) return null;
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    console.error('[Lumen3D] Program link error:', gl.getProgramInfoLog(prog));
    gl.deleteProgram(prog);
    return null;
  }

  const uniforms: Record<string, WebGLUniformLocation | null> = {};
  for (const name of uniformNames) {
    uniforms[name] = gl.getUniformLocation(prog, name);
  }
  return { prog, uniforms };
}

function createTexture(
  gl: WebGL2RenderingContext,
  width: number,
  height: number,
  internalFormat: number,
  format: number,
  type: number,
  filter: number,
): WebGLTexture {
  const tex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, width, height, 0, format, type, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return tex;
}

/** Build standard DICOM LPS view rotation matrix for anatomical orientation presets. */
export function orientationPresetMatrix(preset: CameraOrientationPreset): Mat4 {
  // Look at origin from the specified anatomical direction
  let eye: [number, number, number];
  let up: [number, number, number] = [0, 0, 1];
  switch (preset) {
    case 'anterior':  eye = [0, -1, 0]; break;
    case 'posterior': eye = [0, 1, 0]; break;
    case 'lao30':     eye = [Math.sin(Math.PI / 6), -Math.cos(Math.PI / 6), 0]; break;
    case 'rao30':     eye = [-Math.sin(Math.PI / 6), -Math.cos(Math.PI / 6), 0]; break;
    case 'left':      eye = [1, 0, 0]; break;
    case 'right':     eye = [-1, 0, 0]; break;
    case 'superior':  eye = [0, 0, 1]; up = [0, -1, 0]; break;
    case 'inferior':  eye = [0, 0, -1]; up = [0, 1, 0]; break;
  }
  const m = m4LookAt(eye, [0, 0, 0], up);
  // Zero out translation to keep pure 3×3 rotation
  m[12] = 0; m[13] = 0; m[14] = 0;
  return m;
}

export class LumenWebGL2Renderer {
  private canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext;

  private shadowProg: ProgramBundle;
  private gbufProg: ProgramBundle;
  private ssaoProg: ProgramBundle;
  private blurProg: ProgramBundle;
  private pbrProg: ProgramBundle;
  private emptyVao: WebGLVertexArrayObject;

  // Framebuffers & textures
  private shadowFbo: WebGLFramebuffer;
  private shadowDepthTex: WebGLTexture;
  private gbufFbo: WebGLFramebuffer;
  private gbufNormalTex: WebGLTexture;
  private gbufDepthTex: WebGLTexture;
  private ssaoFbo: WebGLFramebuffer;
  private ssaoTex: WebGLTexture;
  private blurFbo: WebGLFramebuffer;
  private blurTex: WebGLTexture;
  private fboW = 0;
  private fboH = 0;
  private ssaoW = 0;
  private ssaoH = 0;

  // Scene state
  private gpuLayers = new Map<LumenLayerId, LayerGPU>();
  private layerConfigs: LumenLayerConfig[] = [];
  private sectionPlanes: SectionPlaneSlot[] = [];
  private center: [number, number, number] = [0, 0, 0];
  private radius = 120;
  private hasBounds = false;

  // Camera state (pure rotation matrix = zero gimbal lock)
  private rotMat: Mat4 = orientationPresetMatrix('anterior');
  private zoom = 1.0;
  private panX = 0;
  private panY = 0;

  // Lighting & studio state (KaloLumen neutral dark-gray studio backdrop)
  private sunEl = 24;
  private sunAz = 34;
  private studio: LumenStudioOptions = {
    aoStrength: 1.55,
    shadowStrength: 0.58,
    bgColor: [0.23, 0.24, 0.27],
  };

  private disposed = false;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', {
      antialias: true,
      alpha: false,
      depth: true,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });
    if (!gl) {
      throw new Error('WebGL2 context unavailable on this browser/GPU');
    }
    this.gl = gl;

    const shadowProg = compileProgram(gl, SHADOW_VS, SHADOW_FS, [
      'uLightVP', 'uClipCount', 'uClipPlanes',
    ]);
    const gbufProg = compileProgram(gl, GBUFFER_VS, GBUFFER_FS, [
      'uMVP', 'uView', 'uClipCount', 'uClipPlanes',
    ]);
    const ssaoProg = compileProgram(gl, FULLSCREEN_VS, SSAO_FS, [
      'uNormalTex', 'uDepthTex', 'uProj', 'uInvProj', 'uResolution', 'uRadius', 'uBias',
    ]);
    const blurProg = compileProgram(gl, FULLSCREEN_VS, SSAO_BLUR_FS, [
      'uAoTex', 'uDepthTex', 'uTexelSize',
    ]);
    const pbrProg = compileProgram(gl, PBR_VS, PBR_FS, [
      'uMVP', 'uView', 'uLightVP', 'uClipCount', 'uClipPlanes',
      'uShadowMap', 'uAoTex', 'uViewportSize', 'uSunDirView',
      'uBaseColor', 'uRoughness', 'uWetness', 'uOpacity',
      'uAoStrength', 'uShadowStrength',
    ]);

    if (!shadowProg || !gbufProg || !ssaoProg || !blurProg || !pbrProg) {
      throw new Error('Failed to compile WebGL2 Lumen3D shader pipeline');
    }
    this.shadowProg = shadowProg;
    this.gbufProg = gbufProg;
    this.ssaoProg = ssaoProg;
    this.blurProg = blurProg;
    this.pbrProg = pbrProg;
    this.emptyVao = gl.createVertexArray()!;

    // Shadow depth-only FBO
    this.shadowFbo = gl.createFramebuffer()!;
    this.shadowDepthTex = createTexture(
      gl, SHADOW_SIZE, SHADOW_SIZE,
      gl.DEPTH_COMPONENT24, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, gl.NEAREST,
    );
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.shadowDepthTex, 0);
    gl.drawBuffers([gl.NONE]);
    gl.readBuffer(gl.NONE);

    // Allocate screen-sized FBO handles (sized on first resize / render)
    this.gbufFbo = gl.createFramebuffer()!;
    this.gbufNormalTex = gl.createTexture()!;
    this.gbufDepthTex = gl.createTexture()!;
    this.ssaoFbo = gl.createFramebuffer()!;
    this.ssaoTex = gl.createTexture()!;
    this.blurFbo = gl.createFramebuffer()!;
    this.blurTex = gl.createTexture()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    this.ensureFramebufferSizes(Math.max(2, canvas.clientWidth), Math.max(2, canvas.clientHeight));
  }

  private ensureFramebufferSizes(cssW: number, cssH: number) {
    const gl = this.gl;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(2, Math.round(cssW * dpr));
    const h = Math.max(2, Math.round(cssH * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    if (w === this.fboW && h === this.fboH) return;

    this.fboW = w;
    this.fboH = h;
    this.ssaoW = Math.max(2, Math.round(w * 0.75));
    this.ssaoH = Math.max(2, Math.round(h * 0.75));

    // G-Buffer (normal + depth)
    gl.bindTexture(gl.TEXTURE_2D, this.gbufNormalTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.bindTexture(gl.TEXTURE_2D, this.gbufDepthTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, w, h, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.gbufFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.gbufNormalTex, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.gbufDepthTex, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);

    // SSAO target (75% res for high-FPS smoothness)
    gl.bindTexture(gl.TEXTURE_2D, this.ssaoTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, this.ssaoW, this.ssaoH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.ssaoFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.ssaoTex, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);

    // Bilateral-blurred SSAO target
    gl.bindTexture(gl.TEXTURE_2D, this.blurTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, this.ssaoW, this.ssaoH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.blurFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.blurTex, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  public setSceneBounds(boundsMin: [number, number, number], boundsMax: [number, number, number]) {
    this.center = [
      (boundsMin[0] + boundsMax[0]) * 0.5,
      (boundsMin[1] + boundsMax[1]) * 0.5,
      (boundsMin[2] + boundsMax[2]) * 0.5,
    ];
    this.radius = Math.max(
      20,
      Math.hypot(
        boundsMax[0] - boundsMin[0],
        boundsMax[1] - boundsMin[1],
        boundsMax[2] - boundsMin[2],
      ) * 0.5,
    );
    this.hasBounds = true;
  }

  public getSceneCenter(): [number, number, number] {
    return [...this.center];
  }

  public getSceneRadius(): number {
    return this.radius;
  }

  public setLayerMesh(layerId: LumenLayerId, mesh: IndexedMesh | null) {
    if (this.disposed) return;
    const gl = this.gl;
    const prev = this.gpuLayers.get(layerId);
    if (prev) {
      gl.deleteBuffer(prev.posBuf);
      gl.deleteBuffer(prev.normBuf);
      gl.deleteBuffer(prev.idxBuf);
      gl.deleteVertexArray(prev.vao);
      this.gpuLayers.delete(layerId);
    }
    if (!mesh || mesh.triangleCount === 0) return;

    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);

    const posBuf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.positions, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);

    const normBuf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, normBuf);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.normals, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);

    const idxBuf = gl.createBuffer()!;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);

    gl.bindVertexArray(null);

    this.gpuLayers.set(layerId, {
      vao,
      posBuf,
      normBuf,
      idxBuf,
      indexCount: mesh.indices.length,
      boundsMin: [...mesh.boundsMin],
      boundsMax: [...mesh.boundsMax],
    });

    if (!this.hasBounds) {
      this.setSceneBounds(mesh.boundsMin, mesh.boundsMax);
    }
  }

  public setLayers(configs: LumenLayerConfig[]) {
    this.layerConfigs = configs;
  }

  public setSectionPlanes(planes: SectionPlaneSlot[]) {
    this.sectionPlanes = planes;
  }

  public setSunAngles(elevation: number, azimuth: number) {
    const c = clampSunAngles(elevation, azimuth);
    this.sunEl = c.elevation;
    this.sunAz = c.azimuth;
  }

  public getSunAngles(): { elevation: number; azimuth: number } {
    return { elevation: this.sunEl, azimuth: this.sunAz };
  }

  public setStudioOptions(opts: Partial<LumenStudioOptions>) {
    this.studio = { ...this.studio, ...opts };
  }

  public setOrientation(preset: CameraOrientationPreset) {
    this.rotMat = orientationPresetMatrix(preset);
    this.panX = 0;
    this.panY = 0;
    this.render();
  }

  public resetCamera() {
    this.rotMat = orientationPresetMatrix('anterior');
    this.zoom = 1.0;
    this.panX = 0;
    this.panY = 0;
    this.render();
  }

  public orbitBy(dxPx: number, dyPx: number) {
    const sensitivity = 0.0065;
    const rotY = m4RotateAxis([0, 1, 0], dxPx * sensitivity);
    const rotX = m4RotateAxis([1, 0, 0], dyPx * sensitivity);
    // Screen-space trackball: premultiply view rotation
    this.rotMat = m4Multiply(m4Multiply(rotX, rotY), this.rotMat);
    this.render();
  }

  public panBy(dxPx: number, dyPx: number) {
    const scale = (this.radius * 2.1) / (Math.max(200, this.canvas.clientHeight) * this.zoom);
    this.panX += dxPx * scale;
    this.panY -= dyPx * scale;
    this.render();
  }

  public zoomBy(factor: number) {
    this.zoom = Math.max(0.25, Math.min(8.0, this.zoom * factor));
    this.render();
  }

  public resize() {
    if (this.disposed) return;
    this.ensureFramebufferSizes(
      Math.max(2, this.canvas.clientWidth),
      Math.max(2, this.canvas.clientHeight),
    );
    this.render();
  }

  private uploadClipUniforms(prog: ProgramBundle, layerId: LumenLayerId) {
    const gl = this.gl;
    const eqs = resolveLayerClipPlanes(this.sectionPlanes, layerId, this.center);
    gl.uniform1i(prog.uniforms.uClipCount, eqs.length);
    if (eqs.length > 0) {
      const flat = new Float32Array(16);
      for (let i = 0; i < eqs.length; i++) {
        flat[i * 4] = eqs[i][0];
        flat[i * 4 + 1] = eqs[i][1];
        flat[i * 4 + 2] = eqs[i][2];
        flat[i * 4 + 3] = eqs[i][3];
      }
      gl.uniform4fv(prog.uniforms.uClipPlanes, flat);
    }
  }

  public render() {
    if (this.disposed) return;
    const gl = this.gl;
    this.ensureFramebufferSizes(
      Math.max(2, this.canvas.clientWidth),
      Math.max(2, this.canvas.clientHeight),
    );

    const w = this.fboW;
    const h = this.fboH;
    const aspect = w / Math.max(1, h);

    // Camera matrices (world -> view -> clip)
    const camDist = (this.radius * 2.55) / this.zoom;
    const near = Math.max(0.5, camDist - this.radius * 2.2);
    const far = camDist + this.radius * 2.8;
    const proj = m4Perspective((38 * Math.PI) / 180, aspect, near, far);
    const invProj = m4Invert(proj);

    const toOrigin = m4Translate(-this.center[0], -this.center[1], -this.center[2]);
    const viewTranslate = m4Translate(this.panX, this.panY, -camDist);
    const view = m4Multiply(viewTranslate, m4Multiply(this.rotMat, toOrigin));
    const mvp = m4Multiply(proj, view);

    // Directional camera-space sun transformed to world space for shadow map
    const sunDirView = sunAnglesToLightPosition(this.sunEl, this.sunAz);
    const sunDirWorld = transformDirByMat4Transpose(this.rotMat, sunDirView);
    const lightEye: [number, number, number] = [
      this.center[0] + sunDirWorld[0] * this.radius * 2.3,
      this.center[1] + sunDirWorld[1] * this.radius * 2.3,
      this.center[2] + sunDirWorld[2] * this.radius * 2.3,
    ];
    const lightView = m4LookAt(lightEye, this.center, [0, 0, 1]);
    const orthoR = this.radius * 1.35;
    const lightProj = m4Ortho(-orthoR, orthoR, -orthoR, orthoR, this.radius * 0.2, this.radius * 5.0);
    const lightVP = m4Multiply(lightProj, lightView);

    const activeOpaque: { cfg: LumenLayerConfig; gpu: LayerGPU }[] = [];
    const activeTranslucent: { cfg: LumenLayerConfig; gpu: LayerGPU }[] = [];
    for (const cfg of this.layerConfigs) {
      if (!cfg.enabled) continue;
      const gpu = this.gpuLayers.get(cfg.id);
      if (!gpu || gpu.indexCount === 0) continue;
      if (cfg.opacity < 0.99) activeTranslucent.push({ cfg, gpu });
      else activeOpaque.push({ cfg, gpu });
    }

    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);

    // ── Pass 1: Directional Shadow Map ──
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo);
    gl.viewport(0, 0, SHADOW_SIZE, SHADOW_SIZE);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.useProgram(this.shadowProg.prog);
    gl.uniformMatrix4fv(this.shadowProg.uniforms.uLightVP, false, lightVP);
    for (const { cfg, gpu } of activeOpaque) {
      this.uploadClipUniforms(this.shadowProg, cfg.id);
      gl.bindVertexArray(gpu.vao);
      gl.drawElements(gl.TRIANGLES, gpu.indexCount, gl.UNSIGNED_INT, 0);
    }

    // ── Pass 2: G-Buffer (View-space Normals + Hardware Depth) ──
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.gbufFbo);
    gl.viewport(0, 0, w, h);
    gl.clearColor(0.5, 0.5, 1.0, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(this.gbufProg.prog);
    gl.uniformMatrix4fv(this.gbufProg.uniforms.uMVP, false, mvp);
    gl.uniformMatrix4fv(this.gbufProg.uniforms.uView, false, view);
    for (const { cfg, gpu } of activeOpaque) {
      this.uploadClipUniforms(this.gbufProg, cfg.id);
      gl.bindVertexArray(gpu.vao);
      gl.drawElements(gl.TRIANGLES, gpu.indexCount, gl.UNSIGNED_INT, 0);
    }

    // ── Pass 3a: Hemisphere SSAO ──
    gl.disable(gl.DEPTH_TEST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.ssaoFbo);
    gl.viewport(0, 0, this.ssaoW, this.ssaoH);
    gl.useProgram(this.ssaoProg.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.gbufNormalTex);
    gl.uniform1i(this.ssaoProg.uniforms.uNormalTex, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.gbufDepthTex);
    gl.uniform1i(this.ssaoProg.uniforms.uDepthTex, 1);
    gl.uniformMatrix4fv(this.ssaoProg.uniforms.uProj, false, proj);
    gl.uniformMatrix4fv(this.ssaoProg.uniforms.uInvProj, false, invProj);
    gl.uniform2f(this.ssaoProg.uniforms.uResolution, this.ssaoW, this.ssaoH);
    // Scale AO sampling radius proportionally to anatomical scale (~6.5% of bounding radius)
    gl.uniform1f(this.ssaoProg.uniforms.uRadius, Math.max(4.0, this.radius * 0.075));
    gl.uniform1f(this.ssaoProg.uniforms.uBias, Math.max(0.25, this.radius * 0.003));
    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // ── Pass 3b: Depth-Aware Bilateral Blur ──
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.blurFbo);
    gl.viewport(0, 0, this.ssaoW, this.ssaoH);
    gl.useProgram(this.blurProg.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.ssaoTex);
    gl.uniform1i(this.blurProg.uniforms.uAoTex, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.gbufDepthTex);
    gl.uniform1i(this.blurProg.uniforms.uDepthTex, 1);
    gl.uniform2f(this.blurProg.uniforms.uTexelSize, 1 / this.ssaoW, 1 / this.ssaoH);
    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // ── Pass 4: Wet-Tissue PBR + Soft Shadow + SSAO Final Pass ──
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, w, h);
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    const bg = this.studio.bgColor;
    gl.clearColor(bg[0], bg[1], bg[2], 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    gl.useProgram(this.pbrProg.prog);
    gl.uniformMatrix4fv(this.pbrProg.uniforms.uMVP, false, mvp);
    gl.uniformMatrix4fv(this.pbrProg.uniforms.uView, false, view);
    gl.uniformMatrix4fv(this.pbrProg.uniforms.uLightVP, false, lightVP);
    gl.uniform2f(this.pbrProg.uniforms.uViewportSize, w, h);
    gl.uniform3f(this.pbrProg.uniforms.uSunDirView, sunDirView[0], sunDirView[1], sunDirView[2]);
    gl.uniform1f(this.pbrProg.uniforms.uAoStrength, this.studio.aoStrength);
    gl.uniform1f(this.pbrProg.uniforms.uShadowStrength, this.studio.shadowStrength);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.shadowDepthTex);
    gl.uniform1i(this.pbrProg.uniforms.uShadowMap, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.blurTex);
    gl.uniform1i(this.pbrProg.uniforms.uAoTex, 1);

    // Opaque layers first
    for (const { cfg, gpu } of activeOpaque) {
      this.uploadClipUniforms(this.pbrProg, cfg.id);
      gl.uniform3f(this.pbrProg.uniforms.uBaseColor, cfg.color[0], cfg.color[1], cfg.color[2]);
      gl.uniform1f(this.pbrProg.uniforms.uRoughness, cfg.roughness);
      gl.uniform1f(this.pbrProg.uniforms.uWetness, cfg.wetness);
      gl.uniform1f(this.pbrProg.uniforms.uOpacity, 1.0);
      gl.bindVertexArray(gpu.vao);
      gl.drawElements(gl.TRIANGLES, gpu.indexCount, gl.UNSIGNED_INT, 0);
    }

    // Translucent layers (two-pass back-then-front blending for clean hollow shells)
    if (activeTranslucent.length > 0) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
      gl.enable(gl.CULL_FACE);
      for (const { cfg, gpu } of activeTranslucent) {
        this.uploadClipUniforms(this.pbrProg, cfg.id);
        gl.uniform3f(this.pbrProg.uniforms.uBaseColor, cfg.color[0], cfg.color[1], cfg.color[2]);
        gl.uniform1f(this.pbrProg.uniforms.uRoughness, cfg.roughness);
        gl.uniform1f(this.pbrProg.uniforms.uWetness, cfg.wetness);
        gl.uniform1f(this.pbrProg.uniforms.uOpacity, cfg.opacity);
        gl.bindVertexArray(gpu.vao);
        gl.cullFace(gl.FRONT);
        gl.drawElements(gl.TRIANGLES, gpu.indexCount, gl.UNSIGNED_INT, 0);
        gl.cullFace(gl.BACK);
        gl.drawElements(gl.TRIANGLES, gpu.indexCount, gl.UNSIGNED_INT, 0);
      }
      gl.disable(gl.CULL_FACE);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
    }

    gl.bindVertexArray(null);
  }

  public dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const gl = this.gl;
    for (const gpu of this.gpuLayers.values()) {
      gl.deleteBuffer(gpu.posBuf);
      gl.deleteBuffer(gpu.normBuf);
      gl.deleteBuffer(gpu.idxBuf);
      gl.deleteVertexArray(gpu.vao);
    }
    this.gpuLayers.clear();
    gl.deleteVertexArray(this.emptyVao);
    gl.deleteProgram(this.shadowProg.prog);
    gl.deleteProgram(this.gbufProg.prog);
    gl.deleteProgram(this.ssaoProg.prog);
    gl.deleteProgram(this.blurProg.prog);
    gl.deleteProgram(this.pbrProg.prog);
    gl.deleteTexture(this.shadowDepthTex);
    gl.deleteTexture(this.gbufNormalTex);
    gl.deleteTexture(this.gbufDepthTex);
    gl.deleteTexture(this.ssaoTex);
    gl.deleteTexture(this.blurTex);
    gl.deleteFramebuffer(this.shadowFbo);
    gl.deleteFramebuffer(this.gbufFbo);
    gl.deleteFramebuffer(this.ssaoFbo);
    gl.deleteFramebuffer(this.blurFbo);
  }
}
