import { Unzip, UnzipInflate, UnzipPassThrough } from 'fflate';
import { joinChunks } from './archiveUtils';
import type { FilamentInfo, PlateSummary, ThreeMFMetadata } from '../types';
import { assertFiniteXYZ } from './stlParser';
import { normalizeBedTypeName, parsePrintableAreaList } from './gcodeParser';

export const MAX_3MF_ENTRIES = 1024;
export const MAX_3MF_SINGLE_ENTRY_BYTES = 64 * 1024 * 1024;
export const MAX_3MF_DECOMPRESSED_BYTES = 128 * 1024 * 1024;
export const MAX_3MF_DEPTH = 12;
export const MAX_3MF_INSTANCES = 4096;
export const MAX_3MF_TRIANGLES = 2_000_000;

export interface Parsed3MFMeshChunk {
  positions: Float32Array;
  color?: string;
}

export interface Parsed3MFPart {
  id: string;
  name: string;
  objectId: string;
  plateId: number;
  extruder?: number;
  color?: string;
  meshes: Parsed3MFMeshChunk[];
}

export interface Parsed3MFData {
  parts: Parsed3MFPart[];
  metadata: ThreeMFMetadata;
  preserveBedCoordinates: boolean;
}

interface Raw3MFMesh {
  vertices: Float64Array;
  triangles: Int32Array;
}

interface Raw3MFComponent {
  objectId: string;
  path?: string;
  transform?: string;
}

interface Raw3MFObject {
  id: string;
  name?: string;
  pid?: string;
  pindex?: number;
  mesh?: Raw3MFMesh;
  components: Raw3MFComponent[];
}

interface Raw3MFBuildItem {
  objectId: string;
  transform?: string;
}

interface Raw3MFModel {
  unit: string | null;
  application?: string;
  baseMaterials: Map<string, string[]>;
  objects: Map<string, Raw3MFObject>;
  objectOrder: string[];
  buildItems: Raw3MFBuildItem[];
}

type Mat3x4 = [
  number, number, number,
  number, number, number,
  number, number, number,
  number, number, number,
];

function identity3x4(): Mat3x4 {
  return [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
}

function parseTransform3x4(raw: string | undefined, unitScale: number): Mat3x4 {
  if (!raw || !raw.trim()) return identity3x4();
  const parts = raw.trim().split(/\s+/).map(Number);
  if (parts.length !== 12 || parts.some((v) => !Number.isFinite(v))) {
    throw new Error('Invalid or non-finite 3MF transform matrix.');
  }
  return [
    parts[0], parts[1], parts[2],
    parts[3], parts[4], parts[5],
    parts[6], parts[7], parts[8],
    parts[9] * unitScale, parts[10] * unitScale, parts[11] * unitScale,
  ];
}

function mul3x4(parent: Mat3x4, child: Mat3x4): Mat3x4 {
  const out = identity3x4();
  for (let row = 0; row < 3; row++) {
    const c0 = child[row * 3 + 0];
    const c1 = child[row * 3 + 1];
    const c2 = child[row * 3 + 2];
    out[row * 3 + 0] = c0 * parent[0] + c1 * parent[3] + c2 * parent[6];
    out[row * 3 + 1] = c0 * parent[1] + c1 * parent[4] + c2 * parent[7];
    out[row * 3 + 2] = c0 * parent[2] + c1 * parent[5] + c2 * parent[8];
  }
  const tx = child[9];
  const ty = child[10];
  const tz = child[11];
  out[9] = tx * parent[0] + ty * parent[3] + tz * parent[6] + parent[9];
  out[10] = tx * parent[1] + ty * parent[4] + tz * parent[7] + parent[10];
  out[11] = tx * parent[2] + ty * parent[5] + tz * parent[8] + parent[11];
  return out;
}

function normZipPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+/, '');
}

function isNeeded3MFEntry(normPath: string): boolean {
  const lower = normPath.toLowerCase();
  if (lower.endsWith('.model')) return true;
  if (
    normPath === 'Metadata/model_settings.config' ||
    normPath === 'Metadata/slice_info.config' ||
    normPath === 'Metadata/project_settings.config'
  ) {
    return true;
  }
  return /^metadata\/plate_\d+\.json$/i.test(lower);
}

function unitScaleToMm(unit: string | null): number {
  switch ((unit || 'millimeter').trim().toLowerCase()) {
    case 'micron': return 0.001;
    case 'centimeter': return 10;
    case 'meter': return 1000;
    case 'inch': return 25.4;
    case 'foot': return 304.8;
    default: return 1;
  }
}

function printerModelName(id: string): string {
  const map: Record<string, string> = {
    N1: 'Bambu Lab A1 mini',
    N2S: 'Bambu Lab A1',
    C11: 'Bambu Lab P1P',
    C12: 'Bambu Lab P1S',
    'BL-P001': 'Bambu Lab X1 Carbon',
    'BL-P002': 'Bambu Lab X1',
    C13: 'Bambu Lab X1E',
    O1D: 'Bambu Lab H2D',
  };
  return map[id] || id;
}

function localName(name: string): string {
  const idx = name.indexOf(':');
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : name.toLowerCase();
}

function decodeXmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_m, ent: string) => {
    if (ent === 'amp') return '&';
    if (ent === 'lt') return '<';
    if (ent === 'gt') return '>';
    if (ent === 'quot') return '"';
    if (ent === 'apos') return "'";
    if (ent.startsWith('#x') || ent.startsWith('#X')) {
      const cp = parseInt(ent.slice(2), 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    }
    if (ent.startsWith('#')) {
      const cp = parseInt(ent.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    }
    return '';
  });
}

