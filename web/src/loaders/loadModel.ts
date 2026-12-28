import * as THREE from 'three';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { MTLLoader } from 'three/examples/jsm/loaders/MTLLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { PLYLoader } from 'three/examples/jsm/loaders/PLYLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import type { Chunk } from 'three/examples/jsm/loaders/VOXLoader.js';
import { assembleFurnitureScene, buildFurnitureFromCSV, parseBazisXML, parseFurnitureCSVText } from './bazisLoader';
import { parseDXFToGroup } from './dxfLoader';
import { attachNamedPart, normalizeRelativePath } from './archiveUtils';
import { loadExoticLoaders } from './exoticLoaderBridge';
import {
  createOfflineDracoLoader,
  createVertexColorMesh,
  parseAMFToGroup,
  parseKMZToGroup,
  parseOFFToGroup,
  parsePointCloudTextToGroup,
  parseRhino3DMToGroup,
  parseX3DToGroup,
} from './extraLoaders';
import { parseUSDArchiveOrText } from './usdParser';
import { analyzeObjectGeometry, countObjectTriangles } from '../engine/geometryMath';
import type {
  BaselineMaterialEntry,
  BaselineTransform,
  FurnitureMetadata,
  GcodeToolpathData,
  LoadedModel,
  MaterialSummary,
  ModelUnit,
  PartInfo,
  PrintMetadata,
  StepQuality,
  ThreeMFMetadata,
} from '../types';
import { assemble3MF } from './threeMfLoader';
import { parseCADFile, type StepAssetLoader } from './stepLoader';
import { evaluateBazisScriptAsync, parse3MFAsync, parseGcodeAsync, parseSTLAsync } from './workerClient';

export interface LoadModelOptions {
  bytes: Uint8Array;
  format: string;
  displayFormat?: string;
  fileName: string;
  unit: ModelUnit;
  stepQuality: StepQuality;
  companions?: string[];
  readCompanion?: (relPath: string) => Promise<Uint8Array>;
  stepLoader?: StepAssetLoader;
  signal?: AbortSignal;
  precomputedFurniture?: FurnitureMetadata;
  precomputedMaterials?: MaterialSummary[];
}

const UNIT_SCALE: Record<ModelUnit, number> = {
  mm: 1,
  cm: 10,
  in: 25.4,
};

const TEXTURE_SLOTS = [
  'map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap',
  'aoMap', 'alphaMap', 'bumpMap', 'specularMap', 'envMap',
  'lightMap', 'displacementMap',
] as const;

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function parentDir(relPath: string): string {
  const idx = relPath.lastIndexOf('/');
  return idx >= 0 ? relPath.slice(0, idx) : '';
}

async function loadCompanionBlobs(
  companions: string[],
  readCompanion: (relPath: string) => Promise<Uint8Array>,
  blobUrls: string[],
  skipPath?: string,
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  for (const rel of companions) {
    if (rel === skipPath) continue;
    const data = await readCompanion(rel);
    const url = URL.createObjectURL(new Blob([data as BlobPart]));
    blobUrls.push(url);
    map.set(rel, url);
  }
  return map;
}

function makeStrictURLModifier(
  baseDir: string,
  companionMap: Map<string, string>,
  ownedBlobs: Set<string>,
  allowInternalGlbBlobs: boolean,
): (url: string) => string {
  return (rawUrl: string) => {
    const url = rawUrl.trim();
    if (url.startsWith('data:')) return url;
    if (ownedBlobs.has(url)) return url;
    if (allowInternalGlbBlobs && url.startsWith('blob:')) return url;
    const norm = normalizeRelativePath(baseDir, url);
    if (norm && companionMap.has(norm)) {
      return companionMap.get(norm)!;
    }
    throw new Error('Blocked unauthorized or unresolved external resource.');
  };
}

