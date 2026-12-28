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

function quantKey(x: number, y: number, z: number): string {
  return `${Math.round(x * 1e4)},${Math.round(y * 1e4)},${Math.round(z * 1e4)}`;
}

function orderedDirectedEdge(a: string, b: string): { key: string; isFwd: boolean } {
  return a <= b ? { key: `${a}|${b}`, isFwd: true } : { key: `${b}|${a}`, isFwd: false };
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
  const edgeDirs = new Map<string, { fwd: number; rev: number }>();
  const edgeCoords = new Map<string, [number, number, number, number, number, number]>();
  const vertIds = new Map<string, number>();
  const ufParent: number[] = [];
  const triShells: TriShellRecord[] = [];
  const internVert = (k: string): number => {
    const existing = vertIds.get(k);
    if (existing !== undefined) return existing;
    const id = ufParent.length;
    vertIds.set(k, id);
    ufParent.push(id);
    return id;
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

      if (trackEdges) {
        const ka = quantKey(a.x, a.y, a.z);
        const kb = quantKey(b.x, b.y, b.z);
        const kc = quantKey(c.x, c.y, c.z);
        const pairs: [string, string, THREE.Vector3, THREE.Vector3][] = [
          [ka, kb, a, b],
          [kb, kc, b, c],
          [kc, ka, c, a],
        ];
        for (const [k1, k2, p1, p2] of pairs) {
          if (k1 === k2) continue;
          const { key: ek, isFwd } = orderedDirectedEdge(k1, k2);
          let ed = edgeDirs.get(ek);
          if (!ed) {
            ed = { fwd: 0, rev: 0 };
            edgeDirs.set(ek, ed);
            edgeCoords.set(ek, [p1.x, p1.y, p1.z, p2.x, p2.y, p2.z]);
          }
          if (isFwd) ed.fwd++;
          else ed.rev++;
        }
        const ia = internVert(ka);
        const ib = internVert(kb);
        const ic = internVert(kc);
        ufUnion(ia, ib);
        ufUnion(ib, ic);
        triShells.push({
          vIdx: ia,
          vol: triVol,
          minX: Math.min(a.x, b.x, c.x),
          minY: Math.min(a.y, b.y, c.y),
          minZ: Math.min(a.z, b.z, c.z),
          maxX: Math.max(a.x, b.x, c.x),
          maxY: Math.max(a.y, b.y, c.y),
          maxZ: Math.max(a.z, b.z, c.z),
          ax: a.x, ay: a.y, az: a.z,
          bx: b.x, by: b.y, bz: b.z,
          cx: c.x, cy: c.y, cz: c.z,
        });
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
    for (const [ek, ed] of edgeDirs.entries()) {
      const count = ed.fwd + ed.rev;
      if (count === 1) {
        openEdges++;
        const seg = edgeCoords.get(ek);
        if (seg) openVerts.push(...seg);
      } else if (count > 2) {
        nonManifoldEdges++;
      } else if (count === 2 && (ed.fwd !== 1 || ed.rev !== 1)) {
        inconsistentWindingEdges++;
      }
    }
    let standaloneInvertedShell = false;
    let orientationAmbiguous = false;
    if (openEdges === 0 && nonManifoldEdges === 0 && inconsistentWindingEdges === 0 && triShells.length > 0) {
      const shells = new Map<number, { vol: number; minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number; tris: TriShellRecord[] }>();
      for (const t of triShells) {
        const rootId = ufFind(t.vIdx);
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
