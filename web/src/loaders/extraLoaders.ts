import * as THREE from 'three';
import { AMFLoader } from 'three/examples/jsm/loaders/AMFLoader.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { attachNamedPart, isZipBytes, normalizeRelativePath, unzipBounded } from './archiveUtils';
import { loadExoticLoaders } from './exoticLoaderBridge';
import type { StepAssetLoader } from './stepLoader';

const MAX_OFF_TRIANGLES = 2_000_000;
const MAX_CLOUD_POINTS = 2_000_000;
const RHINO_TIMEOUT_MS = 30_000;

let cachedRhinoWorkerUrl: string | null = null;
let cachedRhinoWasmBytes: Uint8Array | null = null;

export function disposeRhinoRuntime(): void {
  if (cachedRhinoWorkerUrl) {
    URL.revokeObjectURL(cachedRhinoWorkerUrl);
    cachedRhinoWorkerUrl = null;
  }
  cachedRhinoWasmBytes = null;
}

export function createVertexColorMesh(
  geo: THREE.BufferGeometry,
  hasVertexColors: boolean,
  roughness: number,
  metalness: number,
): THREE.Mesh {
  const mat = new THREE.MeshStandardMaterial({
    color: hasVertexColors ? 0xffffff : 0x9ea8b8,
    vertexColors: hasVertexColors,
    roughness,
    metalness,
    side: THREE.DoubleSide,
  });
  return new THREE.Mesh(geo, mat);
}

function buildPointCloudGroup(
  geo: THREE.BufferGeometry,
  hasVertexColors: boolean,
  partId: string,
  fileName: string,
): { root: THREE.Group; partObjects: Map<string, THREE.Object3D> } {
  const mat = new THREE.PointsMaterial({
    size: 2.0,
    sizeAttenuation: false,
    color: hasVertexColors ? 0xffffff : 0x7a8899,
    vertexColors: hasVertexColors,
  });
  const pts = new THREE.Points(geo, mat);
  pts.name = fileName;
  pts.userData.partId = partId;
  pts.userData.partName = fileName;
  const root = new THREE.Group();
  const partObjects = new Map<string, THREE.Object3D>();
  root.add(pts);
  partObjects.set(partId, pts);
  return { root, partObjects };
}

function collectSceneMeshParts(
  scene: THREE.Object3D,
  prefix: string,
  fallbackLabel: string,
): { root: THREE.Group; partObjects: Map<string, THREE.Object3D> } {
  const root = new THREE.Group();
  const partObjects = new Map<string, THREE.Object3D>();
  let idx = 0;
  scene.traverse((ch) => {
    if (ch instanceof THREE.Mesh) {
      const partId = `${prefix}-${idx}`;
      const name = ch.name || `${fallbackLabel} ${idx + 1}`;
      ch.userData.partId = partId;
      ch.userData.partName = name;
      partObjects.set(partId, ch);
      idx++;
    }
  });
  root.add(scene);
  return { root, partObjects };
}