function parseAttrs(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const key = localName(m[1]);
    const val = decodeXmlEntities(m[2] !== undefined ? m[2] : (m[3] || ''));
    if (!(key in out)) {
      out[key] = val;
    }
  }
  return out;
}

interface XmlTagEvent {
  type: 'open' | 'close';
  name: string;
  attrs: Record<string, string>;
  selfClosing: boolean;
  text: string;
}

function skipXmlSpecial(xml: string, lt: number, len: number): number {
  if (xml.startsWith('<!--', lt)) {
    const end = xml.indexOf('-->', lt + 4);
    return end < 0 ? len : end + 3;
  }
  if (xml.startsWith('<?', lt)) {
    const end = xml.indexOf('?>', lt + 2);
    return end < 0 ? len : end + 2;
  }
  const gt = xml.indexOf('>', lt + 2);
  return gt < 0 ? len : gt + 1;
}

function localNameOffset(text: string, start: number, end: number): number {
  for (let k = end - 1; k >= start; k--) {
    if (text.charCodeAt(k) === 58) return k + 1;
  }
  return start;
}

function walkXml(
  xml: string,
  onEvent: (ev: XmlTagEvent) => void,
  fastBlocks?: Record<string, (inner: string) => void>,
): void {
  const len = xml.length;
  let i = 0;
  let pendingText = '';

  while (i < len) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) {
      pendingText += xml.slice(i);
      break;
    }
    if (lt > i) {
      pendingText += xml.slice(i, lt);
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      if (end < 0) break;
      pendingText += xml.slice(lt + 9, end);
      i = end + 3;
      continue;
    }
    const nextCh = xml.charCodeAt(lt + 1);
    if (nextCh === 33 || nextCh === 63) {
      i = skipXmlSpecial(xml, lt, len);
      continue;
    }

    let gt = lt + 1;
    let quote = 0;
    while (gt < len) {
      const ch = xml.charCodeAt(gt);
      if (quote) {
        if (ch === quote) quote = 0;
      } else if (ch === 34 || ch === 39) {
        quote = ch;
      } else if (ch === 62) {
        break;
      }
      gt++;
    }
    if (gt >= len) break;

    const inside = xml.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!inside) continue;

    if (inside.startsWith('/')) {
      const tagName = localName(inside.slice(1).trim());
      onEvent({
        type: 'close',
        name: tagName,
        attrs: {},
        selfClosing: false,
        text: decodeXmlEntities(pendingText),
      });
      pendingText = '';
      continue;
    }

    const selfClosing = inside.endsWith('/');
    const body = selfClosing ? inside.slice(0, -1).trim() : inside;
    const sp = body.search(/\s/);
    const rawName = sp < 0 ? body : body.slice(0, sp);
    const attrStr = sp < 0 ? '' : body.slice(sp + 1);
    const tagName = localName(rawName);
    if (!selfClosing && fastBlocks && Object.prototype.hasOwnProperty.call(fastBlocks, tagName)) {
      const closeNeedle = `</${rawName}`;
      let closeStart = xml.indexOf(closeNeedle, i);
      if (closeStart < 0) {
        const lowerXml = xml.toLowerCase();
        closeStart = lowerXml.indexOf(`</${rawName.toLowerCase()}`, i);
      }
      if (closeStart >= 0) {
        const closeGt = xml.indexOf('>', closeStart + closeNeedle.length);
        if (closeGt >= 0) {
          pendingText = '';
          fastBlocks[tagName](xml.slice(i, closeStart));
          i = closeGt + 1;
          continue;
        }
      }
    }
    const attrs = attrStr ? parseAttrs(attrStr) : {};
    pendingText = '';
    onEvent({ type: 'open', name: tagName, attrs, selfClosing, text: '' });
    if (selfClosing) {
      onEvent({ type: 'close', name: tagName, attrs, selfClosing: true, text: '' });
    }
  }
}

function scanFastTags(
  block: string,
  targetTag: string,
  onStart: () => void,
  onAttr: (kStart: number, kEnd: number, vStart: number, vEnd: number) => void,
  onEnd: () => void,
): void {
  const len = block.length;
  const tagLen = targetTag.length;
  let i = 0;
  while (i < len) {
    const lt = block.indexOf('<', i);
    if (lt < 0) break;
    const c1 = block.charCodeAt(lt + 1);
    if (c1 === 33 || c1 === 63 || c1 === 47) {
      i = skipXmlSpecial(block, lt, len);
      continue;
    }
    const gt = block.indexOf('>', lt + 1);
    if (gt < 0) break;
    let p = lt + 1;
    while (p < gt && block.charCodeAt(p) <= 32) p++;
    const nameStart = p;
    while (p < gt && block.charCodeAt(p) > 32 && block.charCodeAt(p) !== 47) p++;
    const localStart = localNameOffset(block, nameStart, p);
    if (p - localStart === tagLen && block.slice(localStart, p).toLowerCase() === targetTag) {
      onStart();
      while (p < gt) {
        while (p < gt && (block.charCodeAt(p) <= 32 || block.charCodeAt(p) === 47)) p++;
        if (p >= gt) break;
        const aStart = p;
        while (p < gt && block.charCodeAt(p) !== 61 && block.charCodeAt(p) > 32) p++;
        const aEnd = p;
        while (p < gt && block.charCodeAt(p) <= 32) p++;
        if (p >= gt || block.charCodeAt(p) !== 61) continue;
        p++;
        while (p < gt && block.charCodeAt(p) <= 32) p++;
        const q = block.charCodeAt(p);
        if (q !== 34 && q !== 39) continue;
        const vStart = ++p;
        while (p < gt && block.charCodeAt(p) !== q) p++;
        const vEnd = p;
        if (p < gt) p++;
        onAttr(localNameOffset(block, aStart, aEnd), aEnd, vStart, vEnd);
      }
      onEnd();
    }
    i = gt + 1;
  }
}

