import * as THREE from 'three';
import type { LoadedModel } from '../types';

export interface PartOutlineStyle {
  color: number;
  opacity: number;
  fillOpacity: number;
  occludedOpacity: number;
  outerWidthCss: number;
  innerWidthCss: number;
}

export interface PartOutlineLayer {
  partIds: ReadonlySet<string>;
  style: PartOutlineStyle;
}

const VERTEX_SHADER = `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER = `
precision highp float;
uniform sampler2D uMask;
uniform vec2 uTexelSize;
uniform float uOuterRadius;
uniform float uInnerRadius;
uniform vec3 uColor;
uniform float uOpacity;
uniform float uFillOpacity;
uniform float uOccludedOpacity;
varying vec2 vUv;

void main() {
  vec4 c = texture2D(uMask, vUv);
  float vis = step(0.5, c.r);
  float full = step(0.5, c.g);

  if (vis > 0.5) {
    float minEdgeDist = 2.0;
    for (int i = 0; i < 16; i++) {
      float ang = float(i) * 0.39269908169872414;
      vec2 dir = vec2(cos(ang), sin(ang));
      if (texture2D(uMask, vUv + dir * uTexelSize * (uInnerRadius * 0.55)).r < 0.5) {
        minEdgeDist = min(minEdgeDist, 0.55);
      } else if (texture2D(uMask, vUv + dir * uTexelSize * uInnerRadius).r < 0.5) {
        minEdgeDist = min(minEdgeDist, 1.0);
      }
    }
    float innerEdge = 1.0 - smoothstep(0.50, 1.05, minEdgeDist);
    float a = max(uFillOpacity, innerEdge * uOpacity);
    if (a <= 0.001) discard;
    gl_FragColor = vec4(uColor, a);
    return;
  }

  if (full < 0.5) {
    float hits = 0.0;
    float nearest = 2.0;
    for (int i = 0; i < 16; i++) {
      float ang = float(i) * 0.39269908169872414;
      vec2 dir = vec2(cos(ang), sin(ang));
      if (texture2D(uMask, vUv + dir * uTexelSize * (uOuterRadius * 0.38)).r > 0.5) {
        nearest = min(nearest, 0.38);
        hits += 1.0;
      } else if (texture2D(uMask, vUv + dir * uTexelSize * (uOuterRadius * 0.72)).r > 0.5) {
        nearest = min(nearest, 0.72);
        hits += 0.65;
      } else if (texture2D(uMask, vUv + dir * uTexelSize * uOuterRadius).r > 0.5) {
        nearest = min(nearest, 1.0);
        hits += 0.30;
      }
    }
    if (nearest > 1.5) discard;
    float distAlpha = 1.0 - smoothstep(0.60, 1.08, nearest);
    float covAlpha = smoothstep(0.0, 1.25, hits);
    float a = max(distAlpha, covAlpha * 0.85) * uOpacity;
    if (a <= 0.001) discard;
    gl_FragColor = vec4(uColor, a);
    return;
  }

  if (uOccludedOpacity <= 0.001) discard;
  float occHit = 0.0;
  float occR = max(1.0, uInnerRadius * 1.15);
  for (int i = 0; i < 12; i++) {
    float ang = float(i) * 0.5235987755982988;
    vec2 dir = vec2(cos(ang), sin(ang));
    if (texture2D(uMask, vUv + dir * uTexelSize * occR).g < 0.5) {
      occHit = 1.0;
      break;
    }
  }
  if (occHit < 0.5) discard;
  gl_FragColor = vec4(uColor, uOccludedOpacity);
}
`;

interface MeshProxyEntry {
  source: THREE.Mesh;
  partId: string | null;
  visProxy: THREE.Mesh;
  occProxy: THREE.Mesh;
}

export function resolvePartOutlineStyles(theme: 'light' | 'dark'): {
  selected: PartOutlineStyle;
  annotateHover: PartOutlineStyle;
  annotated: PartOutlineStyle;
  viewportHover: PartOutlineStyle;
} {
  const accent = theme === 'dark' ? 0x3b82f6 : 0x0285ff;
  const hoverAccent = theme === 'dark' ? 0x60a5fa : 0x0285ff;
  return {
    selected: {
      color: accent,
      opacity: 0.96,
      fillOpacity: theme === 'dark' ? 0.08 : 0.06,
      occludedOpacity: 0.24,
      outerWidthCss: 1.9,
      innerWidthCss: 1.0,
    },
    annotateHover: {
      color: hoverAccent,
      opacity: 0.95,
      fillOpacity: theme === 'dark' ? 0.09 : 0.07,
      occludedOpacity: 0.16,
      outerWidthCss: 1.9,
      innerWidthCss: 1.0,
    },
    annotated: {
      color: accent,
      opacity: 0.90,
      fillOpacity: theme === 'dark' ? 0.06 : 0.05,
      occludedOpacity: 0.18,
      outerWidthCss: 1.65,
      innerWidthCss: 0.9,
    },
    viewportHover: {
      color: hoverAccent,
      opacity: 0.62,
      fillOpacity: theme === 'dark' ? 0.035 : 0.025,
      occludedOpacity: 0.0,
      outerWidthCss: 1.4,
      innerWidthCss: 0.75,
    },
  };
}

export function partSetsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
}

export class PartOutlinePass {
  private maskTarget: THREE.WebGLRenderTarget | null = null;
  private maskWidth = 0;
  private maskHeight = 0;
  private maskScene = new THREE.Scene();
  private occScene = new THREE.Scene();
  private compositeScene = new THREE.Scene();
  private compositeCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private compositeQuad: THREE.Mesh;
  private compositeMat: THREE.ShaderMaterial;
  private targetVisMat: THREE.MeshBasicMaterial;
  private occluderMat: THREE.MeshBasicMaterial;
  private targetOccMat: THREE.MeshBasicMaterial;
  private proxies: MeshProxyEntry[] = [];
  private boundModel: LoadedModel | null = null;
  private lastClipCount = 0;

  constructor() {
    this.targetVisMat = new THREE.MeshBasicMaterial({
      color: 0xff0000,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    this.occluderMat = new THREE.MeshBasicMaterial({
      color: 0x0000ff,
      side: THREE.DoubleSide,
    });
    this.targetOccMat = new THREE.MeshBasicMaterial({
      color: 0x00ff00,
      side: THREE.DoubleSide,
      depthTest: false,
      depthWrite: false,
      transparent: true,
      blending: THREE.AdditiveBlending,
    });
    this.compositeMat = new THREE.ShaderMaterial({
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uMask: { value: null },
        uTexelSize: { value: new THREE.Vector2(1, 1) },
        uOuterRadius: { value: 2.0 },
        uInnerRadius: { value: 1.0 },
        uColor: { value: new THREE.Color(0x3b82f6) },
        uOpacity: { value: 0.95 },
        uFillOpacity: { value: 0.08 },
        uOccludedOpacity: { value: 0.2 },
      },
    });
    this.compositeQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.compositeMat);
    this.compositeQuad.frustumCulled = false;
    this.compositeScene.add(this.compositeQuad);
  }

  public setModel(model: LoadedModel | null, findPartId: (obj: THREE.Object3D) => string | null): void {
    if (this.boundModel === model) return;
    this.clearProxies();
    this.boundModel = model;
    if (!model) return;
    model.root.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh) || !obj.geometry) return;
      const partId = findPartId(obj);
      let visProxy: THREE.Mesh;
      let occProxy: THREE.Mesh;
      if (obj instanceof THREE.InstancedMesh) {
        const iv = new THREE.InstancedMesh(obj.geometry, this.occluderMat, obj.count);
        iv.instanceMatrix = obj.instanceMatrix;
        visProxy = iv;
        const io = new THREE.InstancedMesh(obj.geometry, this.targetOccMat, obj.count);
        io.instanceMatrix = obj.instanceMatrix;
        occProxy = io;
      } else {
        visProxy = new THREE.Mesh(obj.geometry, this.occluderMat);
        occProxy = new THREE.Mesh(obj.geometry, this.targetOccMat);
      }
      visProxy.matrixAutoUpdate = false;
      visProxy.frustumCulled = false;
      occProxy.matrixAutoUpdate = false;
      occProxy.frustumCulled = false;
      this.maskScene.add(visProxy);
      this.occScene.add(occProxy);
      this.proxies.push({ source: obj, partId, visProxy, occProxy });
    });
  }

  private clearProxies(): void {
    this.maskScene.clear();
    this.occScene.clear();
    this.proxies.length = 0;
  }

  private ensureTarget(width: number, height: number): THREE.WebGLRenderTarget {
    if (this.maskTarget && this.maskWidth === width && this.maskHeight === height) {
      return this.maskTarget;
    }
    if (this.maskTarget) this.maskTarget.dispose();
    this.maskWidth = width;
    this.maskHeight = height;
    this.maskTarget = new THREE.WebGLRenderTarget(width, height, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      depthBuffer: true,
      stencilBuffer: false,
    });
    return this.maskTarget;
  }

  public renderLayers(
    renderer: THREE.WebGLRenderer,
    camera: THREE.Camera,
    viewportWidthCss: number,
    viewportHeightCss: number,
    clipPlanes: THREE.Plane[],
    isObjectVisible: (obj: THREE.Object3D) => boolean,
    layers: readonly PartOutlineLayer[],
  ): void {
    if (!this.boundModel || this.proxies.length === 0 || layers.length === 0) return;
    if (viewportWidthCss <= 0 || viewportHeightCss <= 0) return;

    const dpr = renderer.getPixelRatio();
    const rtW = Math.max(1, Math.floor(viewportWidthCss * dpr));
    const rtH = Math.max(1, Math.floor(viewportHeightCss * dpr));
    const target = this.ensureTarget(rtW, rtH);

    this.targetVisMat.clippingPlanes = clipPlanes;
    this.occluderMat.clippingPlanes = clipPlanes;
    this.targetOccMat.clippingPlanes = clipPlanes;
    if (clipPlanes.length !== this.lastClipCount) {
      this.lastClipCount = clipPlanes.length;
      this.targetVisMat.needsUpdate = true;
      this.occluderMat.needsUpdate = true;
      this.targetOccMat.needsUpdate = true;
    }

    const prevTarget = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    const prevScissorTest = renderer.getScissorTest();
    const prevViewport = new THREE.Vector4();
    const prevScissor = new THREE.Vector4();
    renderer.getViewport(prevViewport);
    renderer.getScissor(prevScissor);
    const prevClearColor = new THREE.Color();
    renderer.getClearColor(prevClearColor);
    const prevClearAlpha = renderer.getClearAlpha();

    this.boundModel.root.updateMatrixWorld(true);

    for (const layer of layers) {
      if (layer.partIds.size === 0) continue;
      let hasTargetMesh = false;
      for (const entry of this.proxies) {
        const visible = isObjectVisible(entry.source);
        const isTarget = visible && entry.partId !== null && layer.partIds.has(entry.partId);
        entry.visProxy.visible = visible;
        entry.occProxy.visible = isTarget;
        if (visible) {
          entry.visProxy.material = isTarget ? this.targetVisMat : this.occluderMat;
          entry.visProxy.matrix.copy(entry.source.matrixWorld);
          entry.visProxy.matrixWorld.copy(entry.source.matrixWorld);
        }
        if (isTarget) {
          entry.occProxy.matrix.copy(entry.source.matrixWorld);
          entry.occProxy.matrixWorld.copy(entry.source.matrixWorld);
          hasTargetMesh = true;
        }
      }
      if (!hasTargetMesh) continue;

      renderer.setRenderTarget(target);
      renderer.setScissorTest(false);
      renderer.autoClear = false;
      renderer.setClearColor(0x000000, 0);
      renderer.clear(true, true, false);
      renderer.render(this.maskScene, camera);
      renderer.render(this.occScene, camera);

      renderer.setRenderTarget(prevTarget);
      renderer.setViewport(prevViewport);
      renderer.setScissor(prevScissor);
      renderer.setScissorTest(prevScissorTest);

      const u = this.compositeMat.uniforms;
      u.uMask.value = target.texture;
      (u.uTexelSize.value as THREE.Vector2).set(1 / rtW, 1 / rtH);
      u.uOuterRadius.value = Math.max(1.0, layer.style.outerWidthCss * dpr);
      u.uInnerRadius.value = Math.max(0.75, layer.style.innerWidthCss * dpr);
      (u.uColor.value as THREE.Color).setHex(layer.style.color);
      u.uOpacity.value = layer.style.opacity;
      u.uFillOpacity.value = layer.style.fillOpacity;
      u.uOccludedOpacity.value = layer.style.occludedOpacity;
      renderer.render(this.compositeScene, this.compositeCamera);
    }

    renderer.setRenderTarget(prevTarget);
    renderer.setViewport(prevViewport);
    renderer.setScissor(prevScissor);
    renderer.setScissorTest(prevScissorTest);
    renderer.setClearColor(prevClearColor, prevClearAlpha);
    renderer.autoClear = prevAutoClear;
  }

  public dispose(): void {
    this.clearProxies();
    this.boundModel = null;
    if (this.maskTarget) {
      this.maskTarget.dispose();
      this.maskTarget = null;
    }
    this.compositeQuad.geometry.dispose();
    this.compositeMat.dispose();
    this.targetVisMat.dispose();
    this.occluderMat.dispose();
    this.targetOccMat.dispose();
  }
}
