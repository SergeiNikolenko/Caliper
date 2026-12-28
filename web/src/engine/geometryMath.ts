import * as THREE from 'three';
import type { GeometryStats, ManifoldReport, UpAxis } from '../types';

export const MAX_MANIFOLD_TRIANGLES = 250_000;
const MAX_CONTAINMENT_TRI_CHECKS = 5_000_000;

interface TriShellRecord {
  vIdx: number;
  vol: number;
  minX: number; minY: number; minZ: number;
  maxX: number; maxY: number; maxZ: number;
  ax: number; ay: number; az: number;
  bx: number; by: number; bz: number;
  cx: number; cy: number; cz: number;
}

const CONTAINMENT_RAYS: ReadonlyArray<readonly [number, number, number]> = [
  [1.0, 0.3713906763541037, 0.2182178902359924],
  [0.2873478855663454, 1.0, 0.4193139346887673],
  [0.19611613513818404, 0.4902903378454601, 1.0],
];

function rayHitsTri(
  ox: number, oy: number, oz: number,
  dx: number, dy: number, dz: number,
  t: TriShellRecord,
): boolean {
  const eps = 1e-11;
  const e1x = t.bx - t.ax, e1y = t.by - t.ay, e1z = t.bz - t.az;
  const e2x = t.cx - t.ax, e2y = t.cy - t.ay, e2z = t.cz - t.az;
  const hx = dy * e2z - dz * e2y;
  const hy = dz * e2x - dx * e2z;
  const hz = dx * e2y - dy * e2x;
  const det = e1x * hx + e1y * hy + e1z * hz;
  if (det > -eps && det < eps) return false;
  const invDet = 1.0 / det;
  const sx = ox - t.ax, sy = oy - t.ay, sz = oz - t.az;
  const u = invDet * (sx * hx + sy * hy + sz * hz);
  if (u < 0.0 || u > 1.0) return false;
  const qx = sy * e1z - sz * e1y;
  const qy = sz * e1x - sx * e1z;
  const qz = sx * e1y - sy * e1x;
  const v = invDet * (dx * qx + dy * qy + dz * qz);
  if (v < 0.0 || u + v > 1.0) return false;
  const dist = invDet * (e2x * qx + e2y * qy + e2z * qz);
  return dist > 1e-7;
}

function pointInsideShellTris(pt: readonly [number, number, number], tris: TriShellRecord[]): boolean {
  let votes = 0;
  for (const dir of CONTAINMENT_RAYS) {
    let hits = 0;
    for (let i = 0; i < tris.length; i++) {
      if (rayHitsTri(pt[0], pt[1], pt[2], dir[0], dir[1], dir[2], tris[i])) hits++;
    }
    if ((hits & 1) === 1) votes++;
  }
  return votes >= 2;
}

function sampleShellPoints(tris: TriShellRecord[]): Array<[number, number, number]> {
  if (tris.length === 0) return [];
  const f = tris[0];
  const pts: Array<[number, number, number]> = [[
    (f.ax + f.bx + f.cx) / 3,
    (f.ay + f.by + f.cy) / 3,
    (f.az + f.bz + f.cz) / 3,
  ]];
  const ex: Array<[number, number, number]> = [
    [f.ax, f.ay, f.az], [f.ax, f.ay, f.az], [f.ax, f.ay, f.az],
    [f.ax, f.ay, f.az], [f.ax, f.ay, f.az], [f.ax, f.ay, f.az],
  ];
  for (let i = 0; i < tris.length; i++) {
    const t = tris[i];
    const vs: Array<[number, number, number]> = [[t.ax, t.ay, t.az], [t.bx, t.by, t.bz], [t.cx, t.cy, t.cz]];
    for (const v of vs) {
      if (v[0] < ex[0][0]) ex[0] = v;
      if (v[0] > ex[1][0]) ex[1] = v;
      if (v[1] < ex[2][1]) ex[2] = v;
      if (v[1] > ex[3][1]) ex[3] = v;
      if (v[2] < ex[4][2]) ex[4] = v;
      if (v[2] > ex[5][2]) ex[5] = v;
    }
  }
  for (const cand of ex) {
    if (!pts.some((p) => Math.abs(p[0] - cand[0]) < 1e-6 && Math.abs(p[1] - cand[1]) < 1e-6 && Math.abs(p[2] - cand[2]) < 1e-6)) {
      pts.push(cand);
    }
  }
  return pts;
}