function pushTriple<T extends Float64Array | Int32Array>(
  buf: T,
  count: number,
  a: number,
  b: number,
  c: number,
  Ctor: new (length: number) => T,
): T {
  let out = buf;
  if (count + 3 > out.length) {
    const next = new Ctor(Math.max(out.length * 2, count + 3));
    next.set(out.subarray(0, count));
    out = next;
  }
  out[count] = a;
  out[count + 1] = b;
  out[count + 2] = c;
  return out;
}

function parseFastVerticesBlock(block: string): Float64Array {
  let out = new Float64Array(Math.max(192, Math.floor(block.length / 10)));
  let count = 0;
  let x = 0, y = 0, z = 0;
  scanFastTags(
    block,
    'vertex',
    () => { x = 0; y = 0; z = 0; },
    (kStart, kEnd, vStart, vEnd) => {
      if (kEnd - kStart !== 1) return;
      const kc = block.charCodeAt(kStart) | 32;
      if (kc === 120) x = parseFloat(block.slice(vStart, vEnd));
      else if (kc === 121) y = parseFloat(block.slice(vStart, vEnd));
      else if (kc === 122) z = parseFloat(block.slice(vStart, vEnd));
    },
    () => {
      assertFiniteXYZ(x, y, z, '3MF mesh');
      out = pushTriple(out, count, x, y, z, Float64Array);
      count += 3;
    },
  );
  return out.subarray(0, count);
}

function parseFastTrianglesBlock(block: string): Int32Array {
  let out = new Int32Array(Math.max(192, Math.floor(block.length / 8)));
  let count = 0;
  let v1 = -1, v2 = -1, v3 = -1;
  scanFastTags(
    block,
    'triangle',
    () => { v1 = -1; v2 = -1; v3 = -1; },
    (kStart, kEnd, vStart, vEnd) => {
      if (kEnd - kStart !== 2 || (block.charCodeAt(kStart) | 32) !== 118) return;
      const d = block.charCodeAt(kStart + 1);
      if (d === 49) v1 = parseInt(block.slice(vStart, vEnd), 10);
      else if (d === 50) v2 = parseInt(block.slice(vStart, vEnd), 10);
      else if (d === 51) v3 = parseInt(block.slice(vStart, vEnd), 10);
    },
    () => {
      out = pushTriple(out, count, v1, v2, v3, Int32Array);
      count += 3;
    },
  );
  return out.subarray(0, count);
}

export function extractNeeded3MFEntries(bytes: Uint8Array, gcodeEntriesOut: string[]): Map<string, Uint8Array> {
  const extracted = new Map<string, Uint8Array>();
  let entryCount = 0;
  let totalDecompressed = 0;
  let abortError: Error | null = null;

  const uz = new Unzip();
  uz.register(UnzipInflate);
  uz.register(UnzipPassThrough);

  uz.onfile = (file) => {
    if (abortError) return;
    entryCount++;
    if (entryCount > MAX_3MF_ENTRIES) {
      abortError = new Error(`3MF archive exceeds maximum entry count (${MAX_3MF_ENTRIES}).`);
      return;
    }
    const norm = normZipPath(file.name);
    if (/^metadata\/plate_\d+\.gcode$/i.test(norm)) {
      gcodeEntriesOut.push(norm);
    }
    if (!isNeeded3MFEntry(norm)) {
      return;
    }
    const chunks: Uint8Array[] = [];
    let entryBytes = 0;
    file.ondata = (err, data, final) => {
      if (abortError) return;
      if (err) {
        abortError = err instanceof Error ? err : new Error(String(err));
        return;
      }
      if (data && data.byteLength > 0) {
        entryBytes += data.byteLength;
        totalDecompressed += data.byteLength;
        if (entryBytes > MAX_3MF_SINGLE_ENTRY_BYTES || totalDecompressed > MAX_3MF_DECOMPRESSED_BYTES) {
          abortError = new Error('3MF archive exceeds decompressed size budget.');
          return;
        }
        chunks.push(data);
      }
      if (final) {
        extracted.set(norm, joinChunks(chunks, entryBytes));
      }
    };
    file.start();
  };

  const CHUNK = 256 * 1024;
  for (let off = 0; off < bytes.byteLength; off += CHUNK) {
    const end = Math.min(off + CHUNK, bytes.byteLength);
    const slice = bytes.subarray(off, end);
    const isLast = end >= bytes.byteLength;
    uz.push(slice, isLast);
    if (abortError) {
      throw abortError;
    }
  }
  if (bytes.byteLength === 0) {
    throw new Error('3MF archive is empty.');
  }
  if (abortError) {
    throw abortError;
  }
  return extracted;
}