export function parseOFFToGroup(
  bytes: Uint8Array,
  unitScale: number,
  fileName: string,
): { root: THREE.Group; partObjects: Map<string, THREE.Object3D>; isPointCloud: boolean; hasVertexColors: boolean } {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  const lines = text.split(/\r?\n/);
  let lineIdx = 0;
  const nextLine = (): string | null => {
    while (lineIdx < lines.length) {
      let l = lines[lineIdx++];
      const hash = l.indexOf('#');
      if (hash >= 0) l = l.slice(0, hash);
      l = l.trim();
      if (l.length > 0) return l;
    }
    return null;
  };

  const first = nextLine();
  if (!first) throw new Error('Invalid OFF file header.');
  const firstFields = first.split(/\s+/);
  const hdr = firstFields[0].toUpperCase();
  if (!hdr.endsWith('OFF')) throw new Error('Invalid OFF file header.');
  const hasColorFlag = hdr.includes('C');
  const countFields = firstFields.length >= 4 ? firstFields.slice(1) : (nextLine() || '').split(/\s+/);
  const nVerts = Number.parseInt(countFields[0] || '', 10);
  const nFaces = Number.parseInt(countFields[1] || '', 10);
  if (!Number.isFinite(nVerts) || nVerts <= 0 || nVerts > MAX_CLOUD_POINTS || !Number.isFinite(nFaces) || nFaces < 0 || nFaces > MAX_OFF_TRIANGLES) {
    throw new Error('Invalid OFF element counts.');
  }

  const coords = new Float32Array(nVerts * 3);
  const colors = new Float32Array(nVerts * 3);
  let hasVertexColors = false;
  for (let i = 0; i < nVerts; i++) {
    const line = nextLine();
    if (!line) throw new Error('Truncated OFF vertex section.');
    const fs = line.split(/\s+/);
    if (fs.length < 3) throw new Error('Invalid OFF vertex line.');
    const x = Number(fs[0]) * unitScale;
    const y = Number(fs[1]) * unitScale;
    const z = Number(fs[2]) * unitScale;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      throw new Error('Model contains non-finite vertex coordinates.');
    }
    coords[i * 3] = x;
    coords[i * 3 + 1] = y;
    coords[i * 3 + 2] = z;
    if (hasColorFlag && fs.length >= 6) {
      let r = Number(fs[3]);
      let g = Number(fs[4]);
      let b = Number(fs[5]);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        if (r > 1 || g > 1 || b > 1) { r /= 255; g /= 255; b /= 255; }
        colors[i * 3] = Math.min(1, Math.max(0, r));
        colors[i * 3 + 1] = Math.min(1, Math.max(0, g));
        colors[i * 3 + 2] = Math.min(1, Math.max(0, b));
        hasVertexColors = true;
      }
    }
  }

  const indices: number[] = [];
  for (let f = 0; f < nFaces; f++) {
    const line = nextLine();
    if (!line) break;
    const fs = line.split(/\s+/);
    const k = Number.parseInt(fs[0] || '', 10);
    if (!Number.isFinite(k) || k < 3 || fs.length < k + 1) continue;
    const i0 = Number.parseInt(fs[1], 10);
    if (i0 < 0 || i0 >= nVerts) continue;
    for (let j = 2; j < k; j++) {
      const ia = Number.parseInt(fs[j], 10);
      const ib = Number.parseInt(fs[j + 1], 10);
      if (ia >= 0 && ia < nVerts && ib >= 0 && ib < nVerts) {
        if (indices.length / 3 >= MAX_OFF_TRIANGLES) {
          throw new Error('OFF geometry exceeds triangle budget.');
        }
        indices.push(i0, ia, ib);
      }
    }
  }

  const root = new THREE.Group();
  const partObjects = new Map<string, THREE.Object3D>();
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(coords, 3));
  if (hasVertexColors) geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));

  if (indices.length >= 3) {
    geo.setIndex(indices);
    geo.computeVertexNormals();
    const mesh = createVertexColorMesh(geo, hasVertexColors, 0.56, 0.08);
    mesh.name = fileName;
    mesh.userData.partId = 'off-0';
    mesh.userData.partName = fileName;
    root.add(mesh);
    partObjects.set('off-0', mesh);
    return { root, partObjects, isPointCloud: false, hasVertexColors };
  }

  const cloud = buildPointCloudGroup(geo, hasVertexColors, 'off-0', fileName);
  return { ...cloud, isPointCloud: true, hasVertexColors };
}