export const MATERIAL_DENSITIES: Record<string, number> = {
  PLA: 1.24,
  PETG: 1.27,
  ABS: 1.04,
  ASA: 1.07,
  TPU: 1.21,
  'PA-CF': 1.22,
  Resin: 1.15,
  'ЛДСП': 0.68,
  'МДФ': 0.76,
  'Фанера': 0.65,
};

const VERT_EDGE_STRIDE = 1_048_576;

class QuantVertexTable {
  private qx: Int32Array;
  private qy: Int32Array;
  private qz: Int32Array;
  public coords: Float64Array;
  private next: Int32Array;
  private buckets: Int32Array;
  private mask: number;
  private overflow: Map<string, number> | null = null;
  public count = 0;

  constructor(estVerts: number) {
    const cap = Math.max(256, estVerts);
    let bSize = 1024;
    while (bSize < cap * 2) bSize <<= 1;
    this.qx = new Int32Array(cap);
    this.qy = new Int32Array(cap);
    this.qz = new Int32Array(cap);
    this.coords = new Float64Array(cap * 3);
    this.next = new Int32Array(cap);
    this.buckets = new Int32Array(bSize).fill(-1);
    this.mask = bSize - 1;
  }

  private grow(): void {
    const nextCap = this.qx.length * 2;
    const nqx = new Int32Array(nextCap); nqx.set(this.qx); this.qx = nqx;
    const nqy = new Int32Array(nextCap); nqy.set(this.qy); this.qy = nqy;
    const nqz = new Int32Array(nextCap); nqz.set(this.qz); this.qz = nqz;
    const ncoords = new Float64Array(nextCap * 3); ncoords.set(this.coords); this.coords = ncoords;
    const nnext = new Int32Array(nextCap); nnext.set(this.next); this.next = nnext;
  }

  private allocCoords(x: number, y: number, z: number): number {
    if (this.count >= this.qx.length) this.grow();
    const id = this.count++;
    this.coords[id * 3] = x;
    this.coords[id * 3 + 1] = y;
    this.coords[id * 3 + 2] = z;
    return id;
  }

  public intern(x: number, y: number, z: number): number {
    const rx = Math.round(x * 1e4);
    const ry = Math.round(y * 1e4);
    const rz = Math.round(z * 1e4);
    if (rx < -2147483647 || rx > 2147483647 || ry < -2147483647 || ry > 2147483647 || rz < -2147483647 || rz > 2147483647) {
      if (!this.overflow) this.overflow = new Map();
      const k = `${rx},${ry},${rz}`;
      const ex = this.overflow.get(k);
      if (ex !== undefined) return ex;
      const id = this.allocCoords(x, y, z);
      this.overflow.set(k, id);
      return id;
    }
    const h = (Math.imul(rx, 73856093) ^ Math.imul(ry, 19349663) ^ Math.imul(rz, 83492791)) & this.mask;
    let cur = this.buckets[h];
    while (cur !== -1) {
      if (this.qx[cur] === rx && this.qy[cur] === ry && this.qz[cur] === rz) return cur;
      cur = this.next[cur];
    }
    const id = this.allocCoords(x, y, z);
    this.qx[id] = rx;
    this.qy[id] = ry;
    this.qz[id] = rz;
    this.next[id] = this.buckets[h];
    this.buckets[h] = id;
    return id;
  }
}