function validateGltfJsonReferences(
  jsonText: string,
  authorized: Set<string>,
): void {
  const doc = JSON.parse(jsonText) as {
    buffers?: Array<{ uri?: string }>;
    images?: Array<{ uri?: string }>;
  };
  const checkUri = (uri: string | undefined, kind: string) => {
    if (!uri) return;
    const trimmed = uri.trim();
    if (trimmed.startsWith('data:')) return;
    const norm = normalizeRelativePath('', trimmed);
    if (!norm || !authorized.has(norm)) {
      throw new Error(`Blocked unauthorized glTF ${kind} reference.`);
    }
  };
  for (const b of doc.buffers || []) checkUri(b.uri, 'buffer');
  for (const img of doc.images || []) checkUri(img.uri, 'image');
}

function registerPartObject(
  partObjects: Map<string, THREE.Object3D>,
  obj: THREE.Object3D,
  prefix: string,
  index: number,
): void {
  const partId = `${prefix}-${index}`;
  const name = obj.name || `Mesh ${index + 1}`;
  obj.userData.partId = partId;
  obj.userData.partName = name;
  partObjects.set(partId, obj);
}

export function disposeMaterialTree(mat: THREE.Material, disposedTextures: Set<THREE.Texture>): void {
  const rec = mat as unknown as Record<string, unknown>;
  for (const slot of TEXTURE_SLOTS) {
    const tex = rec[slot];
    if (tex instanceof THREE.Texture && !disposedTextures.has(tex)) {
      disposedTextures.add(tex);
      tex.dispose();
    }
  }
  mat.dispose();
}

export function disposeObjectTree(group: THREE.Object3D, respectSharedFlags = false): void {
  const disposedGeos = new Set<THREE.BufferGeometry>();
  const disposedMats = new Set<THREE.Material>();
  const disposedTextures = new Set<THREE.Texture>();
  group.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.Points || obj instanceof THREE.Line || obj instanceof THREE.LineSegments) {
      const canDisposeGeo = !respectSharedFlags || !obj.userData.sharedGeometry;
      if (obj.geometry && canDisposeGeo && !disposedGeos.has(obj.geometry)) {
        disposedGeos.add(obj.geometry);
        obj.geometry.dispose();
      }
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      const canDisposeMat = !respectSharedFlags || !obj.userData.sharedMaterial;
      for (const m of mats) {
        if (m && canDisposeMat && !disposedMats.has(m)) {
          disposedMats.add(m);
          disposeMaterialTree(m, disposedTextures);
        }
      }
    }
  });
}

function captureBaselines(root: THREE.Group, partObjects: Map<string, THREE.Object3D>): {
  baselineRootPosition: THREE.Vector3;
  baselinePartTransforms: Map<string, BaselineTransform>;
  baselineMaterials: Map<THREE.Mesh, BaselineMaterialEntry>;
} {
  const baselineRootPosition = root.position.clone();
  const baselinePartTransforms = new Map<string, BaselineTransform>();
  for (const [id, obj] of partObjects.entries()) {
    baselinePartTransforms.set(id, {
      position: obj.position.clone(),
      quaternion: obj.quaternion.clone(),
      scale: obj.scale.clone(),
    });
  }
  const baselineMaterials = new Map<THREE.Mesh, BaselineMaterialEntry>();
  root.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    const emissiveHex: number[] = [];
    const emissiveIntensity: number[] = [];
    for (const m of mats) {
      if (m instanceof THREE.MeshStandardMaterial || m instanceof THREE.MeshPhysicalMaterial || m instanceof THREE.MeshPhongMaterial) {
        emissiveHex.push(m.emissive.getHex());
        emissiveIntensity.push(m.emissiveIntensity);
      } else {
        emissiveHex.push(0);
        emissiveIntensity.push(0);
      }
    }
    baselineMaterials.set(obj, {
      material: obj.material,
      emissiveHex,
      emissiveIntensity,
    });
  });
  return { baselineRootPosition, baselinePartTransforms, baselineMaterials };
}