export function parsePointCloudTextToGroup(
  bytes: Uint8Array,
  unitScale: number,
  fileName: string,
): { root: THREE.Group; partObjects: Map<string, THREE.Object3D>; hasVertexColors: boolean } {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  const lines = text.split(/\r?\n/);
  const pos: number[] = [];
  const col: number[] = [];
  let hasColors = false;
  let firstNonEmpty = true;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const fs = line.replace(/,/g, ' ').split(/\s+/);
    if (firstNonEmpty && fs.length === 1 && /^\d+$/u.test(fs[0])) {
      firstNonEmpty = false;
      continue;
    }
    firstNonEmpty = false;
    if (fs.length < 3) continue;
    const x = Number(fs[0]) * unitScale;
    const y = Number(fs[1]) * unitScale;
    const z = Number(fs[2]) * unitScale;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      if (pos.length === 0) continue;
      throw new Error('Model contains non-finite vertex coordinates.');
    }
    if (pos.length / 3 >= MAX_CLOUD_POINTS) {
      throw new Error('Point cloud exceeds vertex budget.');
    }
    pos.push(x, y, z);
    if (fs.length >= 6) {
      const off = fs.length >= 7 ? fs.length - 3 : 3;
      let r = Number(fs[off]);
      let g = Number(fs[off + 1]);
      let b = Number(fs[off + 2]);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        if (r > 1 || g > 1 || b > 1) { r /= 255; g /= 255; b /= 255; }
        col.push(Math.min(1, Math.max(0, r)), Math.min(1, Math.max(0, g)), Math.min(1, Math.max(0, b)));
        hasColors = true;
      } else {
        col.push(0.55, 0.62, 0.7);
      }
    }
  }
  if (pos.length === 0) throw new Error('Point cloud contains no valid points.');
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  if (hasColors && col.length === pos.length) {
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  } else {
    hasColors = false;
  }
  const cloud = buildPointCloudGroup(geo, hasColors, 'pts-0', fileName);
  return { ...cloud, hasVertexColors: hasColors };
}

function parseNumList(raw: string | null): number[] {
  if (!raw) return [];
  const tokens = raw.replace(/,/g, ' ').trim().split(/\s+/);
  const out: number[] = [];
  for (const t of tokens) {
    if (!t) continue;
    const n = Number(t);
    if (!Number.isFinite(n)) throw new Error('Model contains non-finite vertex coordinates.');
    out.push(n);
  }
  return out;
}