export function isManifoldSolidCapEligible(manifold: ManifoldReport, isPointCloud: boolean): boolean {
  return !isPointCloud && manifold.checked && manifold.watertight === true && manifold.invertedWinding === false;
}

export function countObjectTriangles(root: THREE.Object3D): number {
  let total = 0;
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh && obj.geometry) {
      const idx = obj.geometry.getIndex();
      const pos = obj.geometry.getAttribute('position');
      if (pos) total += idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
    }
  });
  return total;
}

function forEachMeshTriangle(
  mesh: THREE.Mesh,
  visitor: (i0: number, i1: number, i2: number, va: THREE.Vector3, vb: THREE.Vector3, vc: THREE.Vector3) => void,
): void {
  const pos = mesh.geometry?.getAttribute('position');
  if (!pos) return;
  const index = mesh.geometry.getIndex();
  const triCount = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);
  const va = new THREE.Vector3();
  const vb = new THREE.Vector3();
  const vc = new THREE.Vector3();
  for (let t = 0; t < triCount; t++) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    va.fromBufferAttribute(pos, i0).applyMatrix4(mesh.matrixWorld);
    vb.fromBufferAttribute(pos, i1).applyMatrix4(mesh.matrixWorld);
    vc.fromBufferAttribute(pos, i2).applyMatrix4(mesh.matrixWorld);
    visitor(i0, i1, i2, va, vb, vc);
  }
}

function deltaVec(from: [number, number, number], to: [number, number, number]): THREE.Vector3 {
  return new THREE.Vector3(to[0] - from[0], to[1] - from[1], to[2] - from[2]);
}

function isFiniteVector(v: THREE.Vector3): boolean {
  return Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
}