function parseModelXml(xml: string): Raw3MFModel {
  const model: Raw3MFModel = {
    unit: null,
    baseMaterials: new Map(),
    objects: new Map(),
    objectOrder: [],
    buildItems: [],
  };
  let curBaseMatId: string | null = null;
  let curObj: Raw3MFObject | null = null;
  let inMetadataName: string | null = null;
  let inMesh = false;
  let verts: number[] = [];
  let tris: number[] = [];
  let fastVerts: Float64Array | null = null;
  let fastTris: Int32Array | null = null;

  walkXml(xml, (ev) => {
    if (ev.type === 'open') {
      switch (ev.name) {
        case 'model':
          if (ev.attrs.unit) model.unit = ev.attrs.unit;
          break;
        case 'metadata':
          if (!curObj && ev.attrs.name === 'Application') {
            inMetadataName = 'Application';
          }
          break;
        case 'basematerials':
          curBaseMatId = ev.attrs.id || null;
          if (curBaseMatId) model.baseMaterials.set(curBaseMatId, []);
          break;
        case 'base':
          if (curBaseMatId) {
            model.baseMaterials.get(curBaseMatId)?.push(ev.attrs.displaycolor || '');
          }
          break;
        case 'object': {
          const id = ev.attrs.id || '';
          if (id) {
            curObj = {
              id,
              name: ev.attrs.name,
              pid: ev.attrs.pid,
              pindex: ev.attrs.pindex !== undefined ? parseInt(ev.attrs.pindex, 10) : 0,
              components: [],
            };
            model.objects.set(id, curObj);
            model.objectOrder.push(id);
          }
          break;
        }
        case 'mesh':
          if (curObj) {
            inMesh = true;
            verts = [];
            tris = [];
            fastVerts = null;
            fastTris = null;
          }
          break;
        case 'vertex':
          if (inMesh) {
            const x = parseFloat(ev.attrs.x || '0');
            const y = parseFloat(ev.attrs.y || '0');
            const z = parseFloat(ev.attrs.z || '0');
            assertFiniteXYZ(x, y, z, '3MF mesh');
            verts.push(x, y, z);
          }
          break;
        case 'triangle':
          if (inMesh) {
            const v1 = parseInt(ev.attrs.v1 || '-1', 10);
            const v2 = parseInt(ev.attrs.v2 || '-1', 10);
            const v3 = parseInt(ev.attrs.v3 || '-1', 10);
            tris.push(v1, v2, v3);
          }
          break;
        case 'component':
          if (curObj && ev.attrs.objectid) {
            curObj.components.push({
              objectId: ev.attrs.objectid,
              path: ev.attrs.path,
              transform: ev.attrs.transform,
            });
          }
          break;
        case 'item':
          if (ev.attrs.objectid) {
            model.buildItems.push({
              objectId: ev.attrs.objectid,
              transform: ev.attrs.transform,
            });
          }
          break;
      }
    } else {
      switch (ev.name) {
        case 'metadata':
          if (inMetadataName === 'Application') {
            model.application = ev.text.trim();
            inMetadataName = null;
          }
          break;
        case 'basematerials':
          curBaseMatId = null;
          break;
        case 'mesh':
          if (curObj && inMesh) {
            curObj.mesh = {
              vertices: fastVerts ?? new Float64Array(verts),
              triangles: fastTris ?? new Int32Array(tris),
            };
          }
          inMesh = false;
          verts = [];
          tris = [];
          fastVerts = null;
          fastTris = null;
          break;
        case 'object':
          curObj = null;
          break;
      }
    }
  }, {
    vertices: (inner) => {
      if (inMesh) fastVerts = parseFastVerticesBlock(inner);
    },
    triangles: (inner) => {
      if (inMesh) fastTris = parseFastTrianglesBlock(inner);
    },
  });
  return model;
}

function parseModelSettingsXml(
  xml: string,
  objNames: Map<string, string>,
  objExtruders: Map<string, number>,
  plateQueues: Map<string, number[]>,
  plates: PlateSummary[],
): void {
  let curObjId: string | null = null;
  let curPlate: PlateSummary | null = null;
  let inModelInstance = false;

  walkXml(xml, (ev) => {
    if (ev.type === 'open') {
      if (ev.name === 'object') {
        curObjId = ev.attrs.id || null;
      } else if (ev.name === 'plate') {
        curPlate = {
          id: plates.length + 1,
          name: `Plate ${plates.length + 1}`,
          objectIds: [],
          partIds: [],
        };
      } else if (ev.name === 'model_instance' && curPlate) {
        inModelInstance = true;
      } else if (ev.name === 'metadata') {
        const key = ev.attrs.key || '';
        const val = (ev.attrs.value || '').trim();
        if (curObjId && !curPlate) {
          if (key === 'name' && val) objNames.set(curObjId, val);
          if (key === 'extruder') {
            const n = parseInt(val, 10);
            if (Number.isFinite(n)) objExtruders.set(curObjId, n);
          }
        } else if (curPlate && !inModelInstance) {
          if (key === 'plater_id') {
            const n = parseInt(val, 10);
            if (Number.isFinite(n) && n > 0) curPlate.id = n;
          } else if (key === 'plater_name' && val) {
            curPlate.name = val;
          }
        } else if (curPlate && inModelInstance) {
          if (key === 'object_id' && val) {
            const q = plateQueues.get(val) || [];
            q.push(curPlate.id);
            plateQueues.set(val, q);
            if (!curPlate.objectIds.includes(val)) curPlate.objectIds.push(val);
          }
        }
      }
    } else {
      if (ev.name === 'object') {
        curObjId = null;
      } else if (ev.name === 'model_instance') {
        inModelInstance = false;
      } else if (ev.name === 'plate' && curPlate) {
        plates.push(curPlate);
        curPlate = null;
      }
    }
  });
}