export function parseX3DToGroup(bytes: Uint8Array, unitScale: number): { root: THREE.Group; partObjects: Map<string, THREE.Object3D> } {
  const xmlText = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('Invalid X3D XML.');
  const root = new THREE.Group();
  const partObjects = new Map<string, THREE.Object3D>();
  let partIdx = 0;

  const walk = (el: Element, parentObj: THREE.Object3D) => {
    const tag = el.localName.toLowerCase();
    let target: THREE.Object3D = parentObj;
    if (tag === 'transform') {
      const g = new THREE.Group();
      const t = parseNumList(el.getAttribute('translation'));
      if (t.length >= 3) g.position.set(t[0] * unitScale, t[1] * unitScale, t[2] * unitScale);
      const r = parseNumList(el.getAttribute('rotation'));
      if (r.length >= 4) {
        const axis = new THREE.Vector3(r[0], r[1], r[2]);
        if (axis.lengthSq() > 0) g.setRotationFromAxisAngle(axis.normalize(), r[3]);
      }
      const sc = parseNumList(el.getAttribute('scale'));
      if (sc.length >= 3) g.scale.set(sc[0], sc[1], sc[2]);
      parentObj.add(g);
      target = g;
    } else if (tag === 'shape') {
      let color = new THREE.Color(0x9ea8b8);
      let opacity = 1;
      const matEl = el.querySelector('Material, material');
      if (matEl) {
        const dc = parseNumList(matEl.getAttribute('diffuseColor'));
        if (dc.length >= 3) color = new THREE.Color(dc[0], dc[1], dc[2]);
        const tr = Number(matEl.getAttribute('transparency'));
        if (Number.isFinite(tr) && tr > 0 && tr < 1) opacity = 1 - tr;
      }
      let geo: THREE.BufferGeometry | null = null;
      const ifs = el.querySelector('IndexedFaceSet, indexedfaceset');
      const its = el.querySelector('IndexedTriangleSet, indexedtriangleset');
      const box = el.querySelector('Box, box');
      const sph = el.querySelector('Sphere, sphere');
      const cyl = el.querySelector('Cylinder, cylinder');
      const cone = el.querySelector('Cone, cone');
      if (ifs || its) {
        const holder = (ifs || its)!;
        const coordEl = holder.querySelector('Coordinate, coordinate');
        const pts = parseNumList(coordEl?.getAttribute('point') || null);
        if (pts.length >= 9) {
          const scaled = new Float32Array(pts.length);
          for (let i = 0; i < pts.length; i++) scaled[i] = pts[i] * unitScale;
          const vertCount = Math.floor(pts.length / 3);
          const indices: number[] = [];
          if (ifs) {
            const ci = parseNumList(ifs.getAttribute('coordIndex'));
            let poly: number[] = [];
            const flush = () => {
              if (poly.length >= 3) {
                for (let k = 1; k + 1 < poly.length; k++) {
                  if (poly[0] < vertCount && poly[k] < vertCount && poly[k + 1] < vertCount) {
                    indices.push(poly[0], poly[k], poly[k + 1]);
                  }
                }
              }
              poly = [];
            };
            for (const v of ci) {
              if (v < 0) flush();
              else poly.push(Math.trunc(v));
            }
            flush();
          } else if (its) {
            const ci = parseNumList(its.getAttribute('index'));
            for (let i = 0; i + 2 < ci.length; i += 3) {
              const a = Math.trunc(ci[i]);
              const b = Math.trunc(ci[i + 1]);
              const c = Math.trunc(ci[i + 2]);
              if (a >= 0 && a < vertCount && b >= 0 && b < vertCount && c >= 0 && c < vertCount) {
                indices.push(a, b, c);
              }
            }
          }
          if (indices.length >= 3) {
            geo = new THREE.BufferGeometry();
            geo.setAttribute('position', new THREE.BufferAttribute(scaled, 3));
            geo.setIndex(indices);
            geo.computeVertexNormals();
          }
        }
      } else if (box) {
        const sz = parseNumList(box.getAttribute('size'));
        geo = new THREE.BoxGeometry((sz[0] || 2) * unitScale, (sz[1] || 2) * unitScale, (sz[2] || 2) * unitScale);
      } else if (sph) {
        const r = (Number(sph.getAttribute('radius')) || 1) * unitScale;
        geo = new THREE.SphereGeometry(r, 24, 16);
      } else if (cyl) {
        const r = (Number(cyl.getAttribute('radius')) || 1) * unitScale;
        const h = (Number(cyl.getAttribute('height')) || 2) * unitScale;
        geo = new THREE.CylinderGeometry(r, r, h, 24);
      } else if (cone) {
        const r = (Number(cone.getAttribute('bottomRadius')) || 1) * unitScale;
        const h = (Number(cone.getAttribute('height')) || 2) * unitScale;
        geo = new THREE.ConeGeometry(r, h, 24);
      }
      if (geo) {
        const mat = new THREE.MeshStandardMaterial({
          color,
          roughness: 0.55,
          metalness: 0.1,
          transparent: opacity < 1,
          opacity,
          side: THREE.DoubleSide,
        });
        const mesh = new THREE.Mesh(geo, mat);
        const partId = `x3d-${partIdx}`;
        const name = el.getAttribute('DEF') || `Shape ${partIdx + 1}`;
        attachNamedPart(parentObj, partObjects, mesh, partId, name);
        partIdx++;
      }
      return;
    }
    for (const child of Array.from(el.children)) walk(child, target);
  };

  walk(doc.documentElement, root);
  if (partIdx === 0) throw new Error('X3D file contains no renderable geometry.');
  return { root, partObjects };
}