export function analyzeObjectGeometry(root: THREE.Object3D): GeometryStats {
  root.updateWorldMatrix(true, true);
  const box = new THREE.Box3();
  let triangles = 0;
  let vertices = 0;
  let signedVol = 0;
  let area = 0;
  let partCount = 0;
  let hasPointCloud = false;
  const estimatedTris = countObjectTriangles(root);
  root.traverse((obj) => {
    if (obj instanceof THREE.Points && obj.geometry) {
      partCount++;
      hasPointCloud = true;
    } else if (obj instanceof THREE.Line && obj.geometry) {
      partCount++;
    } else if (obj instanceof THREE.Mesh && obj.geometry) {
      partCount++;
    }
  });

  const trackEdges = estimatedTris > 0 && estimatedTris <= MAX_MANIFOLD_TRIANGLES;
  const vTable = trackEdges ? new QuantVertexTable(Math.min(estimatedTris * 2, 750_000)) : null;
  const edgeCounts = trackEdges ? new Map<number, number>() : null;
  let ufParent = trackEdges ? new Int32Array(Math.max(256, Math.min(estimatedTris * 2, 750_000))) : new Int32Array(0);
  let ufLen = 0;
  const triVertIdx = trackEdges ? new Int32Array(estimatedTris * 3) : null;
  const triVols = trackEdges ? new Float64Array(estimatedTris) : null;
  let trackedTris = 0;
  const ensureUf = (id: number): void => {
    if (id < ufLen) return;
    if (id >= ufParent.length) {
      const next = new Int32Array(Math.max(ufParent.length * 2, id + 1));
      next.set(ufParent);
      ufParent = next;
    }
    for (let k = ufLen; k <= id; k++) ufParent[k] = k;
    ufLen = id + 1;
  };
  const ufFind = (x: number): number => {
    let cur = x;
    while (ufParent[cur] !== cur) {
      ufParent[cur] = ufParent[ufParent[cur]];
      cur = ufParent[cur];
    }
    return cur;
  };
  const ufUnion = (a: number, b: number): void => {
    const ra = ufFind(a);
    const rb = ufFind(b);
    if (ra !== rb) ufParent[rb] = ra;
  };
  const addEdge = (u: number, v: number): void => {
    if (u === v || !edgeCounts) return;
    let lo: number, hi: number, fwd: boolean;
    if (u < v) { lo = u; hi = v; fwd = true; } else { lo = v; hi = u; fwd = false; }
    const ek = lo * VERT_EDGE_STRIDE + hi;
    const prev = edgeCounts.get(ek) || 0;
    const f = prev >>> 4;
    const r = prev & 0xf;
    const nf = fwd ? (f < 3 ? f + 1 : 3) : f;
    const nr = fwd ? r : (r < 3 ? r + 1 : 3);
    edgeCounts.set(ek, (nf << 4) | nr);
  };
  const va = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  const cross = new THREE.Vector3();

  root.traverse((obj) => {
    if ((obj instanceof THREE.Points || obj instanceof THREE.Line) && obj.geometry) {
      const pos = obj.geometry.getAttribute('position');
      if (!pos) return;
      vertices += pos.count;
      for (let i = 0; i < pos.count; i++) {
        va.fromBufferAttribute(pos, i).applyMatrix4(obj.matrixWorld);
        if (!isFiniteVector(va)) {
          throw new Error('Model contains non-finite vertex coordinates.');
        }
        box.expandByPoint(va);
      }
      return;
    }
    if (!(obj instanceof THREE.Mesh) || !obj.geometry) return;
    const pos = obj.geometry.getAttribute('position');
    if (!pos) return;
    vertices += pos.count;
    forEachMeshTriangle(obj, (_i0, _i1, _i2, a, b, c) => {
      if (!isFiniteVector(a) || !isFiniteVector(b) || !isFiniteVector(c)) {
        throw new Error('Model contains non-finite vertex coordinates.');
      }
      box.expandByPoint(a);
      box.expandByPoint(b);
      box.expandByPoint(c);
      triangles++;

      cross.crossVectors(b, c);
      const triVol = a.dot(cross) / 6.0;
      signedVol += triVol;

      ab.subVectors(b, a);
      ac.subVectors(c, a);
      cross.crossVectors(ab, ac);
      area += 0.5 * cross.length();

      if (trackEdges && vTable && triVertIdx && triVols) {
        const ia = vTable.intern(a.x, a.y, a.z);
        const ib = vTable.intern(b.x, b.y, b.z);
        const ic = vTable.intern(c.x, c.y, c.z);
        ensureUf(ia);
        ensureUf(ib);
        ensureUf(ic);
        addEdge(ia, ib);
        addEdge(ib, ic);
        addEdge(ic, ia);
        ufUnion(ia, ib);
        ufUnion(ib, ic);
        const base = trackedTris * 3;
        triVertIdx[base] = ia;
        triVertIdx[base + 1] = ib;
        triVertIdx[base + 2] = ic;
        triVols[trackedTris] = triVol;
        trackedTris++;
      }
    });
  });

  if (box.isEmpty()) {
    box.set(new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, 0));
  }
  const size = new THREE.Vector3();
  box.getSize(size);

  let manifold: ManifoldReport;
  const openVerts: number[] = [];

  if (triangles === 0) {
    manifold = {
      status: 'inapplicable',
      checked: false,
      watertight: null,
      openEdges: null,
      nonManifoldEdges: null,
      invertedWinding: null,
      reason: hasPointCloud ? 'point_cloud' : 'no_triangles',
    };
  } else if (!trackEdges) {
    manifold = {
      status: 'unchecked',
      checked: false,
      watertight: null,
      openEdges: null,
      nonManifoldEdges: null,
      invertedWinding: null,
      reason: 'exceeds_250k_triangles',
    };
  } else {
    let openEdges = 0;
    let nonManifoldEdges = 0;
    let inconsistentWindingEdges = 0;
    const vc = vTable!.coords;
    for (const [ek, packed] of edgeCounts!.entries()) {
      const fwd = packed >>> 4;
      const rev = packed & 0xf;
      const count = fwd + rev;
      if (count === 1) {
        openEdges++;
        const lo = Math.floor(ek / VERT_EDGE_STRIDE);
        const hi = ek - lo * VERT_EDGE_STRIDE;
        openVerts.push(vc[lo * 3], vc[lo * 3 + 1], vc[lo * 3 + 2], vc[hi * 3], vc[hi * 3 + 1], vc[hi * 3 + 2]);
      } else if (count > 2) {
        nonManifoldEdges++;
      } else if (count === 2 && (fwd !== 1 || rev !== 1)) {
        inconsistentWindingEdges++;
      }
    }
    let standaloneInvertedShell = false;
    let orientationAmbiguous = false;
    if (openEdges === 0 && nonManifoldEdges === 0 && inconsistentWindingEdges === 0 && trackedTris > 0 && triVertIdx && triVols) {
      const shellVols = new Map<number, number>();
      for (let ti = 0; ti < trackedTris; ti++) {
        const rootId = ufFind(triVertIdx[ti * 3]);
        shellVols.set(rootId, (shellVols.get(rootId) || 0) + triVols[ti]);
      }
      let hasNegShell = false;
      for (const sv of shellVols.values()) {
        if (sv < -1e-6) { hasNegShell = true; break; }
      }
      if (hasNegShell) {
      const shells = new Map<number, { vol: number; minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number; tris: TriShellRecord[] }>();
      for (let ti = 0; ti < trackedTris; ti++) {
        const base = ti * 3;
        const ia = triVertIdx[base];
        const ib = triVertIdx[base + 1];
        const ic = triVertIdx[base + 2];
        const ax = vc[ia * 3], ay = vc[ia * 3 + 1], az = vc[ia * 3 + 2];
        const bx = vc[ib * 3], by = vc[ib * 3 + 1], bz = vc[ib * 3 + 2];
        const cx = vc[ic * 3], cy = vc[ic * 3 + 1], cz = vc[ic * 3 + 2];
        const t: TriShellRecord = {
          vIdx: ia,
          vol: triVols[ti],
          minX: Math.min(ax, bx, cx), minY: Math.min(ay, by, cy), minZ: Math.min(az, bz, cz),
          maxX: Math.max(ax, bx, cx), maxY: Math.max(ay, by, cy), maxZ: Math.max(az, bz, cz),
          ax, ay, az, bx, by, bz, cx, cy, cz,
        };
        const rootId = ufFind(ia);
        const sh = shells.get(rootId);
        if (!sh) {
          shells.set(rootId, { vol: t.vol, minX: t.minX, minY: t.minY, minZ: t.minZ, maxX: t.maxX, maxY: t.maxY, maxZ: t.maxZ, tris: [t] });
        } else {
          sh.vol += t.vol;
          sh.tris.push(t);
          if (t.minX < sh.minX) sh.minX = t.minX;
          if (t.minY < sh.minY) sh.minY = t.minY;
          if (t.minZ < sh.minZ) sh.minZ = t.minZ;
          if (t.maxX > sh.maxX) sh.maxX = t.maxX;
          if (t.maxY > sh.maxY) sh.maxY = t.maxY;
          if (t.maxZ > sh.maxZ) sh.maxZ = t.maxZ;
        }
      }
      let containmentWork = 0;
      for (const [id, neg] of shells.entries()) {
        if (neg.vol >= -1e-6) continue;
        const candPos: Array<{ tris: TriShellRecord[] }> = [];
        const candNeg: Array<{ tris: TriShellRecord[] }> = [];
        for (const [otherId, other] of shells.entries()) {
          if (otherId === id) continue;
          if (other.minX <= neg.minX + 1e-3 && other.maxX >= neg.maxX - 1e-3 &&
              other.minY <= neg.minY + 1e-3 && other.maxY >= neg.maxY - 1e-3 &&
              other.minZ <= neg.minZ + 1e-3 && other.maxZ >= neg.maxZ - 1e-3) {
            if (other.vol > 1e-6) candPos.push(other);
            else if (other.vol < -1e-6) candNeg.push(other);
          }
        }
        if (candPos.length === 0) {
          standaloneInvertedShell = true;
          break;
        }
        const samples = sampleShellPoints(neg.tris);
        let candTris = 0;
        for (const s of candPos) candTris += s.tris.length;
        for (const s of candNeg) candTris += s.tris.length;
        containmentWork += candTris * samples.length * CONTAINMENT_RAYS.length;
        if (containmentWork > MAX_CONTAINMENT_TRI_CHECKS) {
          orientationAmbiguous = true;
          break;
        }
        let allInside = true;
        for (const pt of samples) {
          let encPos = 0;
          for (const pos of candPos) {
            if (pointInsideShellTris(pt, pos.tris)) encPos++;
          }
          let encNeg = 0;
          for (const oth of candNeg) {
            if (pointInsideShellTris(pt, oth.tris)) encNeg++;
          }
          if (encPos <= encNeg) {
            allInside = false;
            break;
          }
        }
        if (!allInside) {
          standaloneInvertedShell = true;
          break;
        }
      }
      }
    }
    const totalNonManifold = nonManifoldEdges + inconsistentWindingEdges;
    const watertight = openEdges === 0 && totalNonManifold === 0;
    const invertedWinding = signedVol < -1e-6 || inconsistentWindingEdges > 0 || standaloneInvertedShell || orientationAmbiguous;
    const status = totalNonManifold > 0
      ? 'non_manifold'
      : openEdges > 0
        ? 'open'
        : 'watertight';
    const reason = inconsistentWindingEdges > 0 && nonManifoldEdges === 0
      ? 'inconsistent_winding'
      : (orientationAmbiguous
        ? 'ambiguous_shell_orientation'
        : (standaloneInvertedShell && signedVol >= -1e-6 ? 'inverted_shell' : undefined));
    manifold = {
      status,
      checked: true,
      watertight,
      openEdges,
      nonManifoldEdges: totalNonManifold,
      invertedWinding,
      ...(reason ? { reason } : {}),
    };
  }

  const volumeCm3 = (manifold.checked && manifold.watertight === true && manifold.invertedWinding === false && signedVol > 1e-9)
    ? round3(signedVol / 1000)
    : null;
  const surfaceAreaCm2 = triangles > 0 ? round2(area / 100) : null;

  return {
    dimensionsMm: [round2(size.x), round2(size.y), round2(size.z)],
    bboxMin: [round3(box.min.x), round3(box.min.y), round3(box.min.z)],
    bboxMax: [round3(box.max.x), round3(box.max.y), round3(box.max.z)],
    volumeCm3,
    surfaceAreaCm2,
    triangles,
    vertices,
    partCount,
    manifold,
    openEdgePositions: new Float32Array(openVerts),
  };
}

