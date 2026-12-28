import * as THREE from 'three';
import {
  angleBetween3Points,
  buildOverhangGeometry,
  distance3D,
  fitCircle3Points,
  isManifoldSolidCapEligible,
} from './geometryMath';
import {
  computeFitDistance,
  computeTurntableOrbit,
  mapClientToViewport,
  restoreLoadedModelBaseline,
} from './viewportMath';
import { disposeMaterialTree, disposeObjectTree } from '../loaders/loadModel';
import type {
  AnnotationGranularity,
  AnnotationImage,
  AnnotationPartSummary,
  AnnotationTarget,
  BuildPlatePreset,
  BuildPlateSurface,
  CameraSnapshot,
  CameraViewPreset,
  ClippingState,
  CompareMode,
  GcodeColorMode,
  GcodeToolpathData,
  HoverTargetInfo,
  LoadedModel,
  MeasureMode,
  MeasurementRecord,
  NavigationMode,
  OverlayState,
  ProjectedLabel,
  ProjectionMode,
  ScreenPercentBounds,
  ScreenRect,
  ShadingMode,
  TrackpadPreset,
  UpAxis,
  ViewMode,
} from '../types';

export interface ViewportCallbacks {
  onOrientationChange?: (matrixCss: string) => void;
  onPartSelected?: (partId: string | null) => void;
  onCameraChange?: (viewSignature: string) => void;
  onMeasurementsChange?: (records: MeasurementRecord[]) => void;
  onProjectedLabelsChange?: (labels: ProjectedLabel[]) => void;
  onPendingMeasurePoints?: (count: number) => void;
  onSnapStateChange?: (snapped: boolean, screenPos: [number, number] | null) => void;
}

interface CameraFlight {
  startTime: number;
  durationMs: number;
  fromPos: THREE.Vector3;
  toPos: THREE.Vector3;
  fromTarget: THREE.Vector3;
  toTarget: THREE.Vector3;
  fromUp: THREE.Vector3;
  toUp: THREE.Vector3;
  fromOrthoHalfH: number;
  toOrthoHalfH: number;
}

const PLATE_SPECS: Record<Exclude<BuildPlatePreset, 'off' | 'auto'>, { w: number; d: number; h: number; label: string }> = {
  a1mini: { w: 180, d: 180, h: 180, label: 'Bambu A1 mini (180×180×180)' },
  bambu256: { w: 256, d: 256, h: 256, label: 'Bambu 256 (256×256×256)' },
  h2d: { w: 350, d: 320, h: 325, label: 'Bambu H2D (350×320×325)' },
  prusa: { w: 250, d: 210, h: 220, label: 'Prusa MK4/Core One (250×210×220)' },
  voron300: { w: 300, d: 300, h: 300, label: 'Voron 300 (300×300×300)' },
};

export interface BuildPlateFitInfo {
  plateLabel: string;
  surfaceLabel: string;
  bedSizeMm: [number, number, number];
  fits: boolean;
  overflowAxes: string[];
}

const buildPlateCanvasCache = new Map<string, HTMLCanvasElement>();

function createBuildPlateTexture(w: number, d: number, surface: Exclude<BuildPlateSurface, 'auto'>, isDark: boolean, label: string): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const cacheKey = `${w}x${d}:${surface}:${isDark ? 1 : 0}:${label}`;
  const cachedCanvas = buildPlateCanvasCache.get(cacheKey);
  if (cachedCanvas) {
    const tex = new THREE.CanvasTexture(cachedCanvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    tex.needsUpdate = true;
    return tex;
  }
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = size; canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const palette: Record<Exclude<BuildPlateSurface, 'auto'>, { bg: string; grain: string; minor: string; major: string; accent: string }> = {
    textured_pei: isDark
      ? { bg: '#2B2419', grain: 'rgba(214,167,86,0.10)', minor: 'rgba(235,197,125,0.09)', major: 'rgba(235,197,125,0.22)', accent: 'rgba(235,197,125,0.45)' }
      : { bg: '#3E3528', grain: 'rgba(222,182,108,0.12)', minor: 'rgba(245,216,158,0.11)', major: 'rgba(245,216,158,0.26)', accent: 'rgba(245,216,158,0.55)' },
    smooth_pei: isDark
      ? { bg: '#23252A', grain: 'rgba(255,255,255,0.025)', minor: 'rgba(255,255,255,0.07)', major: 'rgba(255,255,255,0.16)', accent: 'rgba(148,163,184,0.45)' }
      : { bg: '#31353C', grain: 'rgba(255,255,255,0.03)', minor: 'rgba(255,255,255,0.08)', major: 'rgba(255,255,255,0.18)', accent: 'rgba(226,232,240,0.50)' },
    cool_plate: isDark
      ? { bg: '#1F2833', grain: 'rgba(125,211,252,0.04)', minor: 'rgba(148,197,238,0.08)', major: 'rgba(148,197,238,0.20)', accent: 'rgba(125,211,252,0.50)' }
      : { bg: '#2B3644', grain: 'rgba(186,230,253,0.05)', minor: 'rgba(186,230,253,0.09)', major: 'rgba(186,230,253,0.22)', accent: 'rgba(186,230,253,0.55)' },
    engineering: isDark
      ? { bg: '#24272B', grain: 'rgba(203,213,225,0.04)', minor: 'rgba(203,213,225,0.08)', major: 'rgba(203,213,225,0.18)', accent: 'rgba(203,213,225,0.45)' }
      : { bg: '#373C44', grain: 'rgba(226,232,240,0.05)', minor: 'rgba(226,232,240,0.09)', major: 'rgba(226,232,240,0.20)', accent: 'rgba(226,232,240,0.50)' },
  };
  const pal = palette[surface];
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, size, size);
  if (surface === 'textured_pei') {
    let seed = 4242;
    const rand = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
    ctx.fillStyle = pal.grain;
    for (let i = 0; i < 4200; i++) ctx.fillRect(rand() * size, rand() * size, 1.8, 1.8);
  }
  const safeW = Number.isFinite(w) ? Math.max(10, Math.min(2000, w)) : 220;
  const safeD = Number.isFinite(d) ? Math.max(10, Math.min(2000, d)) : 220;
  const maxLines = 64;
  const pickGridStep = (span: number): number => {
    const minStep = span / maxLines;
    const niceSteps = [10, 20, 25, 50, 100, 200, 250, 500];
    for (const s of niceSteps) {
      if (s >= minStep) return s;
    }
    return Math.max(10, Math.ceil(minStep));
  };
  const minorStepX = pickGridStep(safeW);
  const minorStepY = pickGridStep(safeD);
  const majorStepX = minorStepX * 5;
  const majorStepY = minorStepY * 5;
  const countX = Math.min(maxLines, Math.floor(safeW / minorStepX));
  const countY = Math.min(maxLines, Math.floor(safeD / minorStepY));
  ctx.lineWidth = 1;
  for (let i = 0; i <= countX; i++) {
    const mm = i * minorStepX;
    const x = (mm / safeW) * size;
    ctx.strokeStyle = mm % majorStepX === 0 ? pal.major : pal.minor;
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, size); ctx.stroke();
  }
  for (let i = 0; i <= countY; i++) {
    const mm = i * minorStepY;
    const y = size - (mm / safeD) * size;
    ctx.strokeStyle = mm % majorStepY === 0 ? pal.major : pal.minor;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(size, y); ctx.stroke();
  }
  ctx.strokeStyle = pal.accent;
  ctx.lineWidth = 2;
  ctx.strokeRect(2, 2, size - 4, size - 4);
  ctx.fillStyle = pal.accent;
  ctx.font = '500 16px -apple-system, BlinkMacSystemFont, sans-serif';
  ctx.fillText(label, 14, size - 14);
  if (buildPlateCanvasCache.size >= 8) {
    const oldest = buildPlateCanvasCache.keys().next().value;
    if (oldest !== undefined) buildPlateCanvasCache.delete(oldest);
  }
  buildPlateCanvasCache.set(cacheKey, canvas);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

const THEME_BG = { light: 0xf9f9f9, dark: 0x181818 };

export class ViewportEngine {
  private container: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private compareScene: THREE.Scene;
  private perspCamera: THREE.PerspectiveCamera;
  private orthoCamera: THREE.OrthographicCamera;
  private projection: ProjectionMode = 'perspective';
  private orthoHalfHeight = 60;

  private modelPivot = new THREE.Group();
  private overlayGroup = new THREE.Group();
  private gcodeGroup = new THREE.Group();
  private edgeBandingGroup = new THREE.Group();
  private measureGroup = new THREE.Group();
  private clipCapGroup = new THREE.Group();
  private compareOverlayGroup = new THREE.Group();
  private compareSidePivot = new THREE.Group();
  private selectionHighlightGroup = new THREE.Group();
  private hoverHighlightGroup = new THREE.Group();
  private highlightEdgeCache = new Map<THREE.BufferGeometry, THREE.EdgesGeometry>();

  private loaded: LoadedModel | null = null;
  private comparisonLoaded: LoadedModel | null = null;
  private compareMode: CompareMode = 'off';

  private target = new THREE.Vector3(0, 0, 0);
  private upAxis: UpAxis = 'z';
  private navMode: NavigationMode = 'turntable';
  private trackpadPreset: TrackpadPreset = 'classic';
  private theme: 'light' | 'dark' = 'light';
  private shading: ShadingMode = 'solid';
  private clayOverride = false;
  private plyRenderAsPoints = false;
  private plyPointSize = 3;
  private explodeAmount = 0;
  private selectedPartId: string | null = null;
  private hoveredPartId: string | null = null;
  private activePlateId: number | null = null;
  private lastEmittedViewSignature = '';

  private overlays: OverlayState = {
    grid: true,
    axes: true,
    bbox: false,
    overhangs: false,
    overhangAngleDeg: 45,
    openEdges: false,
    edgeBanding: false,
    buildPlate: 'auto',
    buildPlateSurface: 'auto',
  };

  private clipping: ClippingState = {
    x: { enabled: false, positionMm: 0, flipped: false },
    y: { enabled: false, positionMm: 0, flipped: false },
    z: { enabled: false, positionMm: 0, flipped: false },
    solidCap: true,
  };
  private clipPlanes: THREE.Plane[] = [];

  private measureMode: MeasureMode = 'off';
  private pendingMeasurePts: [number, number, number][] = [];
  private measurements: MeasurementRecord[] = [];
  private lastEmittedLabelCount = 0;
  private snapMesh: THREE.Mesh;

  private partVisibility = new Map<string, boolean>();
  private partExplodeDirs = new Map<string, THREE.Vector3>();
  private ownedOverrideMaterials = new Set<THREE.Material>();
  private edgeLinesGroup = new THREE.Group();
  private overhangGroup = new THREE.Group();
  private openEdgeLines: THREE.LineSegments | null = null;
  private viewMode: ViewMode = 'model';
  private gcodeData: GcodeToolpathData | null = null;
  private gcodeExtrudeMesh: THREE.LineSegments | null = null;
  private gcodeTravelMesh: THREE.LineSegments | null = null;
  private gcodeMaxLayer = 1;
  private gcodeSingleLayerOnly = false;
  private gcodeShowTravel = false;
  private gcodeColorMode: GcodeColorMode = 'feature';
  private plyPointsGroup = new THREE.Group();

  private mixer: THREE.AnimationMixer | null = null;
  private animPlaying = false;
  private activeClipIndex = 0;
  private clock = new THREE.Clock();

  private flight: CameraFlight | null = null;
  private callbacks: ViewportCallbacks;
  private rafId = 0;
  private needsRender = true;
  private resizeObserver: ResizeObserver;
  private disposed = false;
  private activeMediaStream: MediaStream | null = null;
  private activeRecorder: MediaRecorder | null = null;

  private pointerDown = false;
  private pointerButton = 0;
  private pointerStart = { x: 0, y: 0 };
  private pointerLast = { x: 0, y: 0 };
  private pointerMoved = false;
  private raycaster = new THREE.Raycaster();

  private modelCenterOffset = new THREE.Vector3();
  private modelBaseRadius = 50;
  private ambientLight: THREE.HemisphereLight;
  private keyLight: THREE.DirectionalLight;
  private fillLight: THREE.DirectionalLight;
  private rimLight: THREE.DirectionalLight;

  constructor(container: HTMLElement, callbacks: ViewportCallbacks = {}) {
    this.container = container;
    this.callbacks = callbacks;

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      stencil: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.localClippingEnabled = true;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.domElement.style.display = 'block';
    this.renderer.domElement.style.width = '100%';
    this.renderer.domElement.style.height = '100%';
    this.renderer.domElement.style.outline = 'none';
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.compareScene = new THREE.Scene();
    this.scene.background = new THREE.Color(THEME_BG.light);
    this.compareScene.background = new THREE.Color(THEME_BG.light);

    const w = Math.max(container.clientWidth, 1);
    const h = Math.max(container.clientHeight, 1);
    this.perspCamera = new THREE.PerspectiveCamera(38, w / h, 0.1, 20000);
    this.orthoCamera = new THREE.OrthographicCamera(-w / 2, w / 2, h / 2, -h / 2, -20000, 20000);
    this.perspCamera.up.set(0, 0, 1);
    this.orthoCamera.up.set(0, 0, 1);
    this.perspCamera.position.set(140, -140, 110);
    this.perspCamera.lookAt(this.target);
    this.syncOrthoFromPersp();

    this.ambientLight = new THREE.HemisphereLight(0xffffff, 0x8a929e, 1.05);
    this.keyLight = new THREE.DirectionalLight(0xffffff, 1.35);
    this.keyLight.position.set(180, -160, 260);
    this.fillLight = new THREE.DirectionalLight(0xeef4ff, 0.55);
    this.fillLight.position.set(-200, 140, 90);
    this.rimLight = new THREE.DirectionalLight(0xffffff, 0.45);
    this.rimLight.position.set(0, 220, -120);

    this.scene.add(this.ambientLight, this.keyLight, this.fillLight, this.rimLight);
    this.scene.add(
      this.modelPivot,
      this.plyPointsGroup,
      this.edgeLinesGroup,
      this.overhangGroup,
      this.clipCapGroup,
      this.gcodeGroup,
      this.edgeBandingGroup,
      this.compareOverlayGroup,
      this.overlayGroup,
      this.selectionHighlightGroup,
      this.hoverHighlightGroup,
      this.measureGroup,
    );

    const cmpAmb = this.ambientLight.clone();
    const cmpKey = this.keyLight.clone();
    const cmpFill = this.fillLight.clone();
    this.compareScene.add(cmpAmb, cmpKey, cmpFill, this.compareSidePivot);

    const snapGeo = new THREE.SphereGeometry(0.8, 16, 16);
    const snapMat = new THREE.MeshBasicMaterial({ color: 0x0285ff, depthTest: false });
    this.snapMesh = new THREE.Mesh(snapGeo, snapMat);
    this.snapMesh.visible = false;
    this.snapMesh.renderOrder = 999;
    this.measureGroup.add(this.snapMesh);

    this.resize();
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);