function buildPartList(partObjects: Map<string, THREE.Object3D>): PartInfo[] {
  const parts: PartInfo[] = [];
  for (const [id, obj] of partObjects.entries()) {
    obj.updateWorldMatrix(true, true);
    const box = new THREE.Box3().setFromObject(obj);
    const size = new THREE.Vector3();
    if (!box.isEmpty()) box.getSize(size);
    const tris = countObjectTriangles(obj);
    parts.push({
      id,
      name: String(obj.userData.partName || obj.name || id),
      block: typeof obj.userData.block === 'string' ? obj.userData.block : undefined,
      material: typeof obj.userData.material === 'string' ? obj.userData.material : undefined,
      thicknessMm: typeof obj.userData.thicknessMm === 'number' ? obj.userData.thicknessMm : undefined,
      edgeBanding: typeof obj.userData.edgeBanding === 'string' ? obj.userData.edgeBanding : undefined,
      grain: typeof obj.userData.grain === 'string' ? obj.userData.grain : undefined,
      areaM2: typeof obj.userData.areaM2 === 'number' ? obj.userData.areaM2 : undefined,
      triangles: tris,
      visible: obj.visible,
      color: typeof obj.userData.color === 'string' ? obj.userData.color : undefined,
      extruder: typeof obj.userData.extruder === 'number' ? obj.userData.extruder : undefined,
      plateId: typeof obj.userData.plateId === 'number' ? obj.userData.plateId : undefined,
      dimensionsMm: [
        Math.round(size.x * 100) / 100,
        Math.round(size.y * 100) / 100,
        Math.round(size.z * 100) / 100,
      ],
    });
  }
  return parts;
}

async function createCompanionManager(
  opts: LoadModelOptions,
  blobUrls: string[],
): Promise<THREE.LoadingManager> {
  const companionMap = opts.companions?.length && opts.readCompanion
    ? await loadCompanionBlobs(opts.companions, opts.readCompanion, blobUrls)
    : new Map<string, string>();
  const manager = new THREE.LoadingManager();
  manager.setURLModifier(makeStrictURLModifier('', companionMap, new Set(blobUrls), false));
  return manager;
}

function attachExchangeScene(
  scene: THREE.Object3D,
  root: THREE.Group,
  partObjects: Map<string, THREE.Object3D>,
  prefix: string,
): void {
  let idx = 0;
  scene.traverse((ch) => {
    if (ch instanceof THREE.Mesh) registerPartObject(partObjects, ch, prefix, idx++);
  });
  root.add(scene);
}