export function buildOverhangGeometry(
  mesh: THREE.Mesh,
  thresholdDeg: number,
  upAxis: UpAxis,
  bedMinCoord: number,
): THREE.BufferGeometry | null {
  const geo = mesh.geometry;
  const pos = geo.getAttribute('position');
  if (!pos) return null;
  mesh.updateWorldMatrix(true, false);
  const upVec = upAxis === 'z' ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0);
  const minDownDot = Math.sin((thresholdDeg * Math.PI) / 180);
  const bedEps = 0.08;

  const outPositions: number[] = [];
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  const n = new THREE.Vector3();

  forEachMeshTriangle(mesh, (i0, i1, i2, va, vb, vc) => {
    const h0 = upAxis === 'z' ? va.z : va.y;
    const h1 = upAxis === 'z' ? vb.z : vb.y;
    const h2 = upAxis === 'z' ? vc.z : vc.y;
    if (h0 <= bedMinCoord + bedEps && h1 <= bedMinCoord + bedEps && h2 <= bedMinCoord + bedEps) {
      return;
    }

    ab.subVectors(vb, va);
    ac.subVectors(vc, va);
    n.crossVectors(ab, ac);
    const len = n.length();
    if (len < 1e-10) return;
    n.divideScalar(len);

    const downDot = -n.dot(upVec);
    if (downDot > minDownDot) {
      const la = new THREE.Vector3().fromBufferAttribute(pos, i0);
      const lb = new THREE.Vector3().fromBufferAttribute(pos, i1);
      const lc = new THREE.Vector3().fromBufferAttribute(pos, i2);
      outPositions.push(la.x, la.y, la.z, lb.x, lb.y, lb.z, lc.x, lc.y, lc.z);
    }
  });
  if (outPositions.length === 0) return null;
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(outPositions, 3));
  out.computeVertexNormals();
  return out;
}