export async function parseKMZToGroup(
  bytes: Uint8Array,
  blobUrls: string[],
  assetLoader?: StepAssetLoader,
  signal?: AbortSignal,
): Promise<{ root: THREE.Group; partObjects: Map<string, THREE.Object3D> }> {
  const zip = unzipBounded(bytes, 'KMZ');
  const normalized = new Map<string, Uint8Array>();
  for (const [k, v] of Object.entries(zip)) {
    if (k.endsWith('/') || v.byteLength === 0) continue;
    const norm = normalizeRelativePath('', k);
    if (norm) normalized.set(norm, v);
  }
  let daePath: string | null = null;
  const kmlBytes = normalized.get('doc.kml');
  if (kmlBytes) {
    const kmlDoc = new DOMParser().parseFromString(new TextDecoder('utf-8', { fatal: false }).decode(kmlBytes), 'application/xml');
    const href = kmlDoc.querySelector('Placemark Model Link href, Model Link href')?.textContent?.trim() || '';
    const normHref = normalizeRelativePath('', href);
    if (normHref && normalized.has(normHref)) daePath = normHref;
  }
  if (!daePath) {
    for (const key of normalized.keys()) {
      if (key.toLowerCase().endsWith('.dae')) {
        daePath = key;
        break;
      }
    }
  }
  if (!daePath) throw new Error('KMZ archive contains no COLLADA model.');
  const daeDir = daePath.includes('/') ? daePath.slice(0, daePath.lastIndexOf('/')) : '';
  const blobMap = new Map<string, string>();
  for (const [rel, data] of normalized.entries()) {
    if (rel === daePath || rel.toLowerCase().endsWith('.kml')) continue;
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    const url = URL.createObjectURL(new Blob([copy as BlobPart]));
    blobUrls.push(url);
    blobMap.set(rel, url);
  }
  const ownedBlobs = new Set(blobUrls);
  const manager = new THREE.LoadingManager();
  manager.setURLModifier((rawUrl: string) => {
    const u = rawUrl.trim();
    if (u.startsWith('data:') || ownedBlobs.has(u)) return u;
    const norm = normalizeRelativePath(daeDir, u) || normalizeRelativePath('', u);
    if (norm && blobMap.has(norm)) return blobMap.get(norm)!;
    throw new Error('Blocked unauthorized or unresolved external resource.');
  });
  const daeText = new TextDecoder('utf-8', { fatal: false }).decode(normalized.get(daePath)!);
  const { ColladaLoader } = await loadExoticLoaders(assetLoader, signal);
  const parsed = new ColladaLoader(manager).parse(daeText, '');
  return collectSceneMeshParts(parsed.scene, 'kmz', 'Mesh');
}

export function parseAMFToGroup(bytes: Uint8Array): { root: THREE.Group; partObjects: Map<string, THREE.Object3D> } {
  let payload = bytes;
  if (isZipBytes(bytes)) {
    const zip = unzipBounded(bytes, 'AMF');
    const entries = Object.entries(zip).filter(([k, v]) => !k.endsWith('/') && v.byteLength > 0);
    const xmlEntry = entries.find(([k]) => k.toLowerCase().endsWith('.amf') || k.toLowerCase().endsWith('.xml')) || entries[0];
    if (!xmlEntry) throw new Error('AMF archive contains no XML payload.');
    payload = xmlEntry[1];
  }
  const buf = new Uint8Array(payload.byteLength);
  buf.set(payload);
  const loader = new AMFLoader();
  const scene = loader.parse(buf.buffer);
  return collectSceneMeshParts(scene, 'amf', 'Volume');
}

export async function createOfflineDracoLoader(
  assetLoader: StepAssetLoader,
  blobUrls: string[],
  signal?: AbortSignal,
  timeoutMs = 30_000,
): Promise<DRACOLoader> {
  if (signal?.aborted) throw new DOMException('Model load aborted.', 'AbortError');
  const internalAbort = new AbortController();
  const onParentAbort = () => internalAbort.abort();
  signal?.addEventListener('abort', onParentAbort, { once: true });
  const dracoAssets = ['wasm/draco/draco_wasm_wrapper.js', 'wasm/draco/draco_decoder.wasm'] as const;
  const evictDracoAssets = () => {
    internalAbort.abort();
    for (const a of dracoAssets) assetLoader.evictAsset?.(a);
  };
  const fetchPair = Promise.all([
    assetLoader.readAsset(dracoAssets[0], internalAbort.signal),
    assetLoader.readAsset(dracoAssets[1], internalAbort.signal),
  ]);
  const [wrapperBytes, wasmBytes] = await new Promise<[Uint8Array, Uint8Array]>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      signal?.removeEventListener('abort', onParentAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      evictDracoAssets();
      cleanup();
      reject(new DOMException('Model load aborted.', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      evictDracoAssets();
      cleanup();
      reject(new Error('Operation timed out.'));
    }, Math.max(1, timeoutMs));
    fetchPair.then(
      (res) => { if (!settled) { settled = true; cleanup(); resolve(res); } },
      (err) => { if (!settled) { settled = true; evictDracoAssets(); cleanup(); reject(err); } },
    );
  });
  if (signal?.aborted) throw new DOMException('Model load aborted.', 'AbortError');
  const wrapperCopy = new Uint8Array(wrapperBytes.byteLength);
  wrapperCopy.set(wrapperBytes);
  const wasmCopy = new Uint8Array(wasmBytes.byteLength);
  wasmCopy.set(wasmBytes);
  const wrapperUrl = URL.createObjectURL(new Blob([wrapperCopy as BlobPart], { type: 'text/javascript' }));
  const wasmUrl = URL.createObjectURL(new Blob([wasmCopy as BlobPart], { type: 'application/wasm' }));
  blobUrls.push(wrapperUrl, wasmUrl);
  const manager = new THREE.LoadingManager();
  manager.setURLModifier((rawUrl: string) => {
    const u = rawUrl.trim();
    if (u.endsWith('draco_wasm_wrapper.js')) return wrapperUrl;
    if (u.endsWith('draco_decoder.wasm')) return wasmUrl;
    if (u === wrapperUrl || u === wasmUrl) return u;
    throw new Error('Blocked unauthorized or unresolved external resource.');
  });
  const draco = new DRACOLoader(manager);
  draco.setDecoderPath('');
  draco.setDecoderConfig({ type: 'wasm' });
  return draco;
}