function applyPlateSliceMetrics(
  target: {
    printerModelId?: string;
    printerModel?: string;
    nozzleDiameterMm?: number;
    estimatedTimeSec?: number;
    estimatedWeightG?: number;
    layerCount?: number;
  },
  printerModelId: string,
  nozzle: number,
  timeSec: number,
  weightG: number,
  maxLayer: number,
  overwritePrinter: boolean,
): void {
  if (printerModelId) {
    target.printerModelId = printerModelId;
    if (overwritePrinter || !target.printerModel) target.printerModel = printerModelName(printerModelId);
  }
  if (nozzle > 0) target.nozzleDiameterMm = nozzle;
  if (timeSec > 0) target.estimatedTimeSec = timeSec;
  if (weightG > 0) target.estimatedWeightG = weightG;
  if (maxLayer > 0) target.layerCount = maxLayer;
}

function parseSliceInfoXml(xml: string, plates: PlateSummary[], metadata: ThreeMFMetadata, filaments: FilamentInfo[]): void {
  let plateIdx = 0;
  let inPlate = false;
  let curPlateId = 1;
  let curPrinterModelId = '';
  let curNozzle = 0;
  let curTime = 0;
  let curWeight = 0;
  let curMaxLayer = 0;
  let curSupportUsed = false;
  let curFilaments: FilamentInfo[] = [];

  const findOrCreatePlate = (id: number): PlateSummary => {
    const existing = plates.find((p) => p.id === id);
    if (existing) return existing;
    const created: PlateSummary = { id, name: `Plate ${id}`, objectIds: [], partIds: [] };
    plates.push(created);
    return created;
  };

  walkXml(xml, (ev) => {
    if (ev.type === 'open') {
      if (ev.name === 'plate') {
        inPlate = true;
        plateIdx++;
        curPlateId = plateIdx;
        curPrinterModelId = '';
        curNozzle = 0;
        curTime = 0;
        curWeight = 0;
        curMaxLayer = 0;
        curSupportUsed = false;
        curFilaments = [];
      } else if (inPlate && ev.name === 'metadata') {
        const k = ev.attrs.key || '';
        const v = (ev.attrs.value || '').trim();
        if (k === 'index') {
          const n = parseInt(v, 10);
          if (Number.isFinite(n) && n > 0) curPlateId = n;
        } else if (k === 'printer_model_id' && v) {
          curPrinterModelId = v;
        } else if (k === 'nozzle_diameters' && v) {
          const n = parseFloat(v.split(',')[0]);
          if (Number.isFinite(n)) curNozzle = n;
        } else if (k === 'prediction' && v) {
          const n = parseInt(v, 10);
          if (Number.isFinite(n)) curTime = n;
        } else if (k === 'weight' && v) {
          const n = parseFloat(v);
          if (Number.isFinite(n)) curWeight = Math.round(n * 100) / 100;
        } else if (k === 'support_used' && v) {
          if (v.toLowerCase() === 'true' || v === '1') curSupportUsed = true;
        }
      } else if (inPlate && ev.name === 'filament') {
        const id = parseInt(ev.attrs.id || '1', 10);
        const type = ev.attrs.type || 'PLA';
        const color = ev.attrs.color || '';
        const usedG = parseFloat(ev.attrs.used_g || '0');
        const usedM = parseFloat(ev.attrs.used_m || '0');
        const usedCm3 = Number.isFinite(usedM) && usedM > 0 ? Math.round(usedM * 100 * Math.PI * 0.0875 * 0.0875 * 100) / 100 : undefined;
        curFilaments.push({
          id: Number.isFinite(id) ? id : curFilaments.length + 1,
          type,
          color,
          usedGrams: Number.isFinite(usedG) && usedG > 0 ? Math.round(usedG * 100) / 100 : undefined,
          usedMeters: Number.isFinite(usedM) && usedM > 0 ? Math.round(usedM * 100) / 100 : undefined,
          usedCm3,
        });
      } else if (inPlate && ev.name === 'layer_filament_list') {
        const ranges = (ev.attrs.layer_ranges || '').trim().split(/\s+/);
        for (const tok of ranges) {
          const n = parseInt(tok, 10);
          if (Number.isFinite(n) && n + 1 > curMaxLayer) curMaxLayer = n + 1;
        }
      }
    } else if (ev.name === 'plate' && inPlate) {
      const target = findOrCreatePlate(curPlateId);
      applyPlateSliceMetrics(target, curPrinterModelId, curNozzle, curTime, curWeight, curMaxLayer, false);
      const totalM = Math.round(curFilaments.reduce((acc, f) => acc + (f.usedMeters || 0), 0) * 100) / 100;
      const totalCm3 = Math.round(curFilaments.reduce((acc, f) => acc + (f.usedCm3 || 0), 0) * 100) / 100;
      target.supportUsed = curSupportUsed || undefined;
      if (totalM > 0) target.totalFilamentMeters = totalM;
      if (totalCm3 > 0) target.totalFilamentCm3 = totalCm3;
      if (curFilaments.length > 0) target.filaments = curFilaments;

      if (plateIdx === 1) {
        applyPlateSliceMetrics(metadata, curPrinterModelId, curNozzle, curTime, curWeight, curMaxLayer, true);
        if (curSupportUsed) metadata.supportEnabled = true;
        if (totalM > 0) metadata.totalFilamentMeters = totalM;
        if (totalCm3 > 0) metadata.totalFilamentCm3 = totalCm3;
        for (const f of curFilaments) filaments.push(f);
      }
      inPlate = false;
    }
  });
}