export interface CircleFitResult {
  center: [number, number, number];
  normal: [number, number, number];
  radius: number;
  diameter: number;
}

export function fitCircle3Points(
  p1: [number, number, number],
  p2: [number, number, number],
  p3: [number, number, number],
): CircleFitResult | null {
  const a = new THREE.Vector3(...p1);
  const b = new THREE.Vector3(...p2);
  const c = new THREE.Vector3(...p3);
  const ab = new THREE.Vector3().subVectors(b, a);
  const ac = new THREE.Vector3().subVectors(c, a);
  const normal = new THREE.Vector3().crossVectors(ab, ac);
  const denom = 2 * normal.lengthSq();
  if (denom < 1e-10) return null;

  const abLenSq = ab.lengthSq();
  const acLenSq = ac.lengthSq();
  const term1 = new THREE.Vector3().crossVectors(normal, ab).multiplyScalar(acLenSq);
  const term2 = new THREE.Vector3().crossVectors(ac, normal).multiplyScalar(abLenSq);
  const offset = term1.add(term2).divideScalar(denom);
  const center = new THREE.Vector3().addVectors(a, offset);
  const radius = offset.length();
  normal.normalize();

  return {
    center: [center.x, center.y, center.z],
    normal: [normal.x, normal.y, normal.z],
    radius,
    diameter: radius * 2,
  };
}