interface RhinoWorkerMesh {
  name: string;
  positions: Float32Array;
  normals?: Float32Array;
  indices?: Uint32Array;
  color?: [number, number, number];
}

const RHINO_WORKER_HARNESS = `
self.onmessage = async (ev) => {
  try {
    const { fileBytes, wasmBytes } = ev.data;
    const rhino = await self.rhino3dm({ wasmBinary: new Uint8Array(wasmBytes) });
    const doc = rhino.File3dm.fromByteArray(new Uint8Array(fileBytes));
    if (!doc) throw new Error('Invalid Rhino 3DM (.3dm) file.');
    const objects = doc.objects();
    const layers = doc.layers();
    const meshes = [];
    const transfer = [];
    const pushMesh = (mesh, name, color) => {
      if (!mesh) return;
      const verts = mesh.vertices();
      const faces = mesh.faces();
      const vCount = verts ? verts.count : 0;
      const fCount = faces ? faces.count : 0;
      if (vCount <= 0 || fCount <= 0) return;
      const positions = new Float32Array(vCount * 3);
      for (let i = 0; i < vCount; i++) {
        const p = verts.get(i);
        positions[i * 3] = p[0];
        positions[i * 3 + 1] = p[1];
        positions[i * 3 + 2] = p[2];
      }
      const idxArr = [];
      for (let i = 0; i < fCount; i++) {
        const f = faces.get(i);
        idxArr.push(f[0], f[1], f[2]);
        if (f[2] !== f[3]) idxArr.push(f[0], f[2], f[3]);
      }
      const indices = new Uint32Array(idxArr);
      transfer.push(positions.buffer, indices.buffer);
      meshes.push({ name, positions, indices, color });
    };
    for (let i = 0; i < objects.count; i++) {
      const obj = objects.get(i);
      const geom = obj.geometry();
      const attrs = obj.attributes();
      const name = (attrs && attrs.name) || ('Rhino Object ' + (i + 1));
      let color = [0.62, 0.66, 0.72];
      try {
        const dc = attrs && attrs.drawColor ? attrs.drawColor(doc) : null;
        if (dc && (dc.r || dc.g || dc.b)) color = [dc.r / 255, dc.g / 255, dc.b / 255];
        else if (attrs && layers && attrs.layerIndex >= 0 && attrs.layerIndex < layers.count) {
          const lc = layers.get(attrs.layerIndex).color;
          if (lc && (lc.r || lc.g || lc.b)) color = [lc.r / 255, lc.g / 255, lc.b / 255];
        }
      } catch {}
      if (geom instanceof rhino.Mesh) {
        pushMesh(geom, name, color);
      } else if (geom instanceof rhino.Brep) {
        const bf = geom.faces();
        for (let fi = 0; fi < bf.count; fi++) {
          const m = bf.get(fi).getMesh(rhino.MeshType.Any);
          if (m) { pushMesh(m, name + ' #' + (fi + 1), color); m.delete(); }
        }
      } else if (geom instanceof rhino.Extrusion) {
        const m = geom.getMesh(rhino.MeshType.Any);
        if (m) { pushMesh(m, name, color); m.delete(); }
      } else if (geom instanceof rhino.SubD) {
        geom.subdivide(2);
        const m = rhino.Mesh.createFromSubDControlNet(geom);
        if (m) { pushMesh(m, name, color); m.delete(); }
      }
      if (geom && geom.delete) geom.delete();
      if (attrs && attrs.delete) attrs.delete();
      if (obj && obj.delete) obj.delete();
    }
    doc.delete();
    self.postMessage({ ok: true, meshes }, transfer);
  } catch (err) {
    self.postMessage({ ok: false, error: err && err.message ? err.message : String(err) });
  }
};
`;