export function parse3MFData(bytes: Uint8Array): Parsed3MFData {
  const gcodeEntries: string[] = [];
  const byNorm = extractNeeded3MFEntries(bytes, gcodeEntries);
  const decoder = new TextDecoder();
  const modelCache = new Map<string, Raw3MFModel>();

  const loadModel = (relPath: string): Raw3MFModel | null => {
    const norm = normZipPath(relPath);
    if (modelCache.has(norm)) return modelCache.get(norm)!;
    const raw = byNorm.get(norm);
    if (!raw) return null;
    const parsed = parseModelXml(decoder.decode(raw));
    modelCache.set(norm, parsed);
    return parsed;
  };

  let rootModelPath = '3D/3dmodel.model';
  if (!byNorm.has(rootModelPath)) {
    for (const k of byNorm.keys()) {
      if (k.toLowerCase().endsWith('.model')) {
        rootModelPath = k;
        break;
      }
    }
  }
  const rootModel = loadModel(rootModelPath);
  if (!rootModel) throw new Error('3MF archive does not contain a .model file.');

  const rootScale = unitScaleToMm(rootModel.unit);
  const metadata: ThreeMFMetadata = {};
  if (rootModel.application) metadata.application = rootModel.application;

  const objNames = new Map<string, string>();
  const objExtruders = new Map<string, number>();
  const plateQueues = new Map<string, number[]>();
  const plates: PlateSummary[] = [];

  const msRaw = byNorm.get('Metadata/model_settings.config');
  if (msRaw) {
    parseModelSettingsXml(decoder.decode(msRaw), objNames, objExtruders, plateQueues, plates);
  }

  const filaments: FilamentInfo[] = [];
  const siRaw = byNorm.get('Metadata/slice_info.config');
  if (siRaw) {
    parseSliceInfoXml(decoder.decode(siRaw), plates, metadata, filaments);
  }

  const psRaw = byNorm.get('Metadata/project_settings.config');
  if (psRaw) {
    try {
      const ps = JSON.parse(decoder.decode(psRaw)) as Record<string, unknown>;
      const str = (k: string) => (typeof ps[k] === 'string' ? (ps[k] as string).trim() : '');
      const num = (k: string) => { const v = ps[k]; const n = typeof v === 'number' ? v : (typeof v === 'string' ? parseFloat(v) : NaN); return Number.isFinite(n) ? n : 0; };
      const strArr = (k: string) => (Array.isArray(ps[k]) ? (ps[k] as unknown[]).map((x) => (typeof x === 'string' ? x.trim() : '')) : []);
      const numAt = (arr: string[], idx: number) => { const n = parseFloat(arr[idx] || ''); return Number.isFinite(n) ? n : 0; };
      if (str('printer_settings_id')) metadata.printerModel = str('printer_settings_id');
      else if (str('printer_model') && !metadata.printerModel) metadata.printerModel = str('printer_model');
      if (str('print_settings_id')) metadata.printProfile = str('print_settings_id');
      if (str('curr_bed_type')) metadata.bedType = normalizeBedTypeName(str('curr_bed_type'));
      const bedXY = parsePrintableAreaList(strArr('printable_area'));
      if (bedXY) {
        const rawH = num('printable_height');
        const safeH = rawH > 0 && rawH <= 2000 ? rawH : 250;
        metadata.bedSizeMm = [bedXY[0], bedXY[1], Math.round(safeH * 100) / 100];
      }
      if (num('layer_height') > 0) metadata.layerHeightMm = num('layer_height');
      if (num('initial_layer_print_height') > 0) metadata.firstLayerHeightMm = num('initial_layer_print_height');
      if (str('sparse_infill_density')) metadata.infillDensity = str('sparse_infill_density');
      if (str('sparse_infill_pattern')) metadata.infillPattern = str('sparse_infill_pattern');
      if (num('wall_loops') > 0) metadata.wallLoops = Math.round(num('wall_loops'));
      if (num('top_shell_layers') > 0) metadata.topShellLayers = Math.round(num('top_shell_layers'));
      if (num('bottom_shell_layers') > 0) metadata.bottomShellLayers = Math.round(num('bottom_shell_layers'));
      if (str('enable_support') === '1' || str('enable_support').toLowerCase() === 'true') metadata.supportEnabled = true;
      if (str('support_type')) metadata.supportType = str('support_type');
      if (str('brim_type')) metadata.brimType = str('brim_type');
      if (num('brim_width') > 0) metadata.brimWidthMm = num('brim_width');
      if (!metadata.nozzleDiameterMm) { const nd = numAt(strArr('nozzle_diameter'), 0); if (nd > 0) metadata.nozzleDiameterMm = nd; }
      const nozzleTemps = strArr('nozzle_temperature');
      const nozzleInitTemps = strArr('nozzle_temperature_initial_layer');
      const bedKey = (metadata.bedType || '').toLowerCase();
      let bedTemps = bedKey.includes('textured') ? strArr('textured_plate_temp') : bedKey.includes('supertack') ? strArr('supertack_plate_temp') : bedKey.includes('cool') ? strArr('cool_plate_temp') : bedKey.includes('engineering') ? strArr('eng_plate_temp') : strArr('hot_plate_temp');
      const bedInitTemps = bedKey.includes('textured') ? strArr('textured_plate_temp_initial_layer') : bedKey.includes('supertack') ? strArr('supertack_plate_temp_initial_layer') : bedKey.includes('cool') ? strArr('cool_plate_temp_initial_layer') : bedKey.includes('engineering') ? strArr('eng_plate_temp_initial_layer') : strArr('hot_plate_temp_initial_layer');
      if (bedTemps.length === 0) bedTemps = strArr('textured_plate_temp');
      if (numAt(nozzleTemps, 0) > 0) metadata.nozzleTempC = numAt(nozzleTemps, 0);
      if (numAt(nozzleInitTemps, 0) > 0) metadata.nozzleTempInitialC = numAt(nozzleInitTemps, 0);
      if (numAt(bedTemps, 0) > 0) metadata.bedTempC = numAt(bedTemps, 0);
      if (numAt(bedInitTemps, 0) > 0) metadata.bedTempInitialC = numAt(bedInitTemps, 0);
      const colors = strArr('filament_colour'), types = strArr('filament_type'), vendors = strArr('filament_vendor'), profiles = strArr('filament_settings_id'), densities = strArr('filament_density'), costs = strArr('filament_cost');
      if (filaments.length === 0) colors.forEach((col, i) => { if (col) filaments.push({ id: i + 1, type: types[i] || 'PLA', color: col }); });
      const enrich = (list: FilamentInfo[]): number => {
        let totalCost = 0;
        for (let i = 0; i < list.length; i++) {
          const f = list[i], idx = f.id - 1 >= 0 && f.id - 1 < types.length ? f.id - 1 : i;
          if (!f.vendor && vendors[idx]) f.vendor = vendors[idx];
          if (!f.profile && profiles[idx]) f.profile = profiles[idx];
          if (!f.densityGcm3 && numAt(densities, idx) > 0) f.densityGcm3 = numAt(densities, idx);
          if (!f.costPerKg && numAt(costs, idx) > 0) f.costPerKg = numAt(costs, idx);
          if (!f.nozzleTempC && numAt(nozzleTemps, idx) > 0) f.nozzleTempC = numAt(nozzleTemps, idx);
          if (!f.bedTempC && numAt(bedTemps, idx) > 0) f.bedTempC = numAt(bedTemps, idx);
          if (f.usedGrams && f.costPerKg) { f.estimatedCost = Math.round((f.usedGrams / 1000) * f.costPerKg * 100) / 100; totalCost += f.estimatedCost; }
        }
        return Math.round(totalCost * 100) / 100;
      };
      const estCost = enrich(filaments); if (estCost > 0) metadata.estimatedCost = estCost;
      for (const pl of plates) if (pl.filaments) enrich(pl.filaments);
    } catch {}
  }
  for (const [k, raw] of byNorm.entries()) {
    if (/^metadata\/plate_\d+\.json$/i.test(k)) {
      try {
        const pj = JSON.parse(decoder.decode(raw)) as { bed_type?: string; nozzle_diameter?: number };
        if (!metadata.bedType && pj.bed_type) metadata.bedType = normalizeBedTypeName(pj.bed_type);
        if (!metadata.nozzleDiameterMm && pj.nozzle_diameter && Number.isFinite(pj.nozzle_diameter)) metadata.nozzleDiameterMm = Math.round(pj.nozzle_diameter * 100) / 100;
      } catch {}
    }
  }
  if (!metadata.bedSizeMm) {
    if (metadata.printerModelId === 'N1') metadata.bedSizeMm = [180, 180, 180];
    else if (['N2S', 'C11', 'C12', 'C13', 'BL-P001', 'BL-P002'].includes(metadata.printerModelId || '')) metadata.bedSizeMm = [256, 256, 256];
    else if (metadata.printerModelId === 'O1D') metadata.bedSizeMm = [350, 320, 325];
  }
  if (gcodeEntries.length > 0) {
    gcodeEntries.sort();
    metadata.hasGcode = true;
    metadata.gcodeEntries = gcodeEntries;
    for (const entry of gcodeEntries) {
      const m = /plate_(\d+)\.gcode$/i.exec(entry);
      if (m) { const pid = parseInt(m[1], 10); const target = plates.find((p) => p.id === pid); if (target) { target.hasGcode = true; target.gcodeEntry = entry; } }
    }
  }
  for (const pl of plates) {
    if (!pl.bedType && metadata.bedType) pl.bedType = metadata.bedType;
    if (!pl.bedSizeMm && metadata.bedSizeMm) pl.bedSizeMm = [...metadata.bedSizeMm] as [number, number, number];
    if (!pl.layerHeightMm && metadata.layerHeightMm) pl.layerHeightMm = metadata.layerHeightMm;
  }
  if (filaments.length > 0) metadata.filaments = filaments;
  if (plates.length > 0) metadata.plates = plates;

  const filamentColors = new Map<number, string>();
  for (const f of filaments) {
    if (f.color) filamentColors.set(f.id, f.color);
  }

  let expandedInstances = 0;
  let expandedTriangles = 0;

  const collectObjectMeshes = (
    docPath: string,
    objectId: string,
    xformMm: Mat3x4,
    fallbackColor: string | undefined,
    depth: number,
    activeStack: Set<string>,
    out: Parsed3MFMeshChunk[],
  ): void => {
    if (depth > MAX_3MF_DEPTH) {
      throw new Error(`3MF component nesting exceeds maximum depth (${MAX_3MF_DEPTH}).`);
    }
    expandedInstances++;
    if (expandedInstances > MAX_3MF_INSTANCES) {
      throw new Error(`3MF archive exceeds expanded instance budget (${MAX_3MF_INSTANCES}).`);
    }
    const normPath = normZipPath(docPath);
    const stackKey = `${normPath}#${objectId}`;
    if (activeStack.has(stackKey)) {
      throw new Error(`3MF component cycle detected at ${stackKey}.`);
    }
    activeStack.add(stackKey);
    try {
      const model = loadModel(normPath);
      if (!model) return;
      const mScale = model.unit ? unitScaleToMm(model.unit) : rootScale;
      const obj = model.objects.get(objectId);
      if (!obj) return;

      let resolvedColor = fallbackColor;
      if (!resolvedColor && obj.pid && model.baseMaterials.has(obj.pid)) {
        resolvedColor = model.baseMaterials.get(obj.pid)?.[obj.pindex || 0];
      }

      if (obj.mesh) {
        const verts = obj.mesh.vertices;
        const vCount = Math.floor(verts.length / 3);
        const tris = obj.mesh.triangles;
        const triCount = Math.floor(tris.length / 3);
        if (expandedTriangles + triCount > MAX_3MF_TRIANGLES) {
          throw new Error(`3MF archive exceeds expanded triangle budget (${MAX_3MF_TRIANGLES}).`);
        }
        const positions = new Float32Array(triCount * 9);
        let write = 0;
        for (let t = 0; t < triCount; t++) {
          const v1 = tris[t * 3];
          const v2 = tris[t * 3 + 1];
          const v3 = tris[t * 3 + 2];
          if (v1 < 0 || v1 >= vCount || v2 < 0 || v2 >= vCount || v3 < 0 || v3 >= vCount) continue;
          expandedTriangles++;
          for (const vi of [v1, v2, v3]) {
            const vx = verts[vi * 3] * mScale;
            const vy = verts[vi * 3 + 1] * mScale;
            const vz = verts[vi * 3 + 2] * mScale;
            positions[write++] = vx * xformMm[0] + vy * xformMm[3] + vz * xformMm[6] + xformMm[9];
            positions[write++] = vx * xformMm[1] + vy * xformMm[4] + vz * xformMm[7] + xformMm[10];
            positions[write++] = vx * xformMm[2] + vy * xformMm[5] + vz * xformMm[8] + xformMm[11];
          }
        }
        if (write > 0) {
          out.push({ positions: write === positions.length ? positions : positions.slice(0, write), color: resolvedColor });
        }
      }

      for (const comp of obj.components) {
        const nextPath = comp.path ? normZipPath(comp.path) : normPath;
        const compMat = parseTransform3x4(comp.transform, mScale);
        const nextXform = mul3x4(xformMm, compMat);
        collectObjectMeshes(nextPath, comp.objectId, nextXform, resolvedColor, depth + 1, activeStack, out);
      }
    } finally {
      activeStack.delete(stackKey);
    }
  };

  const parts: Parsed3MFPart[] = [];
  const plateById = new Map<number, PlateSummary>();
  for (const p of plates) plateById.set(p.id, p);
  const objOccurrence = new Map<string, number>();

  if (rootModel.buildItems.length > 0) {
    rootModel.buildItems.forEach((item, idx) => {
      const objId = item.objectId;
      const occ = objOccurrence.get(objId) || 0;
      objOccurrence.set(objId, occ + 1);
      const q = plateQueues.get(objId);
      const plateId = q && q.length > 0 ? q[Math.min(occ, q.length - 1)] : 1;

      const extruder = objExtruders.get(objId);
      const color = extruder ? filamentColors.get(extruder) : filaments[0]?.color;
      const itemMat = parseTransform3x4(item.transform, rootScale);
      const meshes: Parsed3MFMeshChunk[] = [];
      collectObjectMeshes(rootModelPath, objId, itemMat, color, 0, new Set(), meshes);

      const partId = `item-${idx}-obj-${objId}`;
      const objDef = rootModel.objects.get(objId);
      const partName = objNames.get(objId) || objDef?.name || `Object ${objId}`;
      const pl = plateById.get(plateId);
      if (pl) {
        if (!pl.partIds) pl.partIds = [];
        pl.partIds.push(partId);
      }
      parts.push({
        id: partId,
        name: partName,
        objectId: objId,
        plateId,
        extruder,
        color,
        meshes,
      });
    });
  } else {
    rootModel.objectOrder.forEach((objId) => {
      const objDef = rootModel.objects.get(objId);
      if (!objDef?.mesh) return;
      const meshes: Parsed3MFMeshChunk[] = [];
      collectObjectMeshes(rootModelPath, objId, identity3x4(), filaments[0]?.color, 0, new Set(), meshes);
      parts.push({
        id: `obj-${objId}`,
        name: objDef.name || `Object ${objId}`,
        objectId: objId,
        plateId: 1,
        meshes,
      });
    });
  }

  const isBambuPlate = Boolean(
    metadata.printerModelId ||
    (metadata.application && /bambu|orca|prusa/i.test(metadata.application)) ||
    plates.length > 0,
  );

  return { parts, metadata, preserveBedCoordinates: isBambuPlate };
}