export function angleBetween3Points(
  p1: [number, number, number],
  vertex: [number, number, number],
  p3: [number, number, number],
): number | null {
  const u = deltaVec(vertex, p1);
  const v = deltaVec(vertex, p3);
  const lu = u.length();
  const lv = v.length();
  if (lu < 1e-8 || lv < 1e-8) return null;
  const cos = THREE.MathUtils.clamp(u.dot(v) / (lu * lv), -1, 1);
  return (Math.acos(cos) * 180) / Math.PI;
}

export function distance3D(a: [number, number, number], b: [number, number, number]): number {
  return Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
}

export function formatDuration(seconds: number): string {
  const totalMin = Math.round(seconds / 60);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h <= 0) return `${m}m`;
  return `${h}h ${m}m`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatManifoldText(m: ManifoldReport): string {
  if (m.status === 'inapplicable') {
    return m.reason === 'point_cloud' ? 'Not applicable (point cloud)' : 'Not applicable';
  }
  if (!m.checked || m.status === 'unchecked') {
    return 'Not checked (>250k triangles)';
  }
  if (m.watertight) {
    return m.invertedWinding ? 'Watertight (inverted normals)' : 'Watertight';
  }
  const parts: string[] = [];
  if ((m.openEdges ?? 0) > 0) parts.push(`Open edges: ${m.openEdges}`);
  if ((m.nonManifoldEdges ?? 0) > 0) parts.push(`Non-manifold: ${m.nonManifoldEdges}`);
  if (m.invertedWinding) parts.push('Inverted normals');
  return parts.join(', ') || 'Open mesh';
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}