export async function parseRhino3DMToGroup(
  bytes: Uint8Array,
  loader: StepAssetLoader,
  signal?: AbortSignal,
): Promise<{ root: THREE.Group; partObjects: Map<string, THREE.Object3D> }> {
  if (signal?.aborted) throw new DOMException('Model load aborted.', 'AbortError');
  if (!cachedRhinoWorkerUrl || !cachedRhinoWasmBytes) {
    loader.onProgress?.('Loading Rhino 3DM kernel…');
    const [jsBytes, wasmBytes] = await Promise.all([
      loader.readAsset('wasm/rhino3dm/rhino3dm.js'),
      loader.readAsset('wasm/rhino3dm/rhino3dm.wasm'),
    ]);
    if (signal?.aborted) throw new DOMException('Model load aborted.', 'AbortError');
    cachedRhinoWorkerUrl = URL.createObjectURL(new Blob([jsBytes as BlobPart, '\n', RHINO_WORKER_HARNESS], { type: 'text/javascript' }));
    cachedRhinoWasmBytes = wasmBytes;
  }
  loader.onProgress?.('Decoding Rhino 3DM geometry…');
  const meshes = await new Promise<RhinoWorkerMesh[]>((resolve, reject) => {
    const worker = new Worker(cachedRhinoWorkerUrl!);
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      worker.terminate();
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAbort = () => fail(new DOMException('Model load aborted.', 'AbortError'));
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => fail(new Error('Rhino 3DM decoding timed out.')), RHINO_TIMEOUT_MS);
    worker.onmessage = (ev) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!ev.data?.ok) {
        reject(new Error(ev.data?.error || 'Could not parse 3D file.'));
        return;
      }
      resolve(ev.data.meshes as RhinoWorkerMesh[]);
    };
    worker.onerror = (ev) => fail(new Error(ev.message || 'Rhino 3DM worker error.'));
    const fileCopy = bytes.slice().buffer;
    const wasmCopy = cachedRhinoWasmBytes!.slice().buffer;
    worker.postMessage({ fileBytes: fileCopy, wasmBytes: wasmCopy }, [fileCopy, wasmCopy]);
  });
  if (!meshes.length) throw new Error('Rhino 3DM file contains no renderable meshes.');
  const root = new THREE.Group();
  const partObjects = new Map<string, THREE.Object3D>();
  meshes.forEach((m, idx) => {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(m.positions, 3));
    if (m.indices) geo.setIndex(new THREE.BufferAttribute(m.indices, 1));
    geo.computeVertexNormals();
    const col = m.color ? new THREE.Color(m.color[0], m.color[1], m.color[2]) : new THREE.Color(0x9ea8b8);
    const mat = new THREE.MeshStandardMaterial({ color: col, roughness: 0.52, metalness: 0.1, side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(geo, mat);
    const partId = `rhino-${idx}`;
    mesh.name = m.name || `Rhino Mesh ${idx + 1}`;
    mesh.userData.partId = partId;
    mesh.userData.partName = mesh.name;
    root.add(mesh);
    partObjects.set(partId, mesh);
  });
  return { root, partObjects };
}
