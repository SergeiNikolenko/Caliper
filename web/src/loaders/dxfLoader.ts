import * as THREE from 'three';
const ACI_COLORS: Record<number, string> = { 1: '#E53935', 2: '#D9A400', 3: '#2E7D32', 4: '#00897B', 5: '#1E88E5', 6: '#8E24AA', 7: '#4B5563', 8: '#6B7280', 9: '#9CA3AF' };
function dxfUnitScale(code: number): number { return code === 1 ? 25.4 : code === 2 ? 304.8 : code === 5 ? 10 : code === 6 ? 1000 : 1; }
interface LayerBuckets { linePositions: number[]; facePositions: number[]; colorHex: string; }
export function parseDXFToGroup(bytes: Uint8Array): { root: THREE.Group; partObjects: Map<string, THREE.Object3D> } {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  const lines = text.split(/\r?\n/);
  let section = '', lastVar = '', insUnits = 4, inEntities = false;
  const layers = new Map<string, LayerBuckets>();
  const getLayer = (name: string, aci: number): LayerBuckets => {
    const key = name || '0'; let b = layers.get(key);
    if (!b) { b = { linePositions: [], facePositions: [], colorHex: ACI_COLORS[aci] || '#4B5563' }; layers.set(key, b); }
    return b;
  };
  interface Draft { type: string; layer: string; aci: number; closed: boolean; x0: number; y0: number; z0: number; x1: number; y1: number; z1: number; x2: number; y2: number; z2: number; x3: number; y3: number; z3: number; hasP3: boolean; radius: number; startDeg: number; endDeg: number; pts: Array<[number,number,number]>; px: number | null; py: number | null; pz: number; }
  const mk = (type: string): Draft => ({ type, layer: '0', aci: 7, closed: false, x0:0,y0:0,z0:0, x1:0,y1:0,z1:0, x2:0,y2:0,z2:0, x3:0,y3:0,z3:0, hasP3:false, radius:0, startDeg:0, endDeg:360, pts:[], px:null, py:null, pz:0 });
  let cur: Draft | null = null, polyParent: Draft | null = null;
  const flush = (e: Draft) => { if (e.px !== null && e.py !== null) { e.pts.push([e.px, e.py, e.pz]); e.px = null; e.py = null; } };
  const emit = (e: Draft) => {
    flush(e); const b = getLayer(e.layer, e.aci);
    const seg = (ax:number,ay:number,az:number,bx:number,by:number,bz:number) => b.linePositions.push(ax,ay,az,bx,by,bz);
    if (e.type === 'LINE') seg(e.x0,e.y0,e.z0,e.x1,e.y1,e.z1);
    else if (e.type === 'LWPOLYLINE' || e.type === 'POLYLINE' || e.type === 'SPLINE') {
      for (let i=0; i+1<e.pts.length; i++) { const a=e.pts[i], p=e.pts[i+1]; seg(a[0],a[1],a[2],p[0],p[1],p[2]); }
      if (e.closed && e.pts.length >= 3) { const a=e.pts[e.pts.length-1], p=e.pts[0]; seg(a[0],a[1],a[2],p[0],p[1],p[2]); }
    } else if (e.type === 'CIRCLE' || e.type === 'ARC') {
      if (e.radius <= 0) return;
      const a0 = (e.type==='CIRCLE' ? 0 : e.startDeg) * Math.PI / 180;
      let a1 = (e.type==='CIRCLE' ? 360 : e.endDeg) * Math.PI / 180;
      if (e.type==='ARC' && a1 <= a0) a1 += Math.PI * 2;
      const steps = Math.max(12, Math.min(64, Math.ceil(((a1 - a0) / (Math.PI * 2)) * 48)));
      for (let i=0; i<steps; i++) {
        const t0 = a0 + (a1 - a0)*(i/steps), t1 = a0 + (a1 - a0)*((i+1)/steps);
        seg(e.x0+Math.cos(t0)*e.radius, e.y0+Math.sin(t0)*e.radius, e.z0, e.x0+Math.cos(t1)*e.radius, e.y0+Math.sin(t1)*e.radius, e.z0);
      }
    } else if (e.type === '3DFACE' || e.type === 'SOLID') {
      b.facePositions.push(e.x0,e.y0,e.z0,e.x1,e.y1,e.z1,e.x2,e.y2,e.z2);
      if (e.hasP3 && (e.x3!==e.x2||e.y3!==e.y2||e.z3!==e.z2)) b.facePositions.push(e.x0,e.y0,e.z0,e.x2,e.y2,e.z2,e.x3,e.y3,e.z3);
    }
  };
  for (let i=0; i+1<lines.length; i+=2) {
    const code = parseInt(lines[i].trim(), 10); const val = lines[i+1].trim(); if (!Number.isFinite(code)) continue;
    if (code === 0) {
      if (cur && cur.type !== 'POLYLINE' && cur.type !== 'VERTEX') { emit(cur); cur = null; }
      else if (cur && cur.type === 'VERTEX' && polyParent) { polyParent.pts.push([cur.x0,cur.y0,cur.z0]); cur = null; }
      if (val === 'SECTION') { if (i+3<lines.length && parseInt(lines[i+2].trim(),10)===2) { section = lines[i+3].trim().toUpperCase(); inEntities = section==='ENTITIES'; i+=2; } continue; }
      if (val === 'ENDSEC') { if (polyParent) { emit(polyParent); polyParent = null; } inEntities = false; section = ''; continue; }
      if (inEntities) {
        const up = val.toUpperCase();
        if (up === 'SEQEND') { if (polyParent) { emit(polyParent); polyParent = null; } cur = null; }
        else if (up === 'POLYLINE') { if (polyParent) emit(polyParent); polyParent = mk('POLYLINE'); cur = polyParent; }
        else if (up === 'VERTEX') cur = mk('VERTEX');
        else { if (polyParent) { emit(polyParent); polyParent = null; } cur = mk(up); }
      }
      continue;
    }
    if (section === 'HEADER') { if (code===9) lastVar = val.toUpperCase(); else if (lastVar==='$INSUNITS' && code===70) { const u=parseInt(val,10); if (Number.isFinite(u)) insUnits=u; } continue; }
    if (!inEntities || !cur) continue;
    const f = Number(val);
    if (code===8) cur.layer = val || '0';
    else if (code===62 && Number.isFinite(f)) cur.aci = Math.abs(Math.round(f));
    else if (code===70 && Number.isFinite(f) && (Math.round(f)&1)===1) cur.closed = true;
    else if (code===10) { if (cur.type==='LWPOLYLINE'||cur.type==='SPLINE') { flush(cur); cur.px = Number.isFinite(f)?f:0; } else if (Number.isFinite(f)) cur.x0=f; }
    else if (code===20) { if (cur.type==='LWPOLYLINE'||cur.type==='SPLINE') cur.py = Number.isFinite(f)?f:0; else if (Number.isFinite(f)) cur.y0=f; }
    else if (code===30) { if (cur.type==='LWPOLYLINE'||cur.type==='SPLINE') cur.pz = Number.isFinite(f)?f:0; else if (Number.isFinite(f)) cur.z0=f; }
    else if (code===11 && Number.isFinite(f)) cur.x1=f; else if (code===21 && Number.isFinite(f)) cur.y1=f; else if (code===31 && Number.isFinite(f)) cur.z1=f;
    else if (code===12 && Number.isFinite(f)) cur.x2=f; else if (code===22 && Number.isFinite(f)) cur.y2=f; else if (code===32 && Number.isFinite(f)) cur.z2=f;
    else if (code===13 && Number.isFinite(f)) { cur.x3=f; cur.hasP3=true; } else if (code===23 && Number.isFinite(f)) cur.y3=f; else if (code===33 && Number.isFinite(f)) cur.z3=f;
    else if (code===40 && Number.isFinite(f)) cur.radius=f; else if (code===50 && Number.isFinite(f)) cur.startDeg=f; else if (code===51 && Number.isFinite(f)) cur.endDeg=f;
  }
  if (cur && cur !== polyParent) emit(cur);
  if (polyParent) emit(polyParent);
  const scale = dxfUnitScale(insUnits);
  const buildScaledGeometry = (positions: number[]): THREE.BufferGeometry => {
    const sc = new Float32Array(positions.length);
    for (let i = 0; i < positions.length; i++) sc[i] = positions[i] * scale;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(sc, 3));
    return geo;
  };
  const root = new THREE.Group(); const partObjects = new Map<string, THREE.Object3D>(); let totalVerts = 0;
  for (const [layerName, b] of layers.entries()) {
    if (b.linePositions.length === 0 && b.facePositions.length === 0) continue;
    const g = new THREE.Group(); g.name = layerName;
    const partId = 'layer-' + layerName; g.userData.partId = partId; g.userData.partName = layerName; g.userData.color = b.colorHex;
    if (b.linePositions.length > 0) {
      const geo = buildScaledGeometry(b.linePositions);
      g.add(new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color: new THREE.Color(b.colorHex) }))); totalVerts += b.linePositions.length / 3;
    }
    if (b.facePositions.length > 0) {
      const geo = buildScaledGeometry(b.facePositions); geo.computeVertexNormals();
      g.add(new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: new THREE.Color(b.colorHex), roughness: 0.65, metalness: 0.05, side: THREE.DoubleSide }))); totalVerts += b.facePositions.length / 3;
    }
    root.add(g); partObjects.set(partId, g);
  }
  if (totalVerts === 0) throw new Error('DXF file contains no supported geometric entities.');
  return { root, partObjects };
}