    const dom = this.renderer.domElement;
    dom.addEventListener('pointerdown', this.onPointerDown);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    dom.addEventListener('wheel', this.onWheel, { passive: false });
    dom.addEventListener('dblclick', this.onDoubleClick);
    dom.addEventListener('contextmenu', this.onContextMenu);

    this.rebuildOverlays();
    this.requestRender();
  }

  private get activeCamera(): THREE.PerspectiveCamera | THREE.OrthographicCamera {
    return this.projection === 'perspective' ? this.perspCamera : this.orthoCamera;
  }

  private get worldUp(): THREE.Vector3 {
    return this.upAxis === 'z' ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0);
  }

  private prefersReducedMotion(): boolean {
    return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  }

  private isSplitCompare(): boolean {
    return this.compareMode === 'side-by-side' && this.comparisonLoaded !== null;
  }

  private applyCameraFrustum(): void {
    const w = Math.max(this.container.clientWidth, 1);
    const h = Math.max(this.container.clientHeight, 1);
    const viewW = this.isSplitCompare() ? Math.max(Math.floor(w / 2), 1) : w;
    const aspect = viewW / h;
    this.perspCamera.aspect = aspect;
    this.perspCamera.updateProjectionMatrix();
    this.orthoCamera.left = -this.orthoHalfHeight * aspect;
    this.orthoCamera.right = this.orthoHalfHeight * aspect;
    this.orthoCamera.top = this.orthoHalfHeight;
    this.orthoCamera.bottom = -this.orthoHalfHeight;
    this.orthoCamera.updateProjectionMatrix();
  }

  private updateCameraProjection(): void {
    this.applyCameraFrustum();
    this.requestRender();
  }

  private applyCameraPose(pos: THREE.Vector3, target: THREE.Vector3, up: THREE.Vector3, orthoHalfH: number): void {
    this.target.copy(target);
    this.perspCamera.position.copy(pos);
    this.perspCamera.up.copy(up);
    this.perspCamera.lookAt(this.target);
    this.updatePerspectiveClipPlanes();
    this.orthoHalfHeight = Math.max(orthoHalfH, 1);
    this.orthoCamera.position.copy(pos);
    this.orthoCamera.up.copy(up);
    this.orthoCamera.lookAt(this.target);
  }

  public resize(): void {
    const w = Math.max(this.container.clientWidth, 1);
    const h = Math.max(this.container.clientHeight, 1);
    this.renderer.setSize(w, h, false);
    this.updateCameraProjection();
  }

  public renderNow(): void {
    this.needsRender = false;
    this.renderFrame();
    this.emitViewCubeMatrix();
    this.emitProjectedMeasurements();
  }

  private updatePerspectiveClipPlanes(): void {
    const dist = Math.max(this.perspCamera.position.distanceTo(this.target), 0.1);
    const desiredNear = Math.max(0.1, Math.min(this.modelBaseRadius * 0.02, dist * 0.01));
    const desiredFar = Math.max(desiredNear * 5000, dist + this.modelBaseRadius * 20, 1000);
    if (Math.abs(this.perspCamera.near - desiredNear) / this.perspCamera.near > 0.05 || Math.abs(this.perspCamera.far - desiredFar) / this.perspCamera.far > 0.05) {
      this.perspCamera.near = desiredNear;
      this.perspCamera.far = desiredFar;
    }
  }

  private syncOrthoFromPersp(): void {
    const dist = Math.max(this.perspCamera.position.distanceTo(this.target), 0.1);
    this.updatePerspectiveClipPlanes();
    this.orthoHalfHeight = dist * Math.tan(THREE.MathUtils.degToRad(this.perspCamera.fov * 0.5));
    this.orthoCamera.position.copy(this.perspCamera.position);
    this.orthoCamera.up.copy(this.perspCamera.up);
    this.orthoCamera.lookAt(this.target);
    this.updateCameraProjection();
  }

  private syncPerspFromOrtho(): void {
    const dir = new THREE.Vector3().subVectors(this.orthoCamera.position, this.target);
    if (dir.lengthSq() < 1e-6) dir.set(1, -1, 0.8);
    dir.normalize();
    const dist = this.orthoHalfHeight / Math.tan(THREE.MathUtils.degToRad(this.perspCamera.fov * 0.5));
    this.perspCamera.position.copy(this.target).addScaledVector(dir, dist);
    this.perspCamera.up.copy(this.orthoCamera.up);
    this.perspCamera.lookAt(this.target);
    this.updatePerspectiveClipPlanes();
    this.updateCameraProjection();
  }

  public setTheme(theme: 'light' | 'dark'): void {
    this.theme = theme;
    const bg = new THREE.Color(THEME_BG[theme]);
    this.scene.background = bg;
    this.compareScene.background = bg;
    this.ambientLight.intensity = theme === 'dark' ? 0.95 : 1.1;
    this.keyLight.intensity = theme === 'dark' ? 1.45 : 1.3;
    this.rebuildOverlays();
    this.applyShading();
    this.rebuildClipCaps();
  }

  private disposeOwnedOverrideMaterials(): void {
    const disposedTextures = new Set<THREE.Texture>();
    for (const mat of this.ownedOverrideMaterials) {
      disposeMaterialTree(mat, disposedTextures);
    }
    this.ownedOverrideMaterials.clear();
  }

  private trackOverrideMaterial<T extends THREE.Material>(mat: T): T {
    this.ownedOverrideMaterials.add(mat);
    return mat;
  }

  public setModel(model: LoadedModel | null, preserveCamera = false): void {
    this.clearModelObjects();
    this.loaded = model;
    this.selectedPartId = null;
    this.hoveredPartId = null;
    this.activePlateId = null;
    this.explodeAmount = 0;
    this.partVisibility.clear();
    this.clearMeasurements();

    if (!model) {
      this.rebuildOverlays();
      return;
    }

    restoreLoadedModelBaseline(model);
    for (const id of model.partObjects.keys()) {
      this.partVisibility.set(id, true);
    }

    model.root.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(model.root);
    const center = new THREE.Vector3();
    const size = new THREE.Vector3();
    if (!box.isEmpty()) {
      box.getCenter(center);
      box.getSize(size);
    }
    this.modelBaseRadius = Math.max(size.length() * 0.5, 10);

    if (model.preserveBedCoordinates) {
      this.modelCenterOffset.copy(model.baselineRootPosition);
    } else if (this.upAxis === 'z') {
      this.modelCenterOffset.set(
        model.baselineRootPosition.x - center.x,
        model.baselineRootPosition.y - center.y,
        model.baselineRootPosition.z - box.min.z,
      );
    } else {
      this.modelCenterOffset.set(
        model.baselineRootPosition.x - center.x,
        model.baselineRootPosition.y - box.min.y,
        model.baselineRootPosition.z - center.z,
      );
    }
    model.root.position.copy(this.modelCenterOffset);
    this.modelPivot.add(model.root);

    this.partExplodeDirs.clear();
    this.modelPivot.updateMatrixWorld(true);
    const asmBox = new THREE.Box3().setFromObject(this.modelPivot);
    const asmCenter = new THREE.Vector3();
    asmBox.getCenter(asmCenter);
    const partList = Array.from(model.partObjects.entries());
    partList.forEach(([id, obj], idx) => {
      const pBox = new THREE.Box3().setFromObject(obj);
      const pCenter = new THREE.Vector3();
      pBox.getCenter(pCenter);
      const dir = pCenter.sub(asmCenter);
      if (dir.lengthSq() < 1e-4) {
        const angle = (idx / Math.max(partList.length, 1)) * Math.PI * 2;
        dir.set(Math.cos(angle), Math.sin(angle), 0.35);
      }
      dir.normalize();
      this.partExplodeDirs.set(id, dir);
    });

    if (model.animations.length > 0) {
      this.mixer = new THREE.AnimationMixer(model.root);
      this.activeClipIndex = 0;
      this.animPlaying = false;
    } else {
      this.mixer = null;
      this.animPlaying = false;
    }

    this.viewMode = model.format === 'gcode' ? 'layers' : 'model';
    this.setGcodeToolpath(model.gcodeData ?? null);
    this.edgeBandingGroup.clear();
    if (model.edgeBandingLines) {
      model.edgeBandingLines.position.copy(this.modelCenterOffset);
      model.edgeBandingLines.visible = this.overlays.edgeBanding;
      this.edgeBandingGroup.add(model.edgeBandingLines);
    }
    this.applyShading();
    this.rebuildOpenEdgeLines();
    this.rebuildOverhangs();
    this.rebuildOverlays();
    this.rebuildClippingPlanes();

    if (!preserveCamera) {
      this.setViewPreset('iso', false);
    }
  }

  private clearModelObjects(): void {
    if (this.loaded) {
      restoreLoadedModelBaseline(this.loaded);
    }
    this.disposeOwnedOverrideMaterials();
    this.modelPivot.clear();
    this.clearGroupWithDispose(this.plyPointsGroup);
    this.clearGroupWithDispose(this.edgeLinesGroup);
    this.clearGroupWithDispose(this.selectionHighlightGroup);
    this.clearGroupWithDispose(this.hoverHighlightGroup);
    for (const edgeGeo of this.highlightEdgeCache.values()) edgeGeo.dispose();
    this.highlightEdgeCache.clear();
    this.clearGroupWithDispose(this.overhangGroup);
    this.clearGroupWithDispose(this.clipCapGroup);
    this.clearGroupWithDispose(this.gcodeGroup);
    this.gcodeExtrudeMesh = null;
    this.gcodeTravelMesh = null;
    this.gcodeData = null;
    this.clearGroupWithDispose(this.edgeBandingGroup);
    this.disposeOpenEdgeLines();
    this.mixer = null;
  }

  private clearGroupWithDispose(group: THREE.Group): void {
    disposeObjectTree(group, true);
    group.clear();
  }

  public setComparisonModel(model: LoadedModel | null, mode: CompareMode): void {
    this.comparisonLoaded = model;
    this.compareMode = mode;
    this.clearGroupWithDispose(this.compareOverlayGroup);
    this.clearGroupWithDispose(this.compareSidePivot);

    if (model && mode !== 'off') {
      const clone = model.root.clone(true);
      clone.position.copy(model.baselineRootPosition);
      clone.rotation.set(0, 0, 0);
      clone.scale.set(1, 1, 1);
      clone.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(clone);
      const center = new THREE.Vector3();
      if (!box.isEmpty()) box.getCenter(center);
      const bothOnBed = Boolean(this.loaded?.preserveBedCoordinates && model.preserveBedCoordinates);
      if (!bothOnBed) {
        let targetX = 0;
        let targetY = 0;
        let targetZ = 0;
        if (this.loaded) {
          const pBox = this.getVisibleModelBox();
          const pCenter = new THREE.Vector3();
          if (!pBox.isEmpty()) {
            pBox.getCenter(pCenter);
            targetX = pCenter.x;
            targetY = this.upAxis === 'z' ? pCenter.y : pBox.min.y;
            targetZ = this.upAxis === 'z' ? pBox.min.z : pCenter.z;
          }
        }
        if (this.upAxis === 'z') {
          clone.position.set(
            model.baselineRootPosition.x + targetX - center.x,
            model.baselineRootPosition.y + targetY - center.y,
            model.baselineRootPosition.z + targetZ - box.min.z,
          );
        } else {
          clone.position.set(
            model.baselineRootPosition.x + targetX - center.x,
            model.baselineRootPosition.y + targetY - box.min.y,
            model.baselineRootPosition.z + targetZ - center.z,
          );
        }
      }
      if (mode === 'overlay') {
        const ghostMeshMat = new THREE.MeshStandardMaterial({
          color: 0x0285ff,
          transparent: true,
          opacity: 0.34,
          roughness: 0.45,
          metalness: 0.05,
          depthWrite: false,
          side: THREE.DoubleSide,
        });
        const ghostPointMat = new THREE.PointsMaterial({
          color: 0x0285ff,
          size: this.plyPointSize,
          sizeAttenuation: false,
          transparent: true,
          opacity: 0.65,
        });
        clone.traverse((child) => {
          if (child instanceof THREE.Mesh) {
            child.userData.sharedGeometry = true;
            child.material = ghostMeshMat;
          } else if (child instanceof THREE.Points) {
            child.userData.sharedGeometry = true;
            child.material = ghostPointMat;
          } else if (child instanceof THREE.Line || child instanceof THREE.LineSegments) {
            child.userData.sharedGeometry = true;
            child.material = new THREE.LineBasicMaterial({ color: 0x0285ff, transparent: true, opacity: 0.5 });
          }
        });
        this.compareOverlayGroup.add(clone);
      } else if (mode === 'side-by-side') {
        clone.traverse((child) => {
          if (child instanceof THREE.Mesh || child instanceof THREE.Points || child instanceof THREE.Line || child instanceof THREE.LineSegments) {
            child.userData.sharedGeometry = true;
            child.userData.sharedMaterial = true;
          }
        });
        this.compareSidePivot.add(clone);
      }
    }
    this.resize();
  }

  public setShading(mode: ShadingMode): void {
    this.shading = mode;
    this.applyShading();
    this.rebuildClipCaps();
  }

  public setClayOverride(clay: boolean): void {
    this.clayOverride = clay;
    this.applyShading();
  }

  public setPlyPointOptions(renderAsPoints: boolean, pointSize: number): void {
    this.plyRenderAsPoints = renderAsPoints;
    this.plyPointSize = pointSize;
    this.applyShading();
    this.rebuildClipCaps();
  }

  public setAnimationState(playing: boolean, clipIndex?: number): void {
    if (!this.mixer || !this.loaded?.animations.length) return;
    if (typeof clipIndex === 'number' && clipIndex !== this.activeClipIndex) {
      this.mixer.stopAllAction();
      this.activeClipIndex = Math.max(0, Math.min(clipIndex, this.loaded.animations.length - 1));
    }
    this.animPlaying = playing;
    const clip = this.loaded.animations[this.activeClipIndex];
    const action = this.mixer.clipAction(clip);
    if (playing) {
      action.paused = false;
      action.play();
    } else {
      action.paused = true;
    }
    this.requestRender();
  }

  private isPartUserVisible(obj: THREE.Object3D): boolean {
    let cur: THREE.Object3D | null = obj;
    while (cur && cur !== this.modelPivot) {
      if (typeof cur.userData?.partId === 'string') {
        if (this.partVisibility.get(cur.userData.partId) === false) {
          return false;
        }
      }
      cur = cur.parent;
    }
    return true;
  }

  private applyShading(): void {
    this.clearGroupWithDispose(this.edgeLinesGroup);
    this.clearGroupWithDispose(this.plyPointsGroup);
    this.disposeOwnedOverrideMaterials();
    const loaded = this.loaded;
    if (!loaded) return;

    const isDark = this.theme === 'dark';
    const clayColor = isDark ? 0xb4bcc8 : 0x9aa4b2;
    const edgeColor = isDark ? 0xe5e7eb : 0x1a1c1f;
    const wireColor = isDark ? 0xd4d4d8 : 0x262626;
    const planes = this.clipPlanes;

    for (const [id, partObj] of loaded.partObjects.entries()) {
      partObj.visible = this.partVisibility.get(id) !== false;
    }

    loaded.root.traverse((obj) => {
      if (obj instanceof THREE.Points) {
        obj.visible = this.isPartUserVisible(obj);
        const mat = obj.material as THREE.PointsMaterial;
        mat.size = this.plyPointSize;
        mat.clippingPlanes = planes;
        return;
      }
      if (!(obj instanceof THREE.Mesh)) return;

      const userVisible = this.isPartUserVisible(obj);
      if (loaded.format === 'ply' && this.plyRenderAsPoints) {
        obj.visible = false;
        if (userVisible) {
          obj.updateWorldMatrix(true, false);
          const pMat = new THREE.PointsMaterial({
            size: this.plyPointSize,
            sizeAttenuation: false,
            color: loaded.hasVertexColors ? 0xffffff : 0x7a8899,
            vertexColors: loaded.hasVertexColors,
            clippingPlanes: planes,
          });
          const pts = new THREE.Points(obj.geometry, pMat);
          pts.userData.sharedGeometry = true;
          pts.applyMatrix4(obj.matrixWorld);
          this.plyPointsGroup.add(pts);
        }
        return;
      }
      obj.visible = userVisible;

      const baseEntry = loaded.baselineMaterials.get(obj);
      const isSelected = Boolean(this.selectedPartId && this.findPartId(obj) === this.selectedPartId);
      const emissive = isSelected ? new THREE.Color(0x0285ff) : new THREE.Color(0x000000);
      const emissiveIntensity = isSelected ? 0.16 : 0;

      if (this.shading === 'normals') {
        obj.material = this.trackOverrideMaterial(
          new THREE.MeshNormalMaterial({ side: THREE.DoubleSide, clippingPlanes: planes }),
        );
      } else if (this.shading === 'xray') {
        obj.material = this.trackOverrideMaterial(
          new THREE.MeshStandardMaterial({
            color: isDark ? 0x93c5fd : 0x3b82f6,
            transparent: true,
            opacity: 0.24,
            roughness: 0.4,
            metalness: 0.05,
            depthWrite: false,
            side: THREE.DoubleSide,
            clippingPlanes: planes,
            emissive,
            emissiveIntensity,
          }),
        );
      } else if (this.shading === 'wireframe') {
        obj.material = this.trackOverrideMaterial(
          new THREE.MeshBasicMaterial({
            color: wireColor,
            wireframe: true,
            clippingPlanes: planes,
          }),
        );
      } else {
        if (!this.clayOverride && baseEntry) {
          const mats = Array.isArray(baseEntry.material) ? baseEntry.material : [baseEntry.material];
          mats.forEach((m, idx) => {
            m.clippingPlanes = planes;
            m.clipShadows = true;
            if (
              m instanceof THREE.MeshStandardMaterial ||
              m instanceof THREE.MeshPhysicalMaterial ||
              m instanceof THREE.MeshPhongMaterial
            ) {
              if (isSelected) {
                m.emissive.copy(emissive);
                m.emissiveIntensity = emissiveIntensity;
              } else {
                m.emissive.setHex(baseEntry.emissiveHex[idx] ?? 0);
                m.emissiveIntensity = baseEntry.emissiveIntensity[idx] ?? 0;
              }
            }
          });
          obj.material = baseEntry.material;
        } else {
          obj.material = this.trackOverrideMaterial(
            new THREE.MeshStandardMaterial({
              color: clayColor,
              roughness: 0.62,
              metalness: 0.05,
              side: THREE.DoubleSide,
              clippingPlanes: planes,
              emissive,
              emissiveIntensity,
            }),
          );
        }
      }

      if ((this.shading === 'edges' || this.shading === 'xray') && userVisible) {
        obj.updateWorldMatrix(true, false);
        const edgeGeo = new THREE.EdgesGeometry(obj.geometry, 22);
        const edgeMat = new THREE.LineBasicMaterial({
          color: edgeColor,
          transparent: true,
          opacity: this.shading === 'xray' ? 0.35 : (isDark ? 0.52 : 0.48),
          clippingPlanes: planes,
        });
        const lines = new THREE.LineSegments(edgeGeo, edgeMat);
        lines.applyMatrix4(obj.matrixWorld);
        this.edgeLinesGroup.add(lines);
      }
    });
    this.rebuildPartHighlightGroup(this.selectionHighlightGroup, this.selectedPartId, false);
    this.rebuildPartHighlightGroup(this.hoverHighlightGroup, this.hoveredPartId, true);
    this.requestRender();
  }

  private getCachedHighlightEdges(geom: THREE.BufferGeometry): THREE.EdgesGeometry | null {
    const pos = geom.getAttribute('position');
    if (!pos) return null;
    const triCount = geom.index ? geom.index.count / 3 : pos.count / 3;
    if (triCount > 180_000) return null;
    const cached = this.highlightEdgeCache.get(geom);
    if (cached) return cached;
    const created = new THREE.EdgesGeometry(geom, 20);
    this.highlightEdgeCache.set(geom, created);
    return created;
  }

  private rebuildPartHighlightGroup(targetGroup: THREE.Group, partId: string | null, isHover: boolean): void {
    this.clearGroupWithDispose(targetGroup);
    if (!this.loaded || !partId || this.viewMode === 'layers') return;
    const partRoot = this.loaded.partObjects.get(partId);
    if (!partRoot || !this.isObjectChainVisible(partRoot)) return;
    if (isHover && partId === this.selectedPartId) return;

    const colorHex = isHover
      ? (this.theme === 'dark' ? 0x60a5fa : 0x3b82f6)
      : (this.theme === 'dark' ? 0x3b82f6 : 0x0285ff);
    const planes = this.clipPlanes;
    partRoot.updateWorldMatrix(true, true);

    partRoot.traverse((child) => {
      if (!(child instanceof THREE.Mesh) || !this.isObjectChainVisible(child)) return;
      child.updateWorldMatrix(true, false);
      const edgeGeo = this.getCachedHighlightEdges(child.geometry);
      if (edgeGeo) {
        const frontMat = new THREE.LineBasicMaterial({
          color: colorHex,
          transparent: true,
          opacity: isHover ? 0.68 : 0.92,
          clippingPlanes: planes,
        });
        const front = new THREE.LineSegments(edgeGeo, frontMat);
        front.userData.sharedGeometry = true;
        front.applyMatrix4(child.matrixWorld);
        front.renderOrder = isHover ? 940 : 950;
        targetGroup.add(front);

        if (!isHover) {
          const ghostMat = new THREE.LineBasicMaterial({
            color: colorHex,
            transparent: true,
            opacity: 0.22,
            depthTest: false,
            clippingPlanes: planes,
          });
          const ghost = new THREE.LineSegments(edgeGeo, ghostMat);
          ghost.userData.sharedGeometry = true;
          ghost.applyMatrix4(child.matrixWorld);
          ghost.renderOrder = 949;
          targetGroup.add(ghost);
        }
      } else {
        const box = new THREE.Box3().setFromObject(child);
        if (!box.isEmpty()) {
          const size = new THREE.Vector3();
          const center = new THREE.Vector3();
          box.getSize(size);
          box.getCenter(center);
          const boxGeo = new THREE.EdgesGeometry(new THREE.BoxGeometry(size.x, size.y, size.z));
          const boxMat = new THREE.LineBasicMaterial({
            color: colorHex,
            transparent: true,
            opacity: isHover ? 0.65 : 0.85,
          });
          const frame = new THREE.LineSegments(boxGeo, boxMat);
          frame.position.copy(center);
          frame.renderOrder = 950;
          targetGroup.add(frame);
        }
      }
    });
  }

  public setHoveredPart(partId: string | null): void {
    if (this.hoveredPartId === partId) return;
    this.hoveredPartId = partId;
    this.rebuildPartHighlightGroup(this.hoverHighlightGroup, partId, true);
    this.requestRender();
  }

  private findPartId(obj: THREE.Object3D): string | null {
    let cur: THREE.Object3D | null = obj;
    while (cur) {
      if (typeof cur.userData?.partId === 'string') return cur.userData.partId;
      cur = cur.parent;
    }
    return null;
  }

  private isObjectChainVisible(obj: THREE.Object3D): boolean {
    let cur: THREE.Object3D | null = obj;
    while (cur) {
      if (!cur.visible) return false;
      cur = cur.parent;
    }
    return true;
  }

  private isPartChainVisible(obj: THREE.Object3D, stopExclusive: THREE.Object3D): boolean {
    let cur: THREE.Object3D | null = obj;
    while (cur && cur !== stopExclusive) {
      if (!cur.visible) return false;
      cur = cur.parent;
    }
    return true;
  }

  private getVisibleModelBox(): THREE.Box3 {
    const box = new THREE.Box3();
    if (!this.loaded) return box;
    this.modelPivot.updateMatrixWorld(true);
    this.plyPointsGroup.updateMatrixWorld(true);
    const expandFrom = (root: THREE.Object3D, ignoreRootVisibility: boolean) => {
      if (!ignoreRootVisibility && !root.visible) return;
      root.traverse((obj) => {
        if ((obj instanceof THREE.Mesh || obj instanceof THREE.Points || obj instanceof THREE.Line) && obj.geometry && this.isPartChainVisible(obj, root)) {
          obj.geometry.computeBoundingBox();
          if (obj.geometry.boundingBox && !obj.geometry.boundingBox.isEmpty()) {
            const b = obj.geometry.boundingBox.clone().applyMatrix4(obj.matrixWorld);
            box.union(b);
          }
        }
      });
    };
    expandFrom(this.modelPivot, true);
    expandFrom(this.plyPointsGroup, false);
    if (box.isEmpty() && this.loaded.partObjects.size === 0) {
      box.setFromObject(this.modelPivot);
    }
    return box;
  }

  public setOverlays(next: Partial<OverlayState>): void {
    const prevOverhang = this.overlays.overhangs;
    const prevAngle = this.overlays.overhangAngleDeg;
    const prevOpen = this.overlays.openEdges;
    this.overlays = { ...this.overlays, ...next };
    if (this.loaded?.edgeBandingLines) {
      this.loaded.edgeBandingLines.visible = this.overlays.edgeBanding;
    }
    this.rebuildOverlays();
    if (this.overlays.overhangs !== prevOverhang || this.overlays.overhangAngleDeg !== prevAngle) {
      this.rebuildOverhangs();
    }
    if (this.overlays.openEdges !== prevOpen) {
      this.rebuildOpenEdgeLines();
    }
  }

  public setGcodeToolpath(data: GcodeToolpathData | null): void {
    this.clearGroupWithDispose(this.gcodeGroup);
    this.gcodeExtrudeMesh = null;
    this.gcodeTravelMesh = null;
    this.gcodeData = data;
    if (!data || data.layers.length === 0) {
      this.gcodeMaxLayer = 1;
      this.applyGcodeDisplay();
      return;
    }
    const extGeo = new THREE.BufferGeometry();
    extGeo.setAttribute('position', new THREE.BufferAttribute(data.extrudePositions, 3));
    const colBuf = this.gcodeColorMode === 'filament' ? data.extrudeFilamentColors : data.extrudeFeatureColors;
    extGeo.setAttribute('color', new THREE.BufferAttribute(colBuf, 3));
    const extMat = new THREE.LineBasicMaterial({ vertexColors: true, clippingPlanes: this.clipPlanes });
    this.gcodeExtrudeMesh = new THREE.LineSegments(extGeo, extMat);
    this.gcodeExtrudeMesh.position.copy(this.modelCenterOffset);
    this.gcodeGroup.add(this.gcodeExtrudeMesh);

    if (data.travelPositions.length > 0) {
      const trGeo = new THREE.BufferGeometry();
      trGeo.setAttribute('position', new THREE.BufferAttribute(data.travelPositions, 3));
      const trMat = new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.35, clippingPlanes: this.clipPlanes });
      this.gcodeTravelMesh = new THREE.LineSegments(trGeo, trMat);
      this.gcodeTravelMesh.position.copy(this.modelCenterOffset);
      this.gcodeTravelMesh.visible = this.gcodeShowTravel;
      this.gcodeGroup.add(this.gcodeTravelMesh);
    }
    this.gcodeMaxLayer = data.layers.length;
    this.applyGcodeDisplay();
  }

  public setViewMode(mode: ViewMode): void {
    this.viewMode = mode;
    this.applyGcodeDisplay();
  }

  public getGcodeState(): { viewMode: ViewMode; layer: number; layerCount: number; singleLayerOnly: boolean; showTravel: boolean; colorMode: GcodeColorMode } {
    const layerCount = this.gcodeData?.layers.length ?? 0;
    const layer = layerCount > 0 ? Math.max(1, Math.min(layerCount, this.gcodeMaxLayer)) : 1;
    return {
      viewMode: this.viewMode,
      layer,
      layerCount,
      singleLayerOnly: this.gcodeSingleLayerOnly,
      showTravel: this.gcodeShowTravel,
      colorMode: this.gcodeColorMode,
    };
  }

  public setGcodeViewState(opts: { maxLayer?: number; singleLayerOnly?: boolean; showTravel?: boolean; colorMode?: GcodeColorMode }): { layer: number; layerCount: number } {
    const layerCount = this.gcodeData?.layers.length ?? 0;
    if (typeof opts.maxLayer === 'number') {
      const requested = Math.max(1, Math.round(opts.maxLayer));
      this.gcodeMaxLayer = layerCount > 0 ? Math.min(layerCount, requested) : requested;
    }
    if (typeof opts.singleLayerOnly === 'boolean') this.gcodeSingleLayerOnly = opts.singleLayerOnly;
    if (typeof opts.showTravel === 'boolean') this.gcodeShowTravel = opts.showTravel;
    if (opts.colorMode && opts.colorMode !== this.gcodeColorMode) {
      this.gcodeColorMode = opts.colorMode;
      if (this.gcodeExtrudeMesh && this.gcodeData) {
        const colBuf = this.gcodeColorMode === 'filament' ? this.gcodeData.extrudeFilamentColors : this.gcodeData.extrudeFeatureColors;
        this.gcodeExtrudeMesh.geometry.setAttribute('color', new THREE.BufferAttribute(colBuf, 3));
      }
    }
    this.applyGcodeDisplay();
    return {
      layer: layerCount > 0 ? Math.max(1, Math.min(layerCount, this.gcodeMaxLayer)) : 1,
      layerCount,
    };
  }

  private applyGcodeDisplay(): void {
    const showingLayers = this.viewMode === 'layers' && this.gcodeData !== null && this.gcodeExtrudeMesh !== null;
    this.gcodeGroup.visible = showingLayers;
    this.modelPivot.visible = !showingLayers;
    this.edgeLinesGroup.visible = !showingLayers;
    this.overhangGroup.visible = !showingLayers;
    this.clipCapGroup.visible = !showingLayers;
    this.edgeBandingGroup.visible = !showingLayers;
    if (this.openEdgeLines) {
      this.openEdgeLines.visible = !showingLayers && this.overlays.openEdges;
    }
    this.requestRender();
    if (!showingLayers || !this.gcodeData || !this.gcodeExtrudeMesh) return;
    const layers = this.gcodeData.layers;
    const idx = Math.max(0, Math.min(layers.length - 1, this.gcodeMaxLayer - 1));
    this.gcodeMaxLayer = idx + 1;
    const cur = layers[idx];
    if (this.gcodeSingleLayerOnly) {
      this.gcodeExtrudeMesh.geometry.setDrawRange(cur.extrudeVertexStart, cur.extrudeVertexCount);
      if (this.gcodeTravelMesh) {
        this.gcodeTravelMesh.visible = this.gcodeShowTravel;
        this.gcodeTravelMesh.geometry.setDrawRange(cur.travelVertexStart, cur.travelVertexCount);
      }
    } else {
      this.gcodeExtrudeMesh.geometry.setDrawRange(0, cur.extrudeVertexStart + cur.extrudeVertexCount);
      if (this.gcodeTravelMesh) {
        this.gcodeTravelMesh.visible = this.gcodeShowTravel;
        this.gcodeTravelMesh.geometry.setDrawRange(0, cur.travelVertexStart + cur.travelVertexCount);
      }
    }
  }

  private resolveActivePlate(): { w: number; d: number; h: number; label: string; surface: Exclude<BuildPlateSurface, 'auto'>; surfaceLabel: string } | null {
    const preset = this.overlays.buildPlate;
    if (preset === 'off') return null;
    const mf = this.loaded?.threeMf;
    const pr = this.loaded?.print;
    const detectedBed = mf?.bedSizeMm || pr?.bedSizeMm;
    const detectedType = (mf?.bedType || pr?.bedType || '').toLowerCase();
    let surface: Exclude<BuildPlateSurface, 'auto'> = this.overlays.buildPlateSurface === 'auto'
      ? (detectedType.includes('textured') ? 'textured_pei'
        : detectedType.includes('cool') || detectedType.includes('supertack') ? 'cool_plate'
          : detectedType.includes('engineering') ? 'engineering'
            : detectedType.includes('smooth') || detectedType.includes('hot') ? 'smooth_pei'
              : 'textured_pei')
      : this.overlays.buildPlateSurface;
    const surfaceNames: Record<Exclude<BuildPlateSurface, 'auto'>, string> = {
      textured_pei: 'Textured PEI Plate',
      smooth_pei: 'Smooth PEI / High Temp',
      cool_plate: 'Cool / SuperTack Plate',
      engineering: 'Engineering Plate',
    };
    const surfaceLabel = this.overlays.buildPlateSurface === 'auto' && (mf?.bedType || pr?.bedType) ? (mf?.bedType || pr?.bedType)! : surfaceNames[surface];
    if (preset === 'auto') {
      if (detectedBed) {
        const [bw, bd, bh] = detectedBed;
        if (Number.isFinite(bw) && Number.isFinite(bd) && Number.isFinite(bh) && bw >= 10 && bw <= 2000 && bd >= 10 && bd <= 2000 && bh >= 10 && bh <= 2000) {
          return { w: bw, d: bd, h: bh, label: (mf?.printerModel || pr?.printerModel || `${bw}×${bd} mm`), surface, surfaceLabel };
        }
      }
      const pid = mf?.printerModelId || '';
      const pname = (mf?.printerModel || pr?.printerModel || '').toLowerCase();
      if (pid === 'N1' || pname.includes('a1 mini')) return { ...PLATE_SPECS.a1mini, surface, surfaceLabel };
      if (pid === 'O1D' || pname.includes('h2d')) return { ...PLATE_SPECS.h2d, surface, surfaceLabel };
      if (['N2S', 'C11', 'C12', 'C13', 'BL-P001', 'BL-P002'].includes(pid) || pname.includes('bambu')) return { ...PLATE_SPECS.bambu256, surface, surfaceLabel };
      if (pname.includes('prusa') || pname.includes('mk4') || pname.includes('core one')) return { ...PLATE_SPECS.prusa, surface, surfaceLabel };
      if (pname.includes('voron')) return { ...PLATE_SPECS.voron300, surface, surfaceLabel };
      return null;
    }
    const spec = PLATE_SPECS[preset];
    return spec ? { ...spec, surface, surfaceLabel } : null;
  }

  public getBuildPlateFit(): BuildPlateFitInfo | null {
    const plate = this.resolveActivePlate();
    if (!plate || !this.loaded) return null;
    const box = this.getVisibleModelBox();
    const overflow: string[] = [];
    const tol = 0.5;
    if (!box.isEmpty()) {
      const minX = box.min.x;
      const maxX = box.max.x;
      const minD = this.upAxis === 'z' ? box.min.y : box.min.z;
      const maxD = this.upAxis === 'z' ? box.max.y : box.max.z;
      const minH = this.upAxis === 'z' ? box.min.z : box.min.y;
      const maxH = this.upAxis === 'z' ? box.max.z : box.max.y;
      if (this.loaded.preserveBedCoordinates) {
        if (minX < -tol || maxX > plate.w + tol) overflow.push('X');
        if (minD < -tol || maxD > plate.d + tol) overflow.push('Y');
        if (minH < -tol || maxH > plate.h + tol) overflow.push('Z');
      } else {
        const halfW = plate.w * 0.5;
        const halfD = plate.d * 0.5;
        if (minX < -halfW - tol || maxX > halfW + tol) overflow.push('X');
        if (minD < -halfD - tol || maxD > halfD + tol) overflow.push('Y');
        if (minH < -tol || maxH > plate.h + tol) overflow.push('Z');
      }
    } else if (this.loaded.partObjects.size === 0) {
      const dims = this.loaded.stats.dimensionsMm;
      if (dims[0] > plate.w + tol) overflow.push('X');
      if (dims[1] > plate.d + tol) overflow.push('Y');
      if (dims[2] > plate.h + tol) overflow.push('Z');
    }
    return {
      plateLabel: plate.label,
      surfaceLabel: plate.surfaceLabel,
      bedSizeMm: [plate.w, plate.d, plate.h],
      fits: overflow.length === 0,
      overflowAxes: overflow,
    };
  }

  private rebuildOverhangs(): void {
    this.clearGroupWithDispose(this.overhangGroup);
    if (!this.loaded || !this.overlays.overhangs) return;
    const bounds = this.getModelWorldBounds();
    const bedMin = this.upAxis === 'z' ? bounds.min[2] : bounds.min[1];
    const mat = new THREE.MeshBasicMaterial({
      color: 0xef4444,
      transparent: true,
      opacity: 0.72,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      clippingPlanes: this.clipPlanes,
    });
    let usedMat = false;
    this.loaded.root.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh) || !this.isObjectChainVisible(obj)) return;
      const geo = buildOverhangGeometry(obj, this.overlays.overhangAngleDeg, this.upAxis, bedMin);
      if (!geo) return;
      const ov = new THREE.Mesh(geo, mat);
      ov.applyMatrix4(obj.matrixWorld);
      this.overhangGroup.add(ov);
      usedMat = true;
    });
    if (!usedMat) mat.dispose();
  }

  private rebuildOpenEdgeLines(): void {
    this.disposeOpenEdgeLines();
    if (!this.loaded || !this.overlays.openEdges) return;
    const verts = this.loaded.stats.openEdgePositions;
    if (!verts || verts.length < 6) return;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(verts, 3));
    const mat = new THREE.LineBasicMaterial({ color: 0xef4444, depthTest: false });
    this.openEdgeLines = new THREE.LineSegments(geo, mat);
    this.openEdgeLines.position.copy(this.modelCenterOffset);
    this.openEdgeLines.renderOrder = 950;
    const showingLayers = this.viewMode === 'layers' && this.gcodeData !== null && this.gcodeExtrudeMesh !== null;
    this.openEdgeLines.visible = !showingLayers && this.overlays.openEdges;
    this.scene.add(this.openEdgeLines);
  }

  private disposeOpenEdgeLines(): void {
    if (!this.openEdgeLines) return;
    this.scene.remove(this.openEdgeLines);
    this.openEdgeLines.geometry.dispose();
    (this.openEdgeLines.material as THREE.Material).dispose();
    this.openEdgeLines = null;
  }

  private orientFloorObject(obj: THREE.Object3D, zOffset: number): void {
    if (this.upAxis === 'z') {
      obj.rotation.set(0, 0, 0);
      obj.position.set(0, 0, zOffset);
    } else {
      obj.rotation.x = -Math.PI / 2;
      obj.position.set(0, zOffset, 0);
    }
  }

  private rebuildOverlays(): void {
    this.clearGroupWithDispose(this.overlayGroup);
    const isDark = this.theme === 'dark';
    const plate = this.resolveActivePlate();
    const bedOrigin = this.loaded?.preserveBedCoordinates && plate
      ? { x: plate.w * 0.5, y: plate.d * 0.5 }
      : { x: 0, y: 0 };

    if (this.overlays.grid) {
      const rawSize = plate ? Math.max(plate.w, plate.d) : Math.max(200, Math.min(1e7, this.modelBaseRadius * 3));
      const rawStep = Math.max(10, rawSize / 100);
      const pow10 = Math.pow(10, Math.floor(Math.log10(rawStep)));
      const norm = rawStep / pow10;
      const step = norm <= 1 ? pow10 : norm <= 2 ? 2 * pow10 : norm <= 5 ? 5 * pow10 : 10 * pow10;
      const size = Math.max(step * 10, Math.ceil(rawSize / step) * step);
      const divisions = Math.max(10, Math.min(120, Math.round(size / step)));
      const grid = new THREE.GridHelper(
        size,
        divisions,
        isDark ? 0x3b3b3b : 0xcfcfd4,
        isDark ? 0x262626 : 0xe5e5ea,
      );
      const gridOffset = Math.max(0.05, this.modelBaseRadius * 0.0025);
      if (this.upAxis === 'z') {
        grid.rotation.x = Math.PI / 2;
        grid.position.set(bedOrigin.x, bedOrigin.y, -gridOffset);
      } else {
        grid.position.set(bedOrigin.x, -gridOffset, bedOrigin.y);
      }
      this.overlayGroup.add(grid);
    }

    if (this.overlays.axes) {
      const axisLen = Math.max(25, Math.min(80, this.modelBaseRadius * 0.65));
      const axes = new THREE.AxesHelper(axisLen);
      axes.position.set(0, 0, 0.03);
      this.overlayGroup.add(axes);
    }

    if (plate) {
      const geo = new THREE.BoxGeometry(plate.w, plate.d, plate.h);
      const edges = new THREE.EdgesGeometry(geo);
      geo.dispose();
      const mat = new THREE.LineBasicMaterial({
        color: isDark ? 0x60a5fa : 0x0169cc,
        transparent: true,
        opacity: 0.45,
      });
      const frame = new THREE.LineSegments(edges, mat);
      if (this.upAxis === 'z') {
        frame.position.set(bedOrigin.x, bedOrigin.y, plate.h * 0.5);
      } else {
        frame.rotation.x = -Math.PI / 2;
        frame.position.set(bedOrigin.x, plate.h * 0.5, bedOrigin.y);
      }
      this.overlayGroup.add(frame);

      const floorGeo = new THREE.PlaneGeometry(plate.w, plate.d);
      const plateTex = createBuildPlateTexture(plate.w, plate.d, plate.surface, isDark, `${plate.w}×${plate.d} · ${plate.surfaceLabel}`);
      const floorMat = new THREE.MeshStandardMaterial({
        color: plateTex ? 0xffffff : (isDark ? 0x2a2a2a : 0xd4d4d8),
        map: plateTex,
        roughness: plate.surface === 'textured_pei' ? 0.85 : 0.48,
        metalness: plate.surface === 'textured_pei' ? 0.18 : 0.08,
        transparent: true,
        opacity: plateTex ? 0.92 : 0.45,
        side: THREE.DoubleSide,
      });
      const floor = new THREE.Mesh(floorGeo, floorMat);
      const floorOffset = Math.max(0.12, this.modelBaseRadius * 0.005);
      this.orientFloorObject(floor, -floorOffset);
      if (this.upAxis === 'z') floor.position.set(bedOrigin.x, bedOrigin.y, -floorOffset);
      else floor.position.set(bedOrigin.x, -floorOffset, bedOrigin.y);
      this.overlayGroup.add(floor);
    }

    if (this.overlays.bbox && this.loaded) {
      const box = this.getVisibleModelBox();
      if (!box.isEmpty()) {
        const helper = new THREE.Box3Helper(box, new THREE.Color(isDark ? 0x9ca3af : 0x52525b));
        this.overlayGroup.add(helper);
      }
    }
    this.requestRender();
  }

  public setClipping(next: ClippingState): void {
    this.clipping = {
      x: { ...next.x },
      y: { ...next.y },
      z: { ...next.z },
      solidCap: next.solidCap,
    };
    this.rebuildClippingPlanes();
  }

  public getModelWorldBounds(): { min: [number, number, number]; max: [number, number, number] } {
    if (!this.loaded) {
      return { min: [-50, -50, 0], max: [50, 50, 100] };
    }
    const box = this.getVisibleModelBox();
    if (box.isEmpty()) {
      return { min: [-50, -50, 0], max: [50, 50, 100] };
    }
    return {
      min: [box.min.x, box.min.y, box.min.z],
      max: [box.max.x, box.max.y, box.max.z],
    };
  }

  private rebuildClippingPlanes(): void {
    const planes: THREE.Plane[] = [];
    const axes: Array<['x' | 'y' | 'z', THREE.Vector3]> = [
      ['x', new THREE.Vector3(-1, 0, 0)],
      ['y', new THREE.Vector3(0, -1, 0)],
      ['z', new THREE.Vector3(0, 0, -1)],
    ];
    for (const [axis, baseNormal] of axes) {
      const cfg = this.clipping[axis];
      if (!cfg.enabled) continue;
      const n = baseNormal.clone();
      let c = cfg.positionMm;
      if (cfg.flipped) {
        n.negate();
        c = -cfg.positionMm;
      }
      planes.push(new THREE.Plane(n, c));
    }
    this.clipPlanes = planes;
    this.applyShading();
    this.rebuildOverhangs();
    this.rebuildClipCaps();
    for (const mesh of [this.gcodeExtrudeMesh, this.gcodeTravelMesh]) {
      if (mesh && mesh.material instanceof THREE.Material) {
        mesh.material.clippingPlanes = planes;
        mesh.material.needsUpdate = true;
      }
    }
    this.applyGcodeDisplay();
  }

  private rebuildClipCaps(): void {
    this.clearGroupWithDispose(this.clipCapGroup);
    if (!this.loaded || !this.clipping.solidCap || this.clipPlanes.length === 0) return;
    if (this.shading === 'wireframe' || this.shading === 'xray') return;
    if (this.loaded.format === 'ply' && this.plyRenderAsPoints) return;
    if (!isManifoldSolidCapEligible(this.loaded.stats.manifold, this.loaded.isPointCloud)) return;

    const bounds = this.getModelWorldBounds();
    const sizeX = Math.max(bounds.max[0] - bounds.min[0], 10);
    const sizeY = Math.max(bounds.max[1] - bounds.min[1], 10);
    const sizeZ = Math.max(bounds.max[2] - bounds.min[2], 10);
    const planeSize = Math.max(sizeX, sizeY, sizeZ) * 2.5;
    const center = new THREE.Vector3(
      (bounds.min[0] + bounds.max[0]) * 0.5,
      (bounds.min[1] + bounds.max[1]) * 0.5,
      (bounds.min[2] + bounds.max[2]) * 0.5,
    );
    const capColor = this.theme === 'dark' ? 0x60a5fa : 0x2563eb;

    const visibleMeshes: THREE.Mesh[] = [];
    this.loaded.root.traverse((obj) => {
      if (obj instanceof THREE.Mesh && this.isObjectChainVisible(obj)) {
        obj.updateWorldMatrix(true, false);
        visibleMeshes.push(obj);
      }
    });
    if (visibleMeshes.length === 0) return;

    this.clipPlanes.forEach((plane, pIdx) => {
      const otherPlanes = this.clipPlanes.filter((_, idx) => idx !== pIdx);
      const baseOrder = 10 + pIdx * 4;

      // Each stencil pair clips strictly against its own plane so intersecting planes
      // preserve exact independent winding counts.
      const backMat = new THREE.MeshBasicMaterial({
        depthWrite: false,
        depthTest: false,
        colorWrite: false,
        side: THREE.BackSide,
        clippingPlanes: [plane],
        stencilWrite: true,
        stencilFunc: THREE.AlwaysStencilFunc,
        stencilFail: THREE.IncrementWrapStencilOp,
        stencilZFail: THREE.IncrementWrapStencilOp,
        stencilZPass: THREE.IncrementWrapStencilOp,
      });
      const frontMat = new THREE.MeshBasicMaterial({
        depthWrite: false,
        depthTest: false,
        colorWrite: false,
        side: THREE.FrontSide,
        clippingPlanes: [plane],
        stencilWrite: true,
        stencilFunc: THREE.AlwaysStencilFunc,
        stencilFail: THREE.DecrementWrapStencilOp,
        stencilZFail: THREE.DecrementWrapStencilOp,
        stencilZPass: THREE.DecrementWrapStencilOp,
      });

      for (const obj of visibleMeshes) {
        const backMesh = new THREE.Mesh(obj.geometry, backMat);
        backMesh.userData.sharedGeometry = true;
        backMesh.applyMatrix4(obj.matrixWorld);
        backMesh.renderOrder = baseOrder;
        this.clipCapGroup.add(backMesh);

        const frontMesh = new THREE.Mesh(obj.geometry, frontMat);
        frontMesh.userData.sharedGeometry = true;
        frontMesh.applyMatrix4(obj.matrixWorld);
        frontMesh.renderOrder = baseOrder + 1;
        this.clipCapGroup.add(frontMesh);
      }

      const capGeo = new THREE.PlaneGeometry(planeSize, planeSize);
      const capMat = new THREE.MeshStandardMaterial({
        color: capColor,
        roughness: 0.72,
        metalness: 0.05,
        side: THREE.DoubleSide,
        clippingPlanes: otherPlanes,
        stencilWrite: true,
        stencilRef: 0,
        stencilFunc: THREE.NotEqualStencilFunc,
        stencilFail: THREE.ReplaceStencilOp,
        stencilZFail: THREE.ReplaceStencilOp,
        stencilZPass: THREE.ReplaceStencilOp,
      });
      const capMesh = new THREE.Mesh(capGeo, capMat);
      const coplanar = new THREE.Vector3();
      plane.projectPoint(center, coplanar);
      capMesh.position.copy(coplanar);
      capMesh.lookAt(coplanar.clone().add(plane.normal));
      capMesh.renderOrder = baseOrder + 2;
      capMesh.onAfterRender = (r) => {
        r.clearStencil();
      };
      this.clipCapGroup.add(capMesh);
    });
  }

  public setExplode(amount: number): void {
    this.explodeAmount = THREE.MathUtils.clamp(amount, 0, 1);
    if (!this.loaded) return;
    const maxShift = this.modelBaseRadius * 0.85;
    this.modelPivot.updateMatrixWorld(true);
    for (const [id, obj] of this.loaded.partObjects.entries()) {
      const base = this.loaded.baselinePartTransforms.get(id);
      const dir = this.partExplodeDirs.get(id);
      if (base && dir) {
        obj.position.copy(base.position);
        if (this.explodeAmount > 0 && obj.parent) {
          obj.parent.updateMatrixWorld(true);
          const worldBase = base.position.clone().applyMatrix4(obj.parent.matrixWorld);
          worldBase.addScaledVector(dir, this.explodeAmount * maxShift);
          const invParent = obj.parent.matrixWorld.clone().invert();
          obj.position.copy(worldBase.applyMatrix4(invParent));
        }
      }
    }
    this.applyShading();
    this.rebuildOverhangs();
    this.rebuildClipCaps();
    this.requestRender();
  }

  public setPartVisibility(partId: string, visible: boolean): void {
    const obj = this.loaded?.partObjects.get(partId);
    if (!obj) return;
    this.partVisibility.set(partId, visible);
    obj.visible = visible;
    this.applyShading();
    this.rebuildOverlays();
    this.rebuildOverhangs();
    this.rebuildClipCaps();
  }

  public isolatePart(partId: string | null): void {
    if (!this.loaded) return;
    for (const [id, obj] of this.loaded.partObjects.entries()) {
      const vis = partId === null || id === partId;
      this.partVisibility.set(id, vis);
      obj.visible = vis;
    }
    this.applyShading();
    this.rebuildOverlays();
    this.rebuildOverhangs();
    this.rebuildClipCaps();
  }

  public setActivePlate(plateId: number | null): void {
    this.activePlateId = plateId;
    if (!this.loaded) return;
    for (const [id, obj] of this.loaded.partObjects.entries()) {
      const p = typeof obj.userData.plateId === 'number' ? obj.userData.plateId : 1;
      const vis = plateId === null || p === plateId;
      this.partVisibility.set(id, vis);
      obj.visible = vis;
    }
    this.applyShading();
    this.rebuildOverlays();
    this.rebuildOverhangs();
    this.rebuildClipCaps();
    this.fitView(true);
  }

  public selectPart(partId: string | null): void {
    this.selectedPartId = partId;
    this.applyShading();
    this.callbacks.onPartSelected?.(partId);
  }

  private frameBox(box: THREE.Box3, padding: number, animate: boolean): void {
    const center = new THREE.Vector3();
    const sphere = new THREE.Sphere();
    box.getCenter(center);
    box.getBoundingSphere(sphere);
    const radius = Math.max(sphere.radius, 1);
    const cam = this.activeCamera;
    const dir = new THREE.Vector3().subVectors(cam.position, this.target);
    if (dir.lengthSq() < 1e-6) dir.set(1, -1, 0.78);
    dir.normalize();
    const { dist, orthoHalfHeight } = computeFitDistance(radius, this.perspCamera.fov, this.perspCamera.aspect, padding);
    const toPos = center.clone().addScaledVector(dir, dist);
    this.flyTo(toPos, center, this.navMode === 'turntable' ? this.worldUp : cam.up.clone(), orthoHalfHeight, animate);
  }

  private raycastVisibleModel(ndc: THREE.Vector2): THREE.Intersection[] {
    this.raycaster.setFromCamera(ndc, this.activeCamera);
    return this.raycaster.intersectObject(this.modelPivot, true).filter((h) => {
      if (this.isPointClipped(h.point)) return false;
      return h.object instanceof THREE.Mesh && this.isObjectChainVisible(h.object);
    });
  }

  public focusPart(partId: string, animate: boolean): boolean {
    const obj = this.loaded?.partObjects.get(partId);
    if (!obj) return false;
    obj.updateWorldMatrix(true, true);
    const box = new THREE.Box3().setFromObject(obj);
    if (box.isEmpty()) return false;
    this.frameBox(box, 1.32, animate);
    return true;
  }

  public getPartWorldBounds(partId: string): { min: [number, number, number]; max: [number, number, number] } | null {
    const obj = this.loaded?.partObjects.get(partId);
    if (!obj) return null;
    obj.updateWorldMatrix(true, true);
    const box = new THREE.Box3().setFromObject(obj);
    if (box.isEmpty()) return null;
    const r1 = (n: number) => Math.round(n * 10) / 10;
    return {
      min: [r1(box.min.x), r1(box.min.y), r1(box.min.z)],
      max: [r1(box.max.x), r1(box.max.y), r1(box.max.z)],
    };
  }

  public getCameraSnapshot(): CameraSnapshot {
    const cam = this.activeCamera;
    const r3 = (n: number) => Math.round(n * 1000) / 1000;
    return {
      position: [r3(cam.position.x), r3(cam.position.y), r3(cam.position.z)],
      target: [r3(this.target.x), r3(this.target.y), r3(this.target.z)],
      up: [r3(cam.up.x), r3(cam.up.y), r3(cam.up.z)],
      projection: this.projection,
      orthoHalfHeight: r3(this.orthoHalfHeight),
    };
  }

  public restoreCameraSnapshot(snap: CameraSnapshot, animate = true): void {
    if (snap.projection !== this.projection) {
      this.setProjection(snap.projection);
    }
    this.flyTo(
      new THREE.Vector3(...snap.position),
      new THREE.Vector3(...snap.target),
      new THREE.Vector3(...snap.up).normalize(),
      snap.orthoHalfHeight,
      animate,
    );
  }

  public getViewSignature(): string {
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    const cam = this.activeCamera;
    const q = (n: number) => Math.round(n * 10);
    return [
      w, h, this.projection,
      q(cam.position.x), q(cam.position.y), q(cam.position.z),
      q(this.target.x), q(this.target.y), q(this.target.z),
      q(cam.up.x * 10), q(cam.up.y * 10), q(cam.up.z * 10),
      this.projection === 'orthographic' ? q(this.orthoHalfHeight) : 0,
    ].join(',');
  }

  private computeScreenPercent(rect: ScreenRect): ScreenPercentBounds {
    const w = Math.max(this.container.clientWidth, 1);
    const h = Math.max(this.container.clientHeight, 1);
    const clampPct = (v: number) => Math.max(0, Math.min(100, Math.round(v * 10) / 10));
    return {
      left: clampPct((rect.left / w) * 100),
      top: clampPct((rect.top / h) * 100),
      right: clampPct(((rect.left + rect.width) / w) * 100),
      bottom: clampPct(((rect.top + rect.height) / h) * 100),
    };
  }

  public projectPartScreenRect(partId: string): ScreenRect | null {
    const partRoot = this.loaded?.partObjects.get(partId);
    if (!partRoot || !this.isObjectChainVisible(partRoot)) return null;
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    if (w <= 0 || h <= 0) return null;
    const viewW = this.isSplitCompare() ? Math.floor(w / 2) : w;
    this.activeCamera.updateMatrixWorld();
    partRoot.updateWorldMatrix(true, true);

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let projectedCount = 0;
    const pt = new THREE.Vector3();

    partRoot.traverse((child) => {
      if (!(child instanceof THREE.Mesh) || !this.isObjectChainVisible(child)) return;
      const pos = child.geometry.getAttribute('position');
      if (!pos || pos.count === 0) return;
      child.updateWorldMatrix(true, false);
      const step = Math.max(1, Math.floor(pos.count / 2048));
      for (let i = 0; i < pos.count; i += step) {
        pt.fromBufferAttribute(pos, i).applyMatrix4(child.matrixWorld);
        if (this.isPointClipped(pt)) continue;
        pt.project(this.activeCamera);
        if (pt.z < -1 || pt.z > 1) continue;
        const sx = (pt.x * 0.5 + 0.5) * viewW;
        const sy = (-pt.y * 0.5 + 0.5) * h;
        if (sx < minX) minX = sx;
        if (sx > maxX) maxX = sx;
        if (sy < minY) minY = sy;
        if (sy > maxY) maxY = sy;
        projectedCount++;
      }
    });

    if (projectedCount === 0 || !Number.isFinite(minX)) return null;
    const pad = 4;
    const left = Math.max(4, Math.min(viewW - 20, minX - pad));
    const top = Math.max(4, Math.min(h - 20, minY - pad));
    const right = Math.max(left + 16, Math.min(viewW - 4, maxX + pad));
    const bottom = Math.max(top + 16, Math.min(h - 4, maxY + pad));
    return { left, top, width: right - left, height: bottom - top };
  }

  private pickDetailedHit(clientX: number, clientY: number): {
    point: THREE.Vector3;
    normal: THREE.Vector3 | null;
    overhangDeg: number | null;
    partId: string | null;
    localX: number;
    localY: number;
  } | null {
    if (!this.loaded || this.viewMode === 'layers') return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const region = mapClientToViewport(clientX, clientY, rect, this.isSplitCompare());
    if (region.side !== 'primary') return null;
    const hits = this.raycastVisibleModel(region.ndc);
    if (hits.length === 0) return null;
    const hit = hits[0];
    const partId = this.findPartId(hit.object);
    let worldNormal: THREE.Vector3 | null = null;
    let overhangDeg: number | null = null;
    if (hit.face && hit.object instanceof THREE.Mesh) {
      const normalMat = new THREE.Matrix3().getNormalMatrix(hit.object.matrixWorld);
      worldNormal = hit.face.normal.clone().applyMatrix3(normalMat).normalize();
      const upDot = worldNormal.dot(this.worldUp);
      if (upDot < -0.01) {
        overhangDeg = Math.round((Math.acos(THREE.MathUtils.clamp(-upDot, -1, 1)) * 180) / Math.PI);
        overhangDeg = Math.max(0, 90 - overhangDeg);
      } else {
        overhangDeg = 0;
      }
    }
    return {
      point: hit.point.clone(),
      normal: worldNormal,
      overhangDeg,
      partId,
      localX: clientX - rect.left,
      localY: clientY - rect.top,
    };
  }

  public hoverAnnotationAt(clientX: number, clientY: number, granularity: AnnotationGranularity): HoverTargetInfo | null {
    const hit = this.pickDetailedHit(clientX, clientY);
    if (!hit) return null;
    const part = hit.partId ? this.loaded?.parts.find((p) => p.id === hit.partId) : undefined;
    const r1 = (n: number) => Math.round(n * 10) / 10;
    if (granularity === 'object' && part) {
      const box = this.projectPartScreenRect(part.id);
      if (box) {
        return {
          kind: 'object',
          partId: part.id,
          label: part.name,
          detail: part.dimensionsMm[0] + ' × ' + part.dimensionsMm[1] + ' × ' + part.dimensionsMm[2] + ' mm',
          rect: box,
        };
      }
    }
    const size = 16;
    return {
      kind: 'point',
      partId: part?.id ?? null,
      label: part?.name || 'Surface point',
      detail: 'X ' + r1(hit.point.x) + ' · Y ' + r1(hit.point.y) + ' · Z ' + r1(hit.point.z) + ' mm',
      rect: { left: hit.localX - size / 2, top: hit.localY - size / 2, width: size, height: size },
      point: { x: hit.localX, y: hit.localY },
    };
  }

  public inspectAnnotationAtPoint(
    clientX: number,
    clientY: number,
    granularity: AnnotationGranularity,
  ): { target: AnnotationTarget; rect: ScreenRect; pin: { x: number; y: number }; element: boolean } {
    const stageRect = this.renderer.domElement.getBoundingClientRect();
    const localX = Math.max(4, Math.min(stageRect.width - 4, clientX - stageRect.left));
    const localY = Math.max(4, Math.min(stageRect.height - 4, clientY - stageRect.top));
    const clickSize = 16;
    const fallbackRect: ScreenRect = {
      left: Math.max(4, localX - clickSize / 2),
      top: Math.max(4, localY - clickSize / 2),
      width: clickSize,
      height: clickSize,
    };
    const r1 = (n: number) => Math.round(n * 10) / 10;
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const gcodeLayer = this.viewMode === 'layers' && this.gcodeData ? this.gcodeMaxLayer : undefined;

    const hit = this.pickDetailedHit(clientX, clientY);
    if (!hit) {
      return {
        rect: fallbackRect,
        pin: { x: fallbackRect.left + fallbackRect.width, y: fallbackRect.top },
        element: false,
        target: {
          kind: 'region',
          parts: [],
          ...(gcodeLayer ? { gcodeLayer } : {}),
          screenPercent: this.computeScreenPercent(fallbackRect),
        },
      };
    }
    const part = hit.partId ? this.loaded?.parts.find((p) => p.id === hit.partId) : undefined;
    const pt3: [number, number, number] = [r1(hit.point.x), r1(hit.point.y), r1(hit.point.z)];

    if (granularity === 'object' && part) {
      const box = this.projectPartScreenRect(part.id) ?? fallbackRect;
      return {
        rect: box,
        pin: { x: box.left + box.width, y: box.top },
        element: true,
        target: {
          kind: 'object',
          partId: part.id,
          partName: part.name,
          dimensionsMm: part.dimensionsMm,
          point3dMm: pt3,
          ...(part.material ? { material: part.material } : {}),
          ...(part.color ? { color: part.color } : {}),
          ...(typeof part.plateId === 'number' ? { plateId: part.plateId } : {}),
          screenPercent: this.computeScreenPercent(box),
          box,
        },
      };
    }

    return {
      rect: fallbackRect,
      pin: { x: fallbackRect.left + fallbackRect.width, y: fallbackRect.top },
      element: false,
      target: {
        kind: 'point',
        ...(part ? { partId: part.id, partName: part.name, material: part.material, color: part.color, plateId: part.plateId } : {}),
        point3dMm: pt3,
        ...(hit.normal ? { normal: [r2(hit.normal.x), r2(hit.normal.y), r2(hit.normal.z)] } : {}),
        ...(hit.overhangDeg !== null ? { overhangDeg: hit.overhangDeg } : {}),
        ...(gcodeLayer ? { gcodeLayer } : {}),
        screenPercent: this.computeScreenPercent(fallbackRect),
      },
    };
  }

  public inspectAnnotationRegion(rect: ScreenRect): AnnotationTarget {
    const stageRect = this.renderer.domElement.getBoundingClientRect();
    const hitPartIds = new Set<string>();
    const hitPoints: THREE.Vector3[] = [];
    const gcodeLayer = this.viewMode === 'layers' && this.gcodeData ? this.gcodeMaxLayer : undefined;

    if (this.loaded && this.viewMode !== 'layers') {
      const cols = 5;
      const rows = 5;
      for (let gx = 0; gx < cols; gx++) {
        for (let gy = 0; gy < rows; gy++) {
          const cx = stageRect.left + rect.left + ((gx + 0.5) / cols) * rect.width;
          const cy = stageRect.top + rect.top + ((gy + 0.5) / rows) * rect.height;
          const hit = this.pickDetailedHit(cx, cy);
          if (hit) {
            if (hit.partId) hitPartIds.add(hit.partId);
            hitPoints.push(hit.point);
          }
        }
      }
      const rRight = rect.left + rect.width;
      const rBottom = rect.top + rect.height;
      for (const p of this.loaded.parts) {
        if (!p.visible || hitPartIds.has(p.id)) continue;
        const pb = this.projectPartScreenRect(p.id);
        if (!pb) continue;
        const intersects = pb.left <= rRight && pb.left + pb.width >= rect.left && pb.top <= rBottom && pb.top + pb.height >= rect.top;
        if (intersects) hitPartIds.add(p.id);
      }
    }

    const parts: AnnotationPartSummary[] = [];
    if (this.loaded) {
      for (const p of this.loaded.parts) {
        if (!hitPartIds.has(p.id)) continue;
        parts.push({
          id: p.id,
          name: p.name,
          dimensionsMm: p.dimensionsMm,
          ...(p.material ? { material: p.material } : {}),
          ...(p.color ? { color: p.color } : {}),
          ...(typeof p.plateId === 'number' ? { plateId: p.plateId } : {}),
        });
      }
    }

    let center3d: [number, number, number] | undefined;
    if (hitPoints.length > 0) {
      const sum = new THREE.Vector3();
      for (const pt of hitPoints) sum.add(pt);
      sum.divideScalar(hitPoints.length);
      const r1 = (n: number) => Math.round(n * 10) / 10;
      center3d = [r1(sum.x), r1(sum.y), r1(sum.z)];
    }

    return {
      kind: 'region',
      parts,
      ...(center3d ? { point3dMm: center3d } : {}),
      ...(gcodeLayer ? { gcodeLayer } : {}),
      screenPercent: this.computeScreenPercent(rect),
    };
  }

  public captureAnnotatedImage(
    marks: Array<{ index: number; rect: ScreenRect; pin: { x: number; y: number }; element: boolean }>,
  ): AnnotationImage | null {
    const cssW = this.container.clientWidth;
    const cssH = this.container.clientHeight;
    if (cssW <= 0 || cssH <= 0) return null;
    this.renderFrame();
    const src = this.renderer.domElement;
    const maxEdge = 1280;
    const scale = Math.min(window.devicePixelRatio || 1, maxEdge / Math.max(cssW, cssH, 1));
    const outW = Math.max(1, Math.round(cssW * scale));
    const outH = Math.max(1, Math.round(cssH * scale));
    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(src, 0, 0, outW, outH);

    const sx = outW / cssW;
    const sy = outH / cssH;
    for (const m of marks) {
      const x = m.rect.left * sx;
      const y = m.rect.top * sy;
      const w = m.rect.width * sx;
      const h = m.rect.height * sy;
      ctx.save();
      ctx.strokeStyle = '#3b82f6';
      ctx.lineWidth = Math.max(2, 2 * sx);
      if (m.element) {
        ctx.fillStyle = 'rgba(59, 130, 246, 0.06)';
        ctx.setLineDash([]);
      } else {
        ctx.fillStyle = 'rgba(59, 130, 246, 0.12)';
        ctx.setLineDash([6 * sx, 4 * sx]);
      }
      ctx.fillRect(x, y, w, h);
      ctx.strokeRect(x, y, w, h);
      ctx.restore();

      const px = m.pin.x * sx;
      const py = m.pin.y * sy;
      const r = 12 * sx;
      ctx.save();
      ctx.translate(px, py);
      ctx.beginPath();
      ctx.moveTo(-r, r);
      ctx.lineTo(-r, 0);
      ctx.arc(0, 0, r, Math.PI, Math.PI * 0.5, false);
      ctx.closePath();
      ctx.fillStyle = '#3b82f6';
      ctx.fill();
      ctx.lineWidth = Math.max(2, 2 * sx);
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.font = '600 ' + Math.round(11 * sx) + 'px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(m.index), 0, 0.5 * sx);
      ctx.restore();
    }

    let mimeType = 'image/png';
    let dataUrl = canvas.toDataURL(mimeType);
    if (dataUrl.length > 240_000) {
      mimeType = 'image/jpeg';
      dataUrl = canvas.toDataURL(mimeType, 0.88);
    }
    const comma = dataUrl.indexOf(',');
    if (comma < 0) return null;
    return { data: dataUrl.slice(comma + 1), mimeType };
  }
  public setUpAxis(axis: UpAxis): void {
    if (this.upAxis === axis) return;
    this.upAxis = axis;
    this.perspCamera.up.copy(this.worldUp);
    this.orthoCamera.up.copy(this.worldUp);
    if (this.loaded) {
      const cur = this.loaded;
      this.setModel(cur, false);
    } else {
      this.rebuildOverlays();
    }
  }

  public setProjection(mode: ProjectionMode): void {
    if (this.projection === mode) return;
    if (mode === 'orthographic') {
      this.syncOrthoFromPersp();
    } else {
      this.syncPerspFromOrtho();
    }
    this.projection = mode;
    this.resize();
  }

  public setNavigationMode(mode: NavigationMode): void {
    this.navMode = mode;
    if (mode === 'turntable') {
      this.perspCamera.up.copy(this.worldUp);
      this.orthoCamera.up.copy(this.worldUp);
      this.activeCamera.lookAt(this.target);
    }
  }

  public setTrackpadPreset(preset: TrackpadPreset): void {
    this.trackpadPreset = preset;
  }

  public setMeasureMode(mode: MeasureMode): void {
    this.measureMode = mode;
    this.pendingMeasurePts = [];
    this.snapMesh.visible = false;
    this.callbacks.onPendingMeasurePoints?.(0);
    this.callbacks.onSnapStateChange?.(false, null);
    this.rebuildMeasureVisuals();
  }

  public deleteMeasurement(id: string): void {
    this.measurements = this.measurements.filter((m) => m.id !== id);
    this.callbacks.onMeasurementsChange?.([...this.measurements]);
    if (this.measurements.length === 0) {
      this.lastEmittedLabelCount = 0;
      this.callbacks.onProjectedLabelsChange?.([]);
    }
    this.rebuildMeasureVisuals();
  }

  public clearMeasurements(): void {
    this.measurements = [];
    this.pendingMeasurePts = [];
    this.lastEmittedLabelCount = 0;
    this.callbacks.onMeasurementsChange?.([]);
    this.callbacks.onPendingMeasurePoints?.(0);
    this.callbacks.onProjectedLabelsChange?.([]);
    this.rebuildMeasureVisuals();
  }

  public fitView(animate: boolean): void {
    this.resize();
    if (!this.loaded) {
      this.flyTo(new THREE.Vector3(140, -140, 110), new THREE.Vector3(0, 0, 0), this.worldUp, 65, animate);
      return;
    }
    const box = this.getVisibleModelBox();
    if (box.isEmpty()) return;
    this.frameBox(box, 1.18, animate);
  }

  public setViewPreset(preset: CameraViewPreset, animate: boolean): void {
    this.resize();
    const box = this.loaded ? this.getVisibleModelBox() : new THREE.Box3(new THREE.Vector3(-25, -25, 0), new THREE.Vector3(25, 25, 25));
    const center = new THREE.Vector3();
    const sphere = new THREE.Sphere();
    box.getCenter(center);
    box.getBoundingSphere(sphere);
    const radius = Math.max(sphere.radius, 15);
    const { dist, orthoHalfHeight } = computeFitDistance(radius, this.perspCamera.fov, this.perspCamera.aspect, 1.2);

    const zUp = this.upAxis === 'z';
    const dir = new THREE.Vector3(1, -1, 0.78);
    let up = this.worldUp;

    if (zUp) {
      switch (preset) {
        case 'iso': dir.set(1, -1, 0.78); break;
        case 'front': dir.set(0, -1, 0); break;
        case 'back': dir.set(0, 1, 0); break;
        case 'right': dir.set(1, 0, 0); break;
        case 'left': dir.set(-1, 0, 0); break;
        case 'top': dir.set(0, 0, 1); up = new THREE.Vector3(0, 1, 0); break;
        case 'bottom': dir.set(0, 0, -1); up = new THREE.Vector3(0, -1, 0); break;
      }
    } else {
      switch (preset) {
        case 'iso': dir.set(1, 0.78, 1); break;
        case 'front': dir.set(0, 0, 1); break;
        case 'back': dir.set(0, 0, -1); break;
        case 'right': dir.set(1, 0, 0); break;
        case 'left': dir.set(-1, 0, 0); break;
        case 'top': dir.set(0, 1, 0); up = new THREE.Vector3(0, 0, -1); break;
        case 'bottom': dir.set(0, -1, 0); up = new THREE.Vector3(0, 0, 1); break;
      }
    }
    dir.normalize();
    const toPos = center.clone().addScaledVector(dir, dist);
    this.flyTo(toPos, center, up, orthoHalfHeight, animate);
  }

  public setCameraPose(position: [number, number, number], target: [number, number, number]): void {
    this.flyTo(new THREE.Vector3(...position), new THREE.Vector3(...target), this.worldUp, this.orthoHalfHeight, false);
  }

  public getCameraState(): { position: [number, number, number]; target: [number, number, number]; projection: ProjectionMode } {
    const p = this.activeCamera.position;
    return {
      position: [Math.round(p.x * 100) / 100, Math.round(p.y * 100) / 100, Math.round(p.z * 100) / 100],
      target: [Math.round(this.target.x * 100) / 100, Math.round(this.target.y * 100) / 100, Math.round(this.target.z * 100) / 100],
      projection: this.projection,
    };
  }

  public capturePNG(transparent: boolean): string {
    const prevBg = this.scene.background;
    const prevCmpBg = this.compareScene.background;
    if (transparent) {
      this.scene.background = null;
      this.compareScene.background = null;
      this.renderer.setClearAlpha(0);
    }
    this.renderFrame();
    const dataUrl = this.renderer.domElement.toDataURL('image/png');
    if (transparent) {
      this.scene.background = prevBg;
      this.compareScene.background = prevCmpBg;
      this.renderer.setClearAlpha(1);
      this.renderFrame();
    }
    return dataUrl;
  }

  private stopActiveRecording(): void {
    if (this.activeRecorder && this.activeRecorder.state !== 'inactive') {
      try { this.activeRecorder.stop(); } catch {}
    }
    this.activeRecorder = null;
    if (this.activeMediaStream) {
      for (const track of this.activeMediaStream.getTracks()) track.stop();
      this.activeMediaStream = null;
    }
  }

  public async recordTurntableWebM(durationMs = 3000): Promise<Blob> {
    const canvas = this.renderer.domElement as HTMLCanvasElement & { captureStream?: (fps?: number) => MediaStream };
    if (!canvas.captureStream || typeof MediaRecorder === 'undefined') {
      throw new Error('Turntable video capture is not supported in this WebView.');
    }
    this.stopActiveRecording();
    const stream = canvas.captureStream(30);
    this.activeMediaStream = stream;
    const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm';
    const rec = new MediaRecorder(stream, { mimeType: mime });
    this.activeRecorder = rec;
    const chunks: BlobPart[] = [];
    rec.ondataavailable = (ev) => { if (ev.data.size > 0) chunks.push(ev.data); };

    const startPos = this.activeCamera.position.clone().sub(this.target);
    const up = this.worldUp;
    const startTime = performance.now();

    const releaseTracks = () => {
      for (const track of stream.getTracks()) track.stop();
      if (this.activeMediaStream === stream) this.activeMediaStream = null;
      if (this.activeRecorder === rec) this.activeRecorder = null;
    };

    return new Promise<Blob>((resolve, reject) => {
      rec.onerror = () => {
        releaseTracks();
        reject(new Error('Turntable recording failed.'));
      };
      rec.onstop = () => {
        releaseTracks();
        resolve(new Blob(chunks, { type: 'video/webm' }));
      };
      rec.start();
      const step = () => {
        const t = Math.min(1, (performance.now() - startTime) / durationMs);
        const angle = t * Math.PI * 2;
        const rotated = startPos.clone().applyAxisAngle(up, angle);
        this.perspCamera.position.copy(this.target).add(rotated);
        this.perspCamera.lookAt(this.target);
        this.orthoCamera.position.copy(this.perspCamera.position);
        this.orthoCamera.lookAt(this.target);
        this.renderFrame();
        if (t < 1 && !this.disposed) {
          requestAnimationFrame(step);
        } else if (rec.state !== 'inactive') {
          rec.stop();
        }
      };
      requestAnimationFrame(step);
    });
  }

  private flyTo(toPos: THREE.Vector3, toTarget: THREE.Vector3, toUp: THREE.Vector3, toOrthoHalfH: number, animate: boolean): void {
    const cam = this.activeCamera;
    if (!animate || this.prefersReducedMotion()) {
      this.flight = null;
      this.applyCameraPose(toPos, toTarget, toUp, toOrthoHalfH);
      this.updateCameraProjection();
      return;
    }
    this.flight = {
      startTime: performance.now(),
      durationMs: 300,
      fromPos: cam.position.clone(),
      toPos: toPos.clone(),
      fromTarget: this.target.clone(),
      toTarget: toTarget.clone(),
      fromUp: cam.up.clone(),
      toUp: toUp.clone().normalize(),
      fromOrthoHalfH: this.orthoHalfHeight,
      toOrthoHalfH: Math.max(toOrthoHalfH, 1),
    };
    this.requestRender();
  }

  private orbitBy(dx: number, dy: number): void {
    this.flight = null;
    const cam = this.activeCamera;
    const offset = cam.position.clone().sub(this.target);
    const rotSpeed = 0.0065;

    if (this.navMode === 'turntable') {
      const next = computeTurntableOrbit(offset, cam.quaternion, this.worldUp, dx, dy, rotSpeed);
      offset.copy(next.offset);
      cam.up.copy(next.up);
    } else {
      const camUp = cam.up.clone().normalize();
      let right = new THREE.Vector3().crossVectors(camUp, offset);
      if (right.lengthSq() < 1e-8) {
        right = new THREE.Vector3(1, 0, 0).applyQuaternion(cam.quaternion).normalize();
      } else {
        right.normalize();
      }
      const qYaw = new THREE.Quaternion().setFromAxisAngle(camUp, -dx * rotSpeed);
      const qPitch = new THREE.Quaternion().setFromAxisAngle(right, -dy * rotSpeed);
      const q = qYaw.multiply(qPitch);
      offset.applyQuaternion(q);
      cam.up.applyQuaternion(q).normalize();
    }
    cam.position.copy(this.target).add(offset);
    cam.lookAt(this.target);
    this.syncOtherCamera();
  }

  private panBy(dx: number, dy: number): void {
    this.flight = null;
    const cam = this.activeCamera;
    const h = Math.max(this.container.clientHeight, 1);
    let worldPerPixel: number;
    if (this.projection === 'orthographic') {
      worldPerPixel = (this.orthoHalfHeight * 2) / h;
    } else {
      const dist = cam.position.distanceTo(this.target);
      worldPerPixel = (2 * dist * Math.tan(THREE.MathUtils.degToRad(this.perspCamera.fov * 0.5))) / h;
    }
    const forward = new THREE.Vector3().subVectors(this.target, cam.position).normalize();
    const right = new THREE.Vector3().crossVectors(forward, cam.up).normalize();
    const up = new THREE.Vector3().crossVectors(right, forward).normalize();
    const move = new THREE.Vector3()
      .addScaledVector(right, -dx * worldPerPixel)
      .addScaledVector(up, dy * worldPerPixel);
    cam.position.add(move);
    this.target.add(move);
    cam.lookAt(this.target);
    this.syncOtherCamera();
  }

  private isPointClipped(pt: THREE.Vector3): boolean {
    return this.clipPlanes.some((pl) => pl.distanceToPoint(pt) < -1e-4);
  }

  private zoomToCursor(clientX: number, clientY: number, delta: number): void {
    this.flight = null;
    const factor = Math.exp(THREE.MathUtils.clamp(delta, -0.5, 0.5));
    const rect = this.renderer.domElement.getBoundingClientRect();
    const region = mapClientToViewport(clientX, clientY, rect, this.isSplitCompare());
    const cam = this.activeCamera;

    this.raycaster.setFromCamera(region.ndc, cam);
    let focusPoint: THREE.Vector3 | null = null;
    const pickRoot = region.side === 'compare' ? this.compareSidePivot : this.modelPivot;
    if ((region.side === 'compare' && this.comparisonLoaded) || (region.side === 'primary' && this.loaded)) {
      const hits = this.raycaster.intersectObject(pickRoot, true).filter((h) => {
        if (!this.isObjectChainVisible(h.object)) return false;
        if (region.side === 'primary' && this.isPointClipped(h.point)) return false;
        return true;
      });
      if (hits.length > 0) focusPoint = hits[0].point.clone();
    }
    if (!focusPoint) {
      const viewDir = new THREE.Vector3();
      cam.getWorldDirection(viewDir);
      const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(viewDir, this.target);
      focusPoint = new THREE.Vector3();
      if (!this.raycaster.ray.intersectPlane(plane, focusPoint)) {
        focusPoint = this.target.clone();
      }
    }

    if (this.projection === 'orthographic') {
      const nextHalf = THREE.MathUtils.clamp(this.orthoHalfHeight * factor, 0.5, 5000);
      const actualFactor = nextHalf / this.orthoHalfHeight;
      this.orthoHalfHeight = nextHalf;
      const shift = new THREE.Vector3().subVectors(focusPoint, this.target).multiplyScalar(1 - actualFactor);
      this.target.add(shift);
      this.orthoCamera.position.add(shift);
      this.orthoCamera.lookAt(this.target);
      this.syncPerspFromOrtho();
      return;
    }

    const curDist = this.perspCamera.position.distanceTo(this.target);
    const nextDist = THREE.MathUtils.clamp(curDist * factor, 1, 8000);
    const actualFactor = nextDist / Math.max(curDist, 1e-4);
    this.perspCamera.position.sub(focusPoint).multiplyScalar(actualFactor).add(focusPoint);
    this.target.sub(focusPoint).multiplyScalar(actualFactor).add(focusPoint);
    this.perspCamera.lookAt(this.target);
    this.syncOtherCamera();
  }

  private syncOtherCamera(): void {
    if (this.projection === 'perspective') {
      this.syncOrthoFromPersp();
    } else {
      this.syncPerspFromOrtho();
    }
  }

  private pickSnappedPoint(
    clientX: number,
    clientY: number,
    allowCompareFocus: boolean,
  ): { point: THREE.Vector3; snapped: boolean; partId: string | null; viewLeft: number; viewWidth: number } | null {
    if (!this.loaded) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const region = mapClientToViewport(clientX, clientY, rect, this.isSplitCompare());
    if (region.side === 'compare') {
      if (!allowCompareFocus || !this.comparisonLoaded) return null;
      this.raycaster.setFromCamera(region.ndc, this.activeCamera);
      const cmpHits = this.raycaster.intersectObject(this.compareSidePivot, true).filter((h) => this.isObjectChainVisible(h.object));
      if (cmpHits.length === 0) return null;
      return { point: cmpHits[0].point.clone(), snapped: false, partId: null, viewLeft: region.viewLeft, viewWidth: region.viewWidth };
    }

    const hits = this.raycastVisibleModel(region.ndc);
    if (hits.length === 0) return null;
    const hit = hits[0];
    const partId = this.findPartId(hit.object);
    if (this.measureMode === 'off' || !(hit.object instanceof THREE.Mesh) || !hit.face) {
      return { point: hit.point.clone(), snapped: false, partId, viewLeft: region.viewLeft, viewWidth: region.viewWidth };
    }

    const pos = hit.object.geometry.getAttribute('position');
    if (!pos) return { point: hit.point.clone(), snapped: false, partId, viewLeft: region.viewLeft, viewWidth: region.viewWidth };
    const va = new THREE.Vector3().fromBufferAttribute(pos, hit.face.a).applyMatrix4(hit.object.matrixWorld);
    const vb = new THREE.Vector3().fromBufferAttribute(pos, hit.face.b).applyMatrix4(hit.object.matrixWorld);
    const vc = new THREE.Vector3().fromBufferAttribute(pos, hit.face.c).applyMatrix4(hit.object.matrixWorld);
    const candidates = [
      va, vb, vc,
      va.clone().add(vb).multiplyScalar(0.5),
      vb.clone().add(vc).multiplyScalar(0.5),
      vc.clone().add(va).multiplyScalar(0.5),
    ].filter((c) => !this.isPointClipped(c));

    let best = hit.point.clone();
    let bestPx = 14;
    let snapped = false;
    for (const c of candidates) {
      const p = c.clone().project(this.activeCamera);
      const sx = rect.left + region.viewLeft + (p.x * 0.5 + 0.5) * region.viewWidth;
      const sy = rect.top + (-p.y * 0.5 + 0.5) * rect.height;
      const d = Math.hypot(sx - clientX, sy - clientY);
      if (d < bestPx) {
        bestPx = d;
        best = c.clone();
        snapped = true;
      }
    }
    return { point: best, snapped, partId, viewLeft: region.viewLeft, viewWidth: region.viewWidth };
  }

  private handleMeasureClick(point: THREE.Vector3): void {
    if (this.measureMode === 'off') return;
    const tuple: [number, number, number] = [point.x, point.y, point.z];
    this.pendingMeasurePts.push(tuple);
    const needed = this.measureMode === 'distance' ? 2 : 3;
    if (this.pendingMeasurePts.length < needed) {
      this.callbacks.onPendingMeasurePoints?.(this.pendingMeasurePts.length);
      this.rebuildMeasureVisuals();
      return;
    }
    const pts = [...this.pendingMeasurePts];
    this.pendingMeasurePts = [];
    this.callbacks.onPendingMeasurePoints?.(0);

    const id = `m-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    if (this.measureMode === 'distance') {
      const dist = distance3D(pts[0], pts[1]);
      const dx = Math.abs(pts[1][0] - pts[0][0]);
      const dy = Math.abs(pts[1][1] - pts[0][1]);
      const dz = Math.abs(pts[1][2] - pts[0][2]);
      this.measurements.push({
        id,
        mode: 'distance',
        points: pts,
        label: `${dist.toFixed(2)} mm`,
        detail: `Δ ${dx.toFixed(1)}, ${dy.toFixed(1)}, ${dz.toFixed(1)}`,
        anchor: [(pts[0][0] + pts[1][0]) * 0.5, (pts[0][1] + pts[1][1]) * 0.5, (pts[0][2] + pts[1][2]) * 0.5],
      });
    } else if (this.measureMode === 'angle') {
      const deg = angleBetween3Points(pts[0], pts[1], pts[2]);
      if (deg !== null) {
        this.measurements.push({
          id,
          mode: 'angle',
          points: pts,
          label: `${deg.toFixed(1)}°`,
          anchor: pts[1],
        });
      }
    } else if (this.measureMode === 'diameter') {
      const fit = fitCircle3Points(pts[0], pts[1], pts[2]);
      if (fit) {
        this.measurements.push({
          id,
          mode: 'diameter',
          points: pts,
          label: `Ø ${fit.diameter.toFixed(2)} mm`,
          detail: `R ${fit.radius.toFixed(2)} mm`,
          anchor: fit.center,
        });
      }
    }
    this.callbacks.onMeasurementsChange?.([...this.measurements]);
    this.rebuildMeasureVisuals();
  }

  private rebuildMeasureVisuals(): void {
    for (const child of [...this.measureGroup.children]) {
      if (child === this.snapMesh) continue;
      this.measureGroup.remove(child);
      if (child instanceof THREE.Mesh || child instanceof THREE.Line) {
        child.geometry.dispose();
        (child.material as THREE.Material).dispose();
      }
    }
    const pinRadius = Math.max(0.35, this.modelBaseRadius * 0.014);
    const lineColor = this.theme === 'dark' ? 0x60a5fa : 0x0169cc;

    const addPin = (pt: [number, number, number]) => {
      const m = new THREE.Mesh(
        new THREE.SphereGeometry(pinRadius, 12, 12),
        new THREE.MeshBasicMaterial({ color: lineColor, depthTest: false }),
      );
      m.position.set(pt[0], pt[1], pt[2]);
      m.renderOrder = 990;
      this.measureGroup.add(m);
    };

    for (const pt of this.pendingMeasurePts) addPin(pt);

    for (const rec of this.measurements) {
      for (const pt of rec.points) addPin(pt);
      if ((rec.mode === 'distance' && rec.points.length === 2) || (rec.mode === 'angle' && rec.points.length === 3)) {
        const geo = new THREE.BufferGeometry().setFromPoints(rec.points.map((p) => new THREE.Vector3(...p)));
        const line = new THREE.Line(geo, new THREE.LineBasicMaterial({ color: lineColor, depthTest: false }));
        line.renderOrder = 985;
        this.measureGroup.add(line);
      } else if (rec.mode === 'diameter' && rec.points.length === 3) {
        const fit = fitCircle3Points(rec.points[0], rec.points[1], rec.points[2]);
        if (fit) {
          const center = new THREE.Vector3(...fit.center);
          const normal = new THREE.Vector3(...fit.normal).normalize();
          const u = new THREE.Vector3(...rec.points[0]).sub(center).normalize();
          const v = new THREE.Vector3().crossVectors(normal, u).normalize();
          const segs = 48;
          const ring: THREE.Vector3[] = [];
          for (let i = 0; i <= segs; i++) {
            const th = (i / segs) * Math.PI * 2;
            ring.push(
              center.clone()
                .addScaledVector(u, Math.cos(th) * fit.radius)
                .addScaledVector(v, Math.sin(th) * fit.radius),
            );
          }
          const geo = new THREE.BufferGeometry().setFromPoints(ring);
          const loop = new THREE.Line(geo, new THREE.LineBasicMaterial({ color: lineColor, depthTest: false }));
          loop.renderOrder = 985;
          this.measureGroup.add(loop);
        }
      }
    this.requestRender();
    }
  }

  private onPointerDown = (ev: PointerEvent): void => {
    this.pointerDown = true;
    this.pointerButton = ev.button;
    this.pointerStart = { x: ev.clientX, y: ev.clientY };
    this.pointerLast = { x: ev.clientX, y: ev.clientY };
    this.pointerMoved = false;
  };

  public startPointerNavigation(ev: PointerEvent): void {
    this.onPointerDown(ev);
  }

  public handleWheelEvent(ev: WheelEvent): void {
    this.onWheel(ev);
  }

  private onPointerMove = (ev: PointerEvent): void => {
    if (this.pointerDown) {
      const dx = ev.clientX - this.pointerLast.x;
      const dy = ev.clientY - this.pointerLast.y;
      this.pointerLast = { x: ev.clientX, y: ev.clientY };
      if (Math.hypot(ev.clientX - this.pointerStart.x, ev.clientY - this.pointerStart.y) > 3) {
        this.pointerMoved = true;
      }
      if (this.pointerButton === 1 || this.pointerButton === 2 || (this.pointerButton === 0 && ev.shiftKey)) {
        this.panBy(dx, dy);
      } else if (this.pointerButton === 0) {
        this.orbitBy(dx, dy);
      }
      return;
    }
    if (this.measureMode !== 'off') {
      const pick = this.pickSnappedPoint(ev.clientX, ev.clientY, false);
      if (pick) {
        const r = Math.max(0.35, this.modelBaseRadius * 0.016);
        this.snapMesh.scale.setScalar(r / 0.8);
        this.snapMesh.position.copy(pick.point);
        this.snapMesh.visible = true;
        const rect = this.renderer.domElement.getBoundingClientRect();
        const proj = pick.point.clone().project(this.activeCamera);
        this.callbacks.onSnapStateChange?.(pick.snapped, [
          pick.viewLeft + (proj.x * 0.5 + 0.5) * pick.viewWidth,
          (-proj.y * 0.5 + 0.5) * rect.height,
        ]);
        this.requestRender();
      } else {
        this.snapMesh.visible = false;
        this.callbacks.onSnapStateChange?.(false, null);
        this.requestRender();
      }
    }
  };

  private onPointerUp = (ev: PointerEvent): void => {
    if (!this.pointerDown) return;
    this.pointerDown = false;
    if (this.pointerMoved || this.pointerButton !== 0) return;
    const pick = this.pickSnappedPoint(ev.clientX, ev.clientY, false);
    if (this.measureMode !== 'off') {
      if (pick) this.handleMeasureClick(pick.point);
    } else {
      const rect = this.renderer.domElement.getBoundingClientRect();
      const region = mapClientToViewport(ev.clientX, ev.clientY, rect, this.isSplitCompare());
      if (region.side === 'primary') {
        this.selectPart(pick?.partId ?? null);
      }
    }
  };

  private onWheel = (ev: WheelEvent): void => {
    ev.preventDefault();
    if (ev.ctrlKey) {
      this.zoomToCursor(ev.clientX, ev.clientY, ev.deltaY * 0.012);
      return;
    }
    if (this.trackpadPreset === 'bambu') {
      if (ev.shiftKey) {
        this.panBy(-ev.deltaX, -ev.deltaY);
      } else {
        this.orbitBy(-ev.deltaX * 0.9, -ev.deltaY * 0.9);
      }
      return;
    }
    this.zoomToCursor(ev.clientX, ev.clientY, ev.deltaY * 0.0018);
  };

  private onDoubleClick = (ev: MouseEvent): void => {
    if (this.measureMode !== 'off') return;
    const pick = this.pickSnappedPoint(ev.clientX, ev.clientY, true);
    if (!pick) {
      this.fitView(true);
      return;
    }
    const cam = this.activeCamera;
    const offset = cam.position.clone().sub(this.target).multiplyScalar(0.65);
    this.flyTo(pick.point.clone().add(offset), pick.point, cam.up.clone(), this.orthoHalfHeight * 0.65, true);
  };

  private onContextMenu = (ev: MouseEvent): void => {
    ev.preventDefault();
  };

  private requestRender(): void {
    if (this.disposed) return;
    this.needsRender = true;
    if (this.rafId !== 0) return;
    this.clock.getDelta();
    this.rafId = requestAnimationFrame(this.onFrame);
  }

  private onFrame = (): void => {
    this.rafId = 0;
    if (this.disposed) return;
    const animating = Boolean(this.flight || (this.mixer && this.animPlaying));
    if (this.mixer && this.animPlaying) {
      this.mixer.update(this.clock.getDelta());
      this.needsRender = true;
    }
    if (this.flight) {
      const elapsed = performance.now() - this.flight.startTime;
      const rawT = Math.min(1, elapsed / this.flight.durationMs);
      const t = 1 - Math.pow(1 - rawT, 3);
      const pos = new THREE.Vector3().lerpVectors(this.flight.fromPos, this.flight.toPos, t);
      const tgt = new THREE.Vector3().lerpVectors(this.flight.fromTarget, this.flight.toTarget, t);
      const up = new THREE.Vector3().lerpVectors(this.flight.fromUp, this.flight.toUp, t).normalize();
      const orthoH = THREE.MathUtils.lerp(this.flight.fromOrthoHalfH, this.flight.toOrthoHalfH, t);
      this.applyCameraPose(pos, tgt, up, orthoH);
      this.applyCameraFrustum();
      this.needsRender = true;
      if (rawT >= 1) this.flight = null;
    }
    if (this.needsRender || animating) {
      this.needsRender = false;
      this.renderFrame();
      this.emitViewCubeMatrix();
      this.emitProjectedMeasurements();
      if (this.callbacks.onCameraChange) {
        const sig = this.getViewSignature();
        if (sig !== this.lastEmittedViewSignature) {
          this.lastEmittedViewSignature = sig;
          this.callbacks.onCameraChange(sig);
        }
      }
    }
    if (this.flight || (this.mixer && this.animPlaying) || this.needsRender) {
      this.rafId = requestAnimationFrame(this.onFrame);
    }
  };

  private renderFrame(): void {
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    if (w <= 0 || h <= 0) return;
    const cam = this.activeCamera;

    if (this.isSplitCompare()) {
      const half = Math.floor(w / 2);
      this.renderer.setScissorTest(true);
      this.renderer.setViewport(0, 0, half, h);
      this.renderer.setScissor(0, 0, half, h);
      this.renderer.render(this.scene, cam);
      this.renderer.setViewport(half, 0, w - half, h);
      this.renderer.setScissor(half, 0, w - half, h);
      this.renderer.render(this.compareScene, cam);
      this.renderer.setScissorTest(false);
    } else {
      this.renderer.setScissorTest(false);
      this.renderer.setViewport(0, 0, w, h);
      this.renderer.render(this.scene, cam);
    }
  }

  private emitViewCubeMatrix(): void {
    if (!this.callbacks.onOrientationChange) return;
    const m = new THREE.Matrix4().extractRotation(this.activeCamera.matrixWorldInverse);
    const e = m.elements;
    // Conjugate rotation by diag(1,-1,1) (det=+1) to map WebGL Y-up to CSS Y-down without mirroring.
    const css = `matrix3d(${e[0].toFixed(4)},${(-e[1]).toFixed(4)},${e[2].toFixed(4)},0,${(-e[4]).toFixed(4)},${e[5].toFixed(4)},${(-e[6]).toFixed(4)},0,${e[8].toFixed(4)},${(-e[9]).toFixed(4)},${e[10].toFixed(4)},0,0,0,0,1)`;
    this.callbacks.onOrientationChange(css);
  }

  private emitProjectedMeasurements(): void {
    if (!this.callbacks.onProjectedLabelsChange) return;
    if (this.measurements.length === 0) {
      if (this.lastEmittedLabelCount > 0) {
        this.lastEmittedLabelCount = 0;
        this.callbacks.onProjectedLabelsChange([]);
      }
      return;
    }
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    const viewW = this.isSplitCompare() ? Math.floor(w / 2) : w;
    const labels: ProjectedLabel[] = this.measurements.map((m) => {
      const p = new THREE.Vector3(...m.anchor).project(this.activeCamera);
      return {
        id: m.id,
        x: (p.x * 0.5 + 0.5) * viewW,
        y: (-p.y * 0.5 + 0.5) * h,
        visible: p.z >= -1 && p.z <= 1,
        label: m.label,
        detail: m.detail,
      };
    });
    this.lastEmittedLabelCount = labels.length;
    this.callbacks.onProjectedLabelsChange(labels);
  }

  public getActivePlateId(): number | null {
    return this.activePlateId;
  }

  public dispose(): void {
    this.disposed = true;
    this.stopActiveRecording();
    cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    const dom = this.renderer.domElement;
    dom.removeEventListener('pointerdown', this.onPointerDown);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    dom.removeEventListener('wheel', this.onWheel);
    dom.removeEventListener('dblclick', this.onDoubleClick);
    dom.removeEventListener('contextmenu', this.onContextMenu);
    this.clearModelObjects();
    this.clearGroupWithDispose(this.overlayGroup);
    this.clearGroupWithDispose(this.selectionHighlightGroup);
    this.clearGroupWithDispose(this.hoverHighlightGroup);
    for (const edgeGeo of this.highlightEdgeCache.values()) edgeGeo.dispose();
    this.highlightEdgeCache.clear();
    this.clearGroupWithDispose(this.compareOverlayGroup);
    this.clearGroupWithDispose(this.compareSidePivot);
    this.clearGroupWithDispose(this.measureGroup);
    this.renderer.dispose();
    dom.remove();
  }
}
