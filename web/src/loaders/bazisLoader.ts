import * as THREE from 'three';
import type {
  FurnitureMetadata,
  FurniturePanelSummary,
  HardwareSummary,
  MaterialSummary,
} from '../types';
import {
  MAX_BAZIS_DEPTH,
  MAX_BAZIS_EXPANDED_BYTES,
  MAX_BAZIS_PANEL_QTY,
  MAX_BAZIS_PANELS,
  MAX_BAZIS_SOURCE_BYTES,
  MAX_BAZIS_XML_NODES,
  aggregateFurniture,
  buildFurnitureFromCSV,
  computeEdgeLengthM,
  evaluateBazisScript,
  exportFurnitureCutlistCSV,
  guessDecorStyle,
  inferEdgeSides,
  inferGrain,
  layoutFlatPanels,
  parseFurnitureCSVText,
  round2,
  round3,
  utf8ByteLength,
  validateBazisPanelStrings,
  type CutlistRow,
} from './bazisCore';

export {
  buildFurnitureFromCSV,
  evaluateBazisScript,
  exportFurnitureCutlistCSV,
  parseFurnitureCSVText,
  type CutlistRow,
};

function createWoodTexture(baseHex: string, vertical: boolean): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = 256; canvas.height = 256;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const base = new THREE.Color(baseHex);
  const dark = base.clone().multiplyScalar(0.80);
  const light = base.clone().lerp(new THREE.Color('#FFFFFF'), 0.14);
  ctx.fillStyle = '#' + base.getHexString();
  ctx.fillRect(0, 0, 256, 256);
  let seed = 1337;
  const rand = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
  for (let i = 0; i < 95; i++) {
    const pos = rand() * 256;
    const width = 0.7 + rand() * 2.8;
    const alpha = 0.06 + rand() * 0.14;
    const c = rand() > 0.35 ? dark : light;
    ctx.strokeStyle = 'rgba(' + Math.round(c.r * 255) + ',' + Math.round(c.g * 255) + ',' + Math.round(c.b * 255) + ',' + alpha.toFixed(3) + ')';
    ctx.lineWidth = width;
    ctx.beginPath();
    const waveAmp = 1.5 + rand() * 4.5, waveFreq = 0.02 + rand() * 0.03, phase = rand() * Math.PI * 2;
    for (let t = 0; t <= 256; t += 16) {
      const off = Math.sin(t * waveFreq + phase) * waveAmp;
      const x = vertical ? pos + off : t;
      const y = vertical ? t : pos + off;
      if (t === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping; tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace; tex.needsUpdate = true;
  return tex;
}

export function parseBazisXML(raw: string): { furniture: FurnitureMetadata; materials: MaterialSummary[] } {
  if (raw.length > MAX_BAZIS_SOURCE_BYTES) {
    throw new Error('Bazis XML exceeds 2 MiB size limit.');
  }
  const doc = new DOMParser().parseFromString(raw, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('Invalid XML document.');
  const panels: FurniturePanelSummary[] = []; const blocks: string[] = []; const seenBlocks = new Set<string>();
  const hardware = new Map<string, number>(); let projectName = '';
  let nodeCount = 0;
  let expandedBytes = 0;
  const num = (s: string) => { const v = Number(s.replace(',', '.').trim()); return Number.isFinite(v) ? v : 0; };
  const getAttr = (el: Element, keys: string[]): string => {
    for (const a of Array.from(el.attributes)) if (keys.includes(a.name.toLowerCase())) return a.value.trim();
    return '';
  };
  const getChildText = (el: Element, keys: string[]): string => {
    for (const ch of Array.from(el.children)) if (keys.includes(ch.localName.toLowerCase())) return (ch.textContent || '').trim();
    return '';
  };
  const walk = (el: Element, curBlock: string, depth: number) => {
    if (++nodeCount > MAX_BAZIS_XML_NODES) {
      throw new Error(`Bazis XML exceeds node budget (${MAX_BAZIS_XML_NODES}).`);
    }
    if (depth > MAX_BAZIS_DEPTH) {
      throw new Error(`Bazis XML exceeds nesting depth budget (${MAX_BAZIS_DEPTH}).`);
    }
    const low = el.localName.toLowerCase();
    if (!projectName && ['проект','изделие','project','model'].includes(low)) projectName = getAttr(el, ['наименование','имя','name','title']);
    let nextBlock = curBlock;
    if (['блок','сборка','block','group'].includes(low)) { const bn = getAttr(el, ['наименование','имя','name']); if (bn) { nextBlock = bn; if (!seenBlocks.has(bn)) { seenBlocks.add(bn); blocks.push(bn); } } }
    if (['фурнитура','крепеж','крепёж','hardware','fastener'].includes(low)) {
      const hn = getAttr(el, ['наименование','name']) || getChildText(el, ['наименование','name']);
      const qty = Math.max(1, Math.round(num(getAttr(el, ['количество','qty','count'])) || 1));
      if (hn) hardware.set(hn, (hardware.get(hn) || 0) + qty); return;
    }
    if (['панель','деталь','panel','part','board'].includes(low)) {
      const name = getAttr(el, ['наименование','имя','name','позиция']) || getChildText(el, ['наименование','имя','name']) || ('Panel ' + (panels.length + 1));
      const l = num(getAttr(el, ['длина','length','l','a','а']) || getChildText(el, ['длина','length','a','а']));
      const w = num(getAttr(el, ['ширина','width','w','b','б']) || getChildText(el, ['ширина','width','b','б']));
      const t = num(getAttr(el, ['толщина','thickness','t']) || getChildText(el, ['толщина','thickness'])) || 16;
      const rawQty = (getAttr(el, ['количество','qty','count']) || getChildText(el, ['количество','qty','count'])).trim();
      let qty = 1;
      if (rawQty !== '') {
        const parsedQty = Math.round(num(rawQty));
        if (parsedQty <= 0 || parsedQty > MAX_BAZIS_PANEL_QTY) {
          throw new Error(`Bazis XML panel quantity ${parsedQty} exceeds allowed range 1..${MAX_BAZIS_PANEL_QTY}.`);
        }
        qty = parsedQty;
      }
      const mat = getAttr(el, ['материал','декор','material','decor']) || getChildText(el, ['материал','декор','material','decor']) || ('ЛДСП ' + t + ' мм');
      const edge = getAttr(el, ['кромка','кромление','облицовка','edge','edgebanding']) || getChildText(el, ['кромка','кромление','облицовка','edge','edgebanding']);
      const note = getAttr(el, ['примечание','note']) || getChildText(el, ['примечание','note']);
      if (l > 0 && w > 0) {
        if (panels.length + qty > MAX_BAZIS_PANELS) {
          throw new Error(`Bazis XML exceeds maximum expanded panel limit (${MAX_BAZIS_PANELS}).`);
        }
        validateBazisPanelStrings(name, nextBlock, mat, edge, note);
        expandedBytes += qty * (utf8ByteLength(name) + utf8ByteLength(nextBlock) + utf8ByteLength(mat) + utf8ByteLength(edge) + utf8ByteLength(note));
        if (expandedBytes > MAX_BAZIS_EXPANDED_BYTES) {
          throw new Error(`Bazis XML exceeds expanded metadata budget (${MAX_BAZIS_EXPANDED_BYTES >> 10} KiB).`);
        }
        const lenMm = Math.max(l, w), widMm = Math.min(l, w), style = guessDecorStyle(mat), sides = inferEdgeSides(edge);
        for (let q = 0; q < qty; q++) panels.push({
          id: 'panel-' + (panels.length + 1), name, block: nextBlock || undefined, orientation: 'horizontal',
          minMm: [0,0,0], maxMm: [lenMm, widMm, t], lengthMm: round2(lenMm), widthMm: round2(widMm), thicknessMm: round2(t),
          material: mat, color: style.color, grain: inferGrain(mat) || undefined, edgeBanding: edge || undefined,
          edgeSides: sides || undefined, edgeLengthM: computeEdgeLengthM(lenMm, widMm, sides) || undefined,
          areaM2: round3((lenMm * widMm) / 1_000_000), note: note || undefined,
        });
      }
      return;
    }
    for (const ch of Array.from(el.children)) walk(ch, nextBlock, depth + 1);
  };
  walk(doc.documentElement, '', 1);
  if (panels.length === 0) throw new Error('XML contains no Bazis / furniture panels.');
  layoutFlatPanels(panels);
  const hwList: HardwareSummary[] = Array.from(hardware.entries()).map(([name, count]) => ({ name, count }));
  return aggregateFurniture('bazis-xml', projectName, 16, undefined, blocks, hwList, panels);
}

export function assembleFurnitureScene(furniture: FurnitureMetadata): {
  root: THREE.Group; partObjects: Map<string, THREE.Object3D>; edgeBandingLines: THREE.LineSegments;
} {
  const root = new THREE.Group();
  const partObjects = new Map<string, THREE.Object3D>();
  const matCache = new Map<string, THREE.MeshStandardMaterial>();
  const woodTexPool = new Map<string, THREE.CanvasTexture | null>();
  const MAX_WOOD_TEXTURES = 32;
  const edgeVerts: number[] = [];
  const getMaterial = (panel: FurniturePanelSummary): THREE.MeshStandardMaterial => {
    const style = guessDecorStyle(panel.material || '');
    const verticalGrain = panel.grain === 'along-B';
    const key = style.color + '|' + style.tone + '|' + (style.wood ? 'w' : 's') + '|' + (verticalGrain ? 'v' : 'h');
    const existing = matCache.get(key); if (existing) return existing;
    let map: THREE.CanvasTexture | null = null;
    if (style.wood) {
      const texKey = style.color + '|' + (verticalGrain ? 'v' : 'h');
      if (woodTexPool.has(texKey)) {
        map = woodTexPool.get(texKey) ?? null;
      } else if (woodTexPool.size < MAX_WOOD_TEXTURES) {
        map = createWoodTexture(style.color, verticalGrain);
        woodTexPool.set(texKey, map);
      }
    }
    const mat = new THREE.MeshStandardMaterial({
      color: map ? 0xffffff : new THREE.Color(style.color), map,
      roughness: style.tone === 'glass' ? 0.15 : (style.wood ? 0.68 : 0.52),
      metalness: style.tone === 'glass' ? 0.1 : 0.04,
      transparent: style.tone === 'glass', opacity: style.tone === 'glass' ? 0.45 : 1,
    });
    matCache.set(key, mat); return mat;
  };
  const pushEdge = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number) => { edgeVerts.push(x0, y0, z0, x1, y1, z1); };
  for (const p of furniture.panels) {
    const sx = Math.max(Math.abs(p.maxMm[0] - p.minMm[0]), 0.5);
    const sy = Math.max(Math.abs(p.maxMm[1] - p.minMm[1]), 0.5);
    const sz = Math.max(Math.abs(p.maxMm[2] - p.minMm[2]), 0.5);
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(sx, sy, sz), getMaterial(p));
    mesh.position.set((p.minMm[0]+p.maxMm[0])*0.5, (p.minMm[1]+p.maxMm[1])*0.5, (p.minMm[2]+p.maxMm[2])*0.5);
    mesh.name = p.name;
    mesh.userData.partId = p.id; mesh.userData.partName = p.name; mesh.userData.block = p.block;
    mesh.userData.material = p.material; mesh.userData.thicknessMm = p.thicknessMm;
    mesh.userData.edgeBanding = p.edgeBanding; mesh.userData.grain = p.grain;
    mesh.userData.areaM2 = p.areaM2; mesh.userData.color = p.color;
    root.add(mesh); partObjects.set(p.id, mesh);
    if ((p.edgeSides ?? 0) > 0) {
      const [x0, y0, z0] = p.minMm; const [x1, y1, z1] = p.maxMm; const eps = 0.25;
      if (p.orientation === 'horizontal') {
        const zm = (z0 + z1) * 0.5;
        pushEdge(x0, y0 - eps, zm, x1, y0 - eps, zm); pushEdge(x0, y1 + eps, zm, x1, y1 + eps, zm);
        if ((p.edgeSides ?? 0) >= 3) pushEdge(x0 - eps, y0, zm, x0 - eps, y1, zm);
        if ((p.edgeSides ?? 0) >= 4) pushEdge(x1 + eps, y0, zm, x1 + eps, y1, zm);
      } else if (p.orientation === 'vertical') {
        const xm = (x0 + x1) * 0.5;
        pushEdge(xm, y0 - eps, z0, xm, y0 - eps, z1); pushEdge(xm, y1 + eps, z0, xm, y1 + eps, z1);
        if ((p.edgeSides ?? 0) >= 3) pushEdge(xm, y0, z0 - eps, xm, y1, z0 - eps);
        if ((p.edgeSides ?? 0) >= 4) pushEdge(xm, y0, z1 + eps, xm, y1, z1 + eps);
      } else {
        const ym = (y0 + y1) * 0.5;
        pushEdge(x0, ym, z0 - eps, x1, ym, z0 - eps); pushEdge(x0, ym, z1 + eps, x1, ym, z1 + eps);
        if ((p.edgeSides ?? 0) >= 3) pushEdge(x0 - eps, ym, z0, x0 - eps, ym, z1);
        if ((p.edgeSides ?? 0) >= 4) pushEdge(x1 + eps, ym, z0, x1 + eps, ym, z1);
      }
    }
  }
  const edgeGeo = new THREE.BufferGeometry();
  edgeGeo.setAttribute('position', new THREE.Float32BufferAttribute(edgeVerts, 3));
  const edgeBandingLines = new THREE.LineSegments(edgeGeo, new THREE.LineBasicMaterial({ color: 0x0169cc, transparent: true, opacity: 0.92 }));
  edgeBandingLines.visible = false; edgeBandingLines.name = 'EdgeBandingOverlay';
  return { root, partObjects, edgeBandingLines };
}