export async function loadModel(opts: LoadModelOptions): Promise<LoadedModel> {
  const fmt = opts.format.toLowerCase();
  const reportedFormat = (opts.displayFormat || opts.format).toLowerCase();
  const blobUrls: string[] = [];
  let root = new THREE.Group();
  let partObjects = new Map<string, THREE.Object3D>();
  let threeMf: ThreeMFMetadata | undefined;
  let printMeta: PrintMetadata | undefined;
  let furnitureMeta: FurnitureMetadata | undefined;
  let materialsList: MaterialSummary[] | undefined;
  let gcodeData: GcodeToolpathData | undefined;
  let embeddedGcodeEntries: string[] | undefined;
  let rawBytes: Uint8Array | undefined;
  let edgeBandingLines: THREE.LineSegments | undefined;
  let animations: THREE.AnimationClip[] = [];
  let isPointCloud = false;
  let hasVertexColors = false;
  let hasSourceMaterials = false;
  let preserveBedCoordinates = false;

  const cleanupBlobs = () => {
    for (const u of blobUrls) URL.revokeObjectURL(u);
    blobUrls.length = 0;
  };

  try {
    if (fmt === 'stl') {
      const positions = await parseSTLAsync(opts.bytes, UNIT_SCALE[opts.unit], opts.signal);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      geo.computeVertexNormals();
      const mat = new THREE.MeshStandardMaterial({
        color: 0x9ea8b8,
        roughness: 0.56,
        metalness: 0.08,
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = opts.fileName;
      mesh.userData.partId = 'part-0';
      mesh.userData.partName = opts.fileName;
      mesh.userData.sourceColor = '#9ea8b8';
      root.add(mesh);
      partObjects.set('part-0', mesh);
    } else if (fmt === '3mf') {
      const parsedData = await parse3MFAsync(opts.bytes, opts.signal);
      const parsed = assemble3MF(parsedData);
      root = parsed.root;
      partObjects = parsed.partObjects;
      threeMf = parsed.metadata;
      preserveBedCoordinates = parsed.preserveBedCoordinates;
      hasSourceMaterials = Boolean(threeMf.filaments?.length);
      if (threeMf.gcodeEntries && threeMf.gcodeEntries.length > 0) {
        embeddedGcodeEntries = threeMf.gcodeEntries;
        rawBytes = opts.bytes;
      }
    } else if (fmt === 'obj') {
      const text = new TextDecoder().decode(opts.bytes);
      const objLoader = new OBJLoader();
      const mtlName = (opts.companions || []).find((c) => c.toLowerCase().endsWith('.mtl'));
      if (mtlName && opts.readCompanion) {
        const companionMap = await loadCompanionBlobs(opts.companions || [], opts.readCompanion, blobUrls, mtlName);
        const ownedBlobs = new Set(blobUrls);
        const mtlDir = parentDir(mtlName);
        const manager = new THREE.LoadingManager();
        manager.setURLModifier(makeStrictURLModifier(mtlDir, companionMap, ownedBlobs, false));
        const mtlBytes = await opts.readCompanion(mtlName);
        const mtlLoader = new MTLLoader(manager);
        const materials = mtlLoader.parse(new TextDecoder().decode(mtlBytes), '');
        materials.preload();
        objLoader.setMaterials(materials);
        hasSourceMaterials = true;
      }
      const parsed = objLoader.parse(text);
      const scale = UNIT_SCALE[opts.unit];
      if (scale !== 1) parsed.scale.setScalar(scale);
      parsed.updateMatrixWorld(true);
      let idx = 0;
      parsed.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          child.geometry.computeVertexNormals();
          if (!hasSourceMaterials) {
            child.material = new THREE.MeshStandardMaterial({
              color: 0x9ea8b8,
              roughness: 0.56,
              metalness: 0.08,
              side: THREE.DoubleSide,
            });
          }
          registerPartObject(partObjects, child, 'obj', idx++);
        }
      });
      root.add(parsed);
    } else if (fmt === 'glb' || fmt === 'gltf' || fmt === 'vrm') {
      const authorizedSet = new Set(opts.companions || []);
      let dataForParse: ArrayBuffer | string;
      let needsDraco = false;
      if (fmt === 'gltf') {
        const jsonText = new TextDecoder().decode(opts.bytes);
        validateGltfJsonReferences(jsonText, authorizedSet);
        needsDraco = jsonText.includes('KHR_draco_mesh_compression');
        dataForParse = jsonText;
      } else {
        dataForParse = toArrayBuffer(opts.bytes);
        if (opts.bytes.byteLength >= 20) {
          const dv = new DataView(opts.bytes.buffer, opts.bytes.byteOffset, opts.bytes.byteLength);
          const jsonLen = dv.getUint32(12, true);
          if (jsonLen > 0 && 20 + jsonLen <= opts.bytes.byteLength) {
            const headerJson = new TextDecoder('utf-8', { fatal: false }).decode(opts.bytes.subarray(20, 20 + jsonLen));
            needsDraco = headerJson.includes('KHR_draco_mesh_compression');
          }
        }
      }
      const companionMap = fmt === 'gltf' && opts.companions?.length && opts.readCompanion
        ? await loadCompanionBlobs(opts.companions, opts.readCompanion, blobUrls)
        : new Map<string, string>();
      const ownedBlobs = new Set(blobUrls);
      const manager = new THREE.LoadingManager();
      manager.setURLModifier(makeStrictURLModifier('', companionMap, ownedBlobs, fmt === 'glb' || fmt === 'vrm'));
      const gltfLoader = new GLTFLoader(manager);
      gltfLoader.setMeshoptDecoder(MeshoptDecoder);
      let dracoLoader: import('three/examples/jsm/loaders/DRACOLoader.js').DRACOLoader | null = null;
      const dracoDeadline = needsDraco ? Date.now() + 30_000 : 0;
      if (needsDraco) {
        if (!opts.stepLoader) throw new Error('CAD WASM asset transport is unavailable.');
        dracoLoader = await createOfflineDracoLoader(opts.stepLoader, blobUrls, opts.signal, Math.max(1, dracoDeadline - Date.now()));
        gltfLoader.setDRACOLoader(dracoLoader);
      }
      let gltf: { scene: THREE.Group; animations: THREE.AnimationClip[] };
      try {
        if (opts.signal?.aborted) throw new DOMException('Model load aborted.', 'AbortError');
        const remainingDracoMs = needsDraco ? Math.max(1, dracoDeadline - Date.now()) : 0;
        if (needsDraco && dracoDeadline <= Date.now()) throw new Error('Operation timed out.');
        gltf = await new Promise<{ scene: THREE.Group; animations: THREE.AnimationClip[] }>((resolve, reject) => {
          let settled = false;
          const onAbort = () => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            dracoLoader?.dispose();
            reject(new DOMException('Model load aborted.', 'AbortError'));
          };
          opts.signal?.addEventListener('abort', onAbort, { once: true });
          const timer = needsDraco ? setTimeout(() => {
            if (settled) return;
            settled = true;
            opts.signal?.removeEventListener('abort', onAbort);
            dracoLoader?.dispose();
            reject(new Error('Operation timed out.'));
          }, remainingDracoMs) : null;
          const finishOk = (res: { scene: THREE.Group; animations: THREE.AnimationClip[] }) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            opts.signal?.removeEventListener('abort', onAbort);
            resolve(res);
          };
          const finishErr = (err: unknown) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            opts.signal?.removeEventListener('abort', onAbort);
            reject(err);
          };
          try {
            gltfLoader.parse(
              dataForParse,
              '',
              (res) => finishOk({ scene: res.scene, animations: res.animations || [] }),
              finishErr,
            );
          } catch (err) {
            finishErr(err);
          }
        });
      } finally {
        dracoLoader?.dispose();
      }
      animations = gltf.animations;
      hasSourceMaterials = true;
      // glTF 2.0 coordinates are defined in metres; convert entire scene graph once to millimetres.
      const meterWrapper = new THREE.Group();
      meterWrapper.name = 'gltf-meter-to-mm';
      meterWrapper.scale.setScalar(1000);
      meterWrapper.add(gltf.scene);
      meterWrapper.updateMatrixWorld(true);
      let idx = 0;
      gltf.scene.traverse((child) => {
        if (child instanceof THREE.Mesh || child instanceof THREE.Line || child instanceof THREE.Points) {
          registerPartObject(partObjects, child, 'gltf', idx++);
        }
      });
      root.add(meterWrapper);
    } else if (fmt === 'ply') {
      const loader = new PLYLoader();
      const buf = toArrayBuffer(opts.bytes);
      const geo = loader.parse(buf);
      hasVertexColors = Boolean(geo.getAttribute('color'));
      const hasFaces = Boolean(geo.getIndex() && geo.getIndex()!.count >= 3);
      if (hasFaces) {
        geo.computeVertexNormals();
        const mesh = createVertexColorMesh(geo, hasVertexColors, 0.58, 0.06);
        attachNamedPart(root, partObjects, mesh, 'ply-0', opts.fileName);
      } else {
        isPointCloud = true;
        const mat = new THREE.PointsMaterial({
          size: 2.0,
          sizeAttenuation: false,
          color: hasVertexColors ? 0xffffff : 0x7a8899,
          vertexColors: hasVertexColors,
        });
        const pts = new THREE.Points(geo, mat);
        attachNamedPart(root, partObjects, pts, 'ply-cloud', opts.fileName);
      }
    } else if (fmt === 'step' || fmt === 'iges' || fmt === 'brep') {
      if (!opts.stepLoader) throw new Error('CAD WASM asset transport is unavailable.');
      const parsed = await parseCADFile(opts.bytes, fmt, opts.stepQuality, opts.stepLoader, opts.signal);
      root = parsed.root; partObjects = parsed.partObjects; hasSourceMaterials = true;
    } else if (fmt === '3dm') {
      if (!opts.stepLoader) throw new Error('CAD WASM asset transport is unavailable.');
      const parsed = await parseRhino3DMToGroup(opts.bytes, opts.stepLoader, opts.signal);
      root = parsed.root; partObjects = parsed.partObjects; hasSourceMaterials = true;
    } else if (fmt === 'amf') {
      const parsed = parseAMFToGroup(opts.bytes);
      root = parsed.root; partObjects = parsed.partObjects; hasSourceMaterials = true;
    } else if (fmt === 'off') {
      const parsed = parseOFFToGroup(opts.bytes, UNIT_SCALE[opts.unit], opts.fileName);
      root = parsed.root; partObjects = parsed.partObjects;
      isPointCloud = parsed.isPointCloud; hasVertexColors = parsed.hasVertexColors;
    } else if (fmt === 'x3d') {
      const parsed = parseX3DToGroup(opts.bytes, UNIT_SCALE[opts.unit]);
      root = parsed.root; partObjects = parsed.partObjects; hasSourceMaterials = true;
    } else if (fmt === 'kmz') {
      const parsed = await parseKMZToGroup(opts.bytes, blobUrls, opts.stepLoader, opts.signal);
      root = parsed.root; partObjects = parsed.partObjects; hasSourceMaterials = true;
    } else if (fmt === 'usd' || fmt === 'usda' || fmt === 'usdc' || fmt === 'usdz') {
      const parsed = parseUSDArchiveOrText(opts.bytes, blobUrls);
      root = parsed.root; partObjects = parsed.partObjects; hasSourceMaterials = true;
    } else if (fmt === '3ds') {
      const { TDSLoader } = await loadExoticLoaders(opts.stepLoader, opts.signal);
      const manager = await createCompanionManager(opts, blobUrls);
      const scene = new TDSLoader(manager).parse(toArrayBuffer(opts.bytes), '');
      if (UNIT_SCALE[opts.unit] !== 1) scene.scale.setScalar(UNIT_SCALE[opts.unit]);
      attachExchangeScene(scene, root, partObjects, '3ds');
      hasSourceMaterials = true;
    } else if (fmt === 'lwo') {
      const { LWOLoader } = await loadExoticLoaders(opts.stepLoader, opts.signal);
      const manager = await createCompanionManager(opts, blobUrls);
      const res = new LWOLoader(manager).parse(toArrayBuffer(opts.bytes), '', opts.fileName);
      const group = new THREE.Group();
      for (const m of res.meshes) group.add(m);
      if (UNIT_SCALE[opts.unit] !== 1) group.scale.setScalar(UNIT_SCALE[opts.unit]);
      attachExchangeScene(group, root, partObjects, 'lwo');
      hasSourceMaterials = true;
    } else if (fmt === 'vtk') {
      const { VTKLoader } = await loadExoticLoaders(opts.stepLoader, opts.signal);
      const vtkBytes = opts.bytes.byteLength < 256
        ? (() => { const pad = new Uint8Array(256); pad.set(opts.bytes); pad.fill(0x0a, opts.bytes.byteLength); return pad; })()
        : opts.bytes;
      const geo = new VTKLoader().parse(toArrayBuffer(vtkBytes), '');
      geo.computeVertexNormals();
      hasVertexColors = Boolean(geo.getAttribute('color'));
      const mesh = createVertexColorMesh(geo, hasVertexColors, 0.54, 0.08);
      if (UNIT_SCALE[opts.unit] !== 1) mesh.scale.setScalar(UNIT_SCALE[opts.unit]);
      attachNamedPart(root, partObjects, mesh, 'vtk-0', opts.fileName);
    } else if (fmt === 'vox') {
      const { VOXLoader, VOXMesh } = await loadExoticLoaders(opts.stepLoader, opts.signal);
      const chunks = new VOXLoader().parse(toArrayBuffer(opts.bytes)) as Chunk[];
      let idx = 0;
      for (const chunk of chunks) {
        const mesh = new VOXMesh(chunk);
        const partId = `vox-${idx}`;
        mesh.name = `Voxel ${idx + 1}`;
        mesh.userData.partId = partId;
        mesh.userData.partName = mesh.name;
        root.add(mesh);
        partObjects.set(partId, mesh);
        idx++;
      }
      if (idx === 0) throw new Error('MagicaVoxel file contains no voxel chunks.');
      hasSourceMaterials = true;
    } else if (fmt === 'pcd') {
      const { PCDLoader } = await loadExoticLoaders(opts.stepLoader, opts.signal);
      const pts = new PCDLoader().parse(toArrayBuffer(opts.bytes));
      isPointCloud = true;
      hasVertexColors = Boolean(pts.geometry.getAttribute('color'));
      if (pts.material instanceof THREE.PointsMaterial) {
        pts.material.size = 2.0;
        pts.material.sizeAttenuation = false;
      }
      attachNamedPart(root, partObjects, pts, 'pcd-0', opts.fileName);
    } else if (fmt === 'pts') {
      const parsed = parsePointCloudTextToGroup(opts.bytes, UNIT_SCALE[opts.unit], opts.fileName);
      root = parsed.root; partObjects = parsed.partObjects;
      isPointCloud = true; hasVertexColors = parsed.hasVertexColors;
    } else if (fmt === 'bvh') {
      const { BVHLoader } = await loadExoticLoaders(opts.stepLoader, opts.signal);
      const parsed = new BVHLoader().parse(new TextDecoder('utf-8', { fatal: false }).decode(opts.bytes));
      const rootBone = parsed.skeleton.bones[0];
      if (!rootBone) throw new Error('BVH file contains no skeleton joints.');
      const holder = new THREE.Group();
      holder.add(rootBone);
      const helper = new THREE.SkeletonHelper(rootBone);
      holder.add(helper);
      animations = parsed.clip ? [parsed.clip] : [];
      attachNamedPart(root, partObjects, holder, 'bvh-0', opts.fileName);
      hasSourceMaterials = true;
    } else if (fmt === 'blend' || fmt === 'abc' || fmt === 'bgcode') {
      throw new Error(`${fmt.toUpperCase()} files require Codex so the local Caliper server can convert them.`);
    } else if (fmt === 'gcode') {
      gcodeData = await parseGcodeAsync(opts.bytes, undefined, opts.signal);
      printMeta = gcodeData.print;
      preserveBedCoordinates = true;
      hasSourceMaterials = true;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(gcodeData.extrudePositions, 3));
      geo.setAttribute('color', new THREE.BufferAttribute(gcodeData.extrudeFeatureColors, 3));
      const lines = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ vertexColors: true }));
      attachNamedPart(root, partObjects, lines, 'gcode-toolpath', opts.fileName);
    } else if (fmt === 'bazis-script' || fmt === 'bazis-xml' || fmt === 'cutlist-csv') {
      if (opts.precomputedFurniture && opts.precomputedFurniture.panels?.length) {
        furnitureMeta = opts.precomputedFurniture;
        materialsList = opts.precomputedMaterials;
      } else if (fmt === 'bazis-script') {
        const src = new TextDecoder('utf-8', { fatal: false }).decode(opts.bytes);
        let cutRows;
        const csvComp = (opts.companions || []).find((c) => c.toLowerCase().endsWith('.csv'));
        if (csvComp && opts.readCompanion) {
          try {
            const csvBytes = await opts.readCompanion(csvComp);
            cutRows = parseFurnitureCSVText(new TextDecoder('utf-8', { fatal: false }).decode(csvBytes));
          } catch {}
        }
        const res = await evaluateBazisScriptAsync(src, cutRows, csvComp, opts.signal);
        furnitureMeta = res.furniture; materialsList = res.materials;
      } else if (fmt === 'bazis-xml') {
        const res = parseBazisXML(new TextDecoder('utf-8', { fatal: false }).decode(opts.bytes));
        furnitureMeta = res.furniture; materialsList = res.materials;
      } else {
        const res = buildFurnitureFromCSV(new TextDecoder('utf-8', { fatal: false }).decode(opts.bytes), opts.fileName);
        furnitureMeta = res.furniture; materialsList = res.materials;
      }
      const built = assembleFurnitureScene(furnitureMeta);
      root = built.root; partObjects = built.partObjects; edgeBandingLines = built.edgeBandingLines;
      hasSourceMaterials = true;
    } else if (fmt === 'dxf') {
      const parsed = parseDXFToGroup(opts.bytes);
      root = parsed.root; partObjects = parsed.partObjects; hasSourceMaterials = true;
    } else if (fmt === 'dae') {
      const { ColladaLoader } = await loadExoticLoaders(opts.stepLoader, opts.signal);
      const manager = await createCompanionManager(opts, blobUrls);
      const res = new ColladaLoader(manager).parse(new TextDecoder().decode(opts.bytes), '');
      attachExchangeScene(res.scene, root, partObjects, 'dae');
      hasSourceMaterials = true;
    } else if (fmt === 'wrl') {
      const { VRMLLoader } = await loadExoticLoaders(opts.stepLoader, opts.signal);
      const manager = await createCompanionManager(opts, blobUrls);
      const scene = new VRMLLoader(manager).parse(new TextDecoder().decode(opts.bytes), '');
      attachExchangeScene(scene, root, partObjects, 'wrl');
      hasSourceMaterials = true;
    } else if (fmt === 'fbx') {
      const { FBXLoader } = await loadExoticLoaders(opts.stepLoader, opts.signal);
      const manager = new THREE.LoadingManager();
      manager.setURLModifier(makeStrictURLModifier('', new Map(), new Set(), false));
      const scene = new FBXLoader(manager).parse(toArrayBuffer(opts.bytes), '');
      attachExchangeScene(scene, root, partObjects, 'fbx');
      hasSourceMaterials = true;
    } else if (fmt === 'bazis-binary') {
      throw new Error('Bazis-Mebelshchik binary archive (.b3d/.fr3d/.f3d) is encrypted. Export as Bazis Script (.js/.bscript), XML (.xml/.bxml), CSV cutlist, OBJ+MTL, DAE, WRL, DXF, or STEP.');
    } else {
      throw new Error('Unsupported 3D format: ' + fmt);
    }
  } catch (err) {
    cleanupBlobs();
    disposeObjectTree(root);
    throw err;
  }

  if (!materialsList && hasSourceMaterials && !threeMf && !printMeta) {
    const matAgg = new Map<string, MaterialSummary>();
    root.traverse((ch) => {
      if (!(ch instanceof THREE.Mesh)) return;
      const mats = Array.isArray(ch.material) ? ch.material : [ch.material];
      for (const m of mats) {
        if (!m) continue;
        const name = (m.name || '').trim() || 'Material';
        const col = 'color' in m && m.color instanceof THREE.Color ? '#' + m.color.getHexString().toUpperCase() : undefined;
        const textured = Boolean('map' in m && (m as THREE.MeshStandardMaterial).map);
        const key = name + '|' + (col || '');
        const cur = matAgg.get(key) || { name, color: col, partCount: 0, textured };
        cur.partCount = (cur.partCount || 0) + 1;
        if (textured) cur.textured = true;
        matAgg.set(key, cur);
      }
    });
    if (matAgg.size > 0) materialsList = Array.from(matAgg.values());
  }
  const stats = analyzeObjectGeometry(root);
  const parts = buildPartList(partObjects);
  const { baselineRootPosition, baselinePartTransforms, baselineMaterials } = captureBaselines(root, partObjects);

  return {
    root,
    parts,
    partObjects,
    stats,
    format: reportedFormat,
    threeMf,
    print: printMeta,
    furniture: furnitureMeta,
    materials: materialsList,
    gcodeData,
    embeddedGcodeEntries,
    rawBytes,
    edgeBandingLines,
    animations,
    isPointCloud,
    hasVertexColors,
    hasSourceMaterials,
    preserveBedCoordinates,
    baselineRootPosition,
    baselinePartTransforms,
    baselineMaterials,
    dispose: () => {
      cleanupBlobs();
      disposeObjectTree(root);
      if (edgeBandingLines) { edgeBandingLines.geometry.dispose(); (edgeBandingLines.material as THREE.Material).dispose(); }
    },
  };
}
