import type {
  EdgeBandingSummary,
  FurnitureMetadata,
  FurniturePanelSummary,
  HardwareSummary,
  MaterialSummary,
} from '../types';

export const MAX_BAZIS_SOURCE_BYTES = 2 * 1024 * 1024;
export const MAX_BAZIS_TOKENS = 200_000;
export const MAX_BAZIS_STEPS = 200_000;
export const MAX_BAZIS_DEPTH = 64;
export const MAX_BAZIS_STRING_BYTES = 4 * 1024 * 1024;
export const MAX_BAZIS_SINGLE_STRING = 64 * 1024;
export const MAX_BAZIS_PANELS = 10_000;
export const MAX_BAZIS_PANEL_QTY = 500;
export const MAX_BAZIS_LOOP_ITERS = 4_000;
export const MAX_BAZIS_XML_NODES = 50_000;
export const MAX_BAZIS_CSV_ROWS = 10_000;
export const MAX_BAZIS_BUTTS_PER_PART = 32;
export const MAX_BAZIS_FIELD_BYTES = 256;
export const MAX_BAZIS_NOTE_BYTES = 512;
export const MAX_BAZIS_EXPANDED_BYTES = 2 * 1024 * 1024;
export const MAX_BAZIS_MATERIALS = 128;
export const MAX_BAZIS_BLOCKS = 256;
export const MAX_BAZIS_HARDWARE = 256;
export const MAX_BAZIS_EDGE_BANDINGS = 128;

const STANDARD_SHEET_AREA_M2 = 2.8 * 2.07;

export function utf8ByteLength(s: string): number {
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}

export function validateBazisPanelStrings(
  name: string,
  block: string,
  material: string,
  edge: string,
  note: string,
): void {
  if (utf8ByteLength(name) > MAX_BAZIS_FIELD_BYTES) throw new Error(`Panel name exceeds ${MAX_BAZIS_FIELD_BYTES}-byte limit.`);
  if (utf8ByteLength(block) > MAX_BAZIS_FIELD_BYTES) throw new Error(`Panel block name exceeds ${MAX_BAZIS_FIELD_BYTES}-byte limit.`);
  if (utf8ByteLength(material) > MAX_BAZIS_FIELD_BYTES) throw new Error(`Panel material name exceeds ${MAX_BAZIS_FIELD_BYTES}-byte limit.`);
  if (utf8ByteLength(edge) > MAX_BAZIS_FIELD_BYTES) throw new Error(`Panel edge banding exceeds ${MAX_BAZIS_FIELD_BYTES}-byte limit.`);
  if (utf8ByteLength(note) > MAX_BAZIS_NOTE_BYTES) throw new Error(`Panel note exceeds ${MAX_BAZIS_NOTE_BYTES}-byte limit.`);
}
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const PANEL_WRITE_KEYS = new Set(['Name', 'MaterialName', 'Thickness']);
const ACTIVE_MAT_WRITE_KEYS = new Set(['Name', 'Thickness']);
const READONLY_KEYS = new Set<string>();

export function round2(v: number): number { return Math.round(v * 100) / 100; }
export function round3(v: number): number { return Math.round(v * 1000) / 1000; }

export function guessDecorStyle(material: string): { color: string; wood: boolean; tone: string } {
  const low = material.toLowerCase();
  if (low.includes('дуб') || low.includes('oak')) return { color: '#C59B6D', wood: true, tone: 'oak' };
  if (low.includes('орех') || low.includes('walnut')) return { color: '#7A5438', wood: true, tone: 'walnut' };
  if (low.includes('ясень') || low.includes('ash')) return { color: '#D8C3A5', wood: true, tone: 'ash' };
  if (low.includes('сосн') || low.includes('берёз') || low.includes('берез') || low.includes('бук') || low.includes('pine') || low.includes('birch') || low.includes('beech')) return { color: '#D9B98B', wood: true, tone: 'birch' };
  if (low.includes('венге') || low.includes('wenge')) return { color: '#47342B', wood: true, tone: 'wenge' };
  if (low.includes('бел') || low.includes('white')) return { color: '#F2F1ED', wood: false, tone: 'solid' };
  if (low.includes('графит') || low.includes('антрацит') || low.includes('graphite') || low.includes('anthracite')) return { color: '#4A4E54', wood: false, tone: 'solid' };
  if (low.includes('черн') || low.includes('чёрн') || low.includes('black')) return { color: '#2A2C30', wood: false, tone: 'solid' };
  if (low.includes('кашемир') || low.includes('беж') || low.includes('cashmere') || low.includes('beige') || low.includes('крем')) return { color: '#D9CFC1', wood: false, tone: 'solid' };
  if (low.includes('сер') || low.includes('grey') || low.includes('gray')) return { color: '#A6AAB0', wood: false, tone: 'solid' };
  if (low.includes('шалф') || low.includes('зел') || low.includes('sage') || low.includes('green')) return { color: '#8FA696', wood: false, tone: 'solid' };
  if (low.includes('син') || low.includes('blue') || low.includes('индиго')) return { color: '#5C7691', wood: false, tone: 'solid' };
  if (low.includes('стекл') || low.includes('зеркал') || low.includes('glass') || low.includes('mirror')) return { color: '#BFD7E3', wood: false, tone: 'glass' };
  return { color: '#D8D5CE', wood: false, tone: 'solid' };
}

export function inferEdgeSides(spec: string): number {
  const low = spec.trim().toLowerCase();
  if (!low || low === '-' || low === 'нет' || low === 'none' || low === '0') return 0;
  if (low.includes('по 4') || low.includes('4 сторон') || low.includes('4-м') || low.includes('периметр') || low.includes('кругом') || low.includes('all 4')) return 4;
  if (low.includes('по 3') || low.includes('3 сторон')) return 3;
  if (low.includes('по 2') || low.includes('2 сторон')) return 2;
  if (low.includes('по 1') || low.includes('1 сторон') || low.includes('лицев')) return 1;
  return 4;
}

export function computeEdgeLengthM(lenMm: number, widMm: number, sides: number): number {
  if (sides === 4) return round3((2 * (lenMm + widMm)) / 1000);
  if (sides === 3) return round3((2 * lenMm + widMm) / 1000);
  if (sides === 2) return round3((2 * lenMm) / 1000);
  if (sides === 1) return round3(lenMm / 1000);
  return 0;
}

export function inferGrain(material: string): string {
  const low = material.toLowerCase();
  if (low.includes('вдоль высоты') || low.includes('(б)') || low.includes('вдоль б') || low.includes('vertical')) return 'along-B';
  if (low.includes('вдоль длины') || low.includes('(а)') || low.includes('вдоль а') || low.includes('horizontal')) return 'along-A';
  if (guessDecorStyle(material).wood) return 'along-A';
  return '';
}

export interface CutlistRow {
  name: string; dimA: number; dimB: number; qty: number; thicknessMm: number;
  decor: string; edgeBanding: string; note: string;
}

function parseCSVRecords(text: string, sep: string): string[][] {
  const records: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { cur += '"'; i++; }
        else { inQ = false; }
      } else {
        cur += c;
      }
    } else if (c === '"' && cur.length === 0) {
      inQ = true;
    } else if (c === sep) {
      row.push(cur.trim()); cur = '';
    } else if (c === '\r' || c === '\n') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cur.trim()); cur = '';
      if (row.some((cell) => cell.length > 0)) records.push(row);
      row = [];
    } else {
      cur += c;
    }
  }
  row.push(cur.trim());
  if (row.some((cell) => cell.length > 0)) records.push(row);
  return records;
}

export function parseFurnitureCSVText(raw: string): CutlistRow[] {
  if (raw.length > MAX_BAZIS_SOURCE_BYTES) {
    throw new Error('Cutlist CSV exceeds 2 MiB size limit.');
  }
  const text = raw.replace(/^\uFEFF/, '');
  const firstNewline = text.search(/\r?\n/);
  const first = firstNewline >= 0 ? text.slice(0, firstNewline) : text;
  const sep = (first.split(';').length >= first.split(',').length && first.includes(';')) ? ';' : (first.split('\t').length > first.split(',').length ? '\t' : ',');
  const records = parseCSVRecords(text, sep);
  if (records.length < 2) throw new Error('Cutlist CSV has no data rows.');
  let headerIdx = -1, colName = -1, colA = -1, colB = -1, colQty = -1, colThick = -1, colDecor = -1, colEdge = -1, colNote = -1;
  for (let r = 0; r < Math.min(records.length, 6); r++) {
    const cols = records[r];
    let cN = -1, cA = -1, cB = -1, cQ = -1, cT = -1, cD = -1, cE = -1, cNote = -1;
    cols.forEach((rawCol, i) => {
      const h = rawCol.toLowerCase();
      if (cN < 0 && (h.includes('детал') || h.includes('наимен') || h.includes('назван') || h === 'name' || h === 'part' || h === 'panel')) cN = i;
      else if (cA < 0 && (h === 'а' || h === 'a' || h.includes('а мм') || h.includes('a mm') || h.includes('длин') || h.includes('length') || h.includes('размер а'))) cA = i;
      else if (cB < 0 && (h === 'б' || h === 'b' || h.includes('б мм') || h.includes('b mm') || h.includes('ширин') || h.includes('width') || h.includes('размер б'))) cB = i;
      else if (cQ < 0 && (h.includes('кол') || h === 'qty' || h === 'count' || h === 'шт')) cQ = i;
      else if (cT < 0 && (h.includes('толщин') || h.includes('thick') || h === 't' || h === 's')) cT = i;
      else if (cD < 0 && (h.includes('декор') || h.includes('материал') || h.includes('цвет') || h.includes('material') || h.includes('decor'))) cD = i;
      else if (cE < 0 && (h.includes('кром') || h.includes('edge') || h.includes('band'))) cE = i;
      else if (cNote < 0 && (h.includes('примеч') || h.includes('коммент') || h.includes('note'))) cNote = i;
    });
    if (cN >= 0 && cA >= 0 && cB >= 0 && (cT >= 0 || cD >= 0 || cE >= 0)) {
      headerIdx = r; colName = cN; colA = cA; colB = cB; colQty = cQ; colThick = cT; colDecor = cD; colEdge = cE; colNote = cNote; break;
    }
  }
  if (headerIdx < 0) throw new Error('CSV does not match Bazis / furniture cutlist columns.');
  const num = (s: string) => { const v = Number((s || '').replace(',', '.').replace(/(мм|mm)$/i, '').trim()); return Number.isFinite(v) ? v : 0; };
  const rows: CutlistRow[] = [];
  let expandedPanels = 0;
  let expandedBytes = 0;
  for (let r = headerIdx + 1; r < records.length; r++) {
    if (rows.length >= MAX_BAZIS_CSV_ROWS) {
      throw new Error(`Cutlist CSV exceeds maximum row limit (${MAX_BAZIS_CSV_ROWS}).`);
    }
    const rec = records[r];
    const name = rec[colName] || '', dimA = num(rec[colA] || ''), dimB = num(rec[colB] || '');
    if (!name || dimA <= 0 || dimB <= 0) continue;
    let qty = 1;
    if (colQty >= 0) {
      const rawQty = (rec[colQty] || '').trim();
      if (rawQty !== '') {
        const parsedQty = Math.round(num(rawQty));
        if (parsedQty <= 0 || parsedQty > MAX_BAZIS_PANEL_QTY) {
          throw new Error(`Cutlist panel quantity ${parsedQty} exceeds allowed range 1..${MAX_BAZIS_PANEL_QTY}.`);
        }
        qty = parsedQty;
      }
    }
    expandedPanels += qty;
    if (expandedPanels > MAX_BAZIS_PANELS) {
      throw new Error(`Cutlist CSV exceeds maximum expanded panel limit (${MAX_BAZIS_PANELS}).`);
    }
    const parsedThick = colThick >= 0 ? num(rec[colThick] || '') : 0;
    const thicknessMm = parsedThick > 0 && parsedThick <= 200 ? parsedThick : 16;
    const decor = colDecor >= 0 ? (rec[colDecor] || '') : '';
    const edgeBanding = colEdge >= 0 ? (rec[colEdge] || '') : '';
    const note = colNote >= 0 ? (rec[colNote] || '') : '';
    validateBazisPanelStrings(name, decor, decor, edgeBanding, note);
    expandedBytes += qty * (utf8ByteLength(name) + utf8ByteLength(decor) + utf8ByteLength(edgeBanding) + utf8ByteLength(note));
    if (expandedBytes > MAX_BAZIS_EXPANDED_BYTES) {
      throw new Error(`Cutlist CSV exceeds expanded metadata budget (${MAX_BAZIS_EXPANDED_BYTES >> 10} KiB).`);
    }
    rows.push({ name, dimA, dimB, qty, thicknessMm, decor, edgeBanding, note });
  }
  if (rows.length === 0) throw new Error('Cutlist CSV contains no valid panels.');
  return rows;
}

type TokKind = 'eof' | 'ident' | 'num' | 'str' | 'punct';
interface Tok { kind: TokKind; val: string; }

function lexJS(src: string): Tok[] {
  if (src.length > MAX_BAZIS_SOURCE_BYTES) {
    throw new Error('Bazis script exceeds 2 MiB source limit.');
  }
  const toks: Tok[] = []; const n = src.length; let i = 0; let strBytes = 0;
  while (i < n) {
    if (toks.length >= MAX_BAZIS_TOKENS) {
      throw new Error(`Bazis script exceeds token budget (${MAX_BAZIS_TOKENS}).`);
    }
    const c = src[i];
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') { i++; continue; }
    if (c === '/' && src[i + 1] === '/') { i += 2; while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') { i += 2; while (i + 1 < n && !(src[i] === '*' && src[i + 1] === '/')) i++; i += 2; continue; }
    if (c === '"' || c === "'" || c === '`') {
      const q = c; i++; let out = '';
      while (i < n && src[i] !== q) {
        if (src[i] === '\\' && i + 1 < n) { i++; out += src[i] === 'n' ? '\n' : (src[i] === 't' ? '\t' : src[i]); i++; continue; }
        out += src[i++];
        if (out.length > MAX_BAZIS_SINGLE_STRING) {
          throw new Error('Bazis script string literal exceeds 64 KiB limit.');
        }
      }
      if (i < n) i++;
      strBytes += out.length;
      if (strBytes > MAX_BAZIS_STRING_BYTES) {
        throw new Error('Bazis script string allocation budget exceeded.');
      }
      toks.push({ kind: 'str', val: out }); continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] || ''))) {
      const start = i;
      while (i < n && /[0-9.eE]/.test(src[i])) {
        if ((src[i] === 'e' || src[i] === 'E') && (src[i + 1] === '+' || src[i + 1] === '-')) { i += 2; continue; }
        i++;
      }
      toks.push({ kind: 'num', val: src.slice(start, i) }); continue;
    }
    if (/[A-Za-z_$\u0080-\uFFFF]/.test(c)) {
      const start = i; while (i < n && /[A-Za-z0-9_$\u0080-\uFFFF]/.test(src[i])) i++;
      toks.push({ kind: 'ident', val: src.slice(start, i) }); continue;
    }
    const s3 = src.slice(i, i + 3);
    if (s3 === '===' || s3 === '!==') { toks.push({ kind: 'punct', val: s3 }); i += 3; continue; }
    const s2 = src.slice(i, i + 2);
    if (['==', '!=', '<=', '>=', '&&', '||', '++', '--', '+=', '-=', '*=', '/=', '=>'].includes(s2)) {
      toks.push({ kind: 'punct', val: s2 }); i += 2; continue;
    }
    toks.push({ kind: 'punct', val: c }); i++;
  }
  toks.push({ kind: 'eof', val: '' }); return toks;
}

const BZ_OBJ_BRAND = Symbol('bzObj');
const BZ_FN_BRAND = Symbol('bzFn');

type BzVal = number | string | boolean | undefined | BzObj | BzFn;
interface BzObj {
  readonly [BZ_OBJ_BRAND]: true;
  readonly props: Map<string, BzVal>;
  readonly allowedWriteKeys: ReadonlySet<string> | null;
}
interface BzFn {
  readonly [BZ_FN_BRAND]: true;
  readonly call: (args: BzVal[], self?: BzVal) => BzVal;
}
function isFn(v: BzVal): v is BzFn { return typeof v === 'object' && v !== null && BZ_FN_BRAND in v; }
function isObj(v: BzVal): v is BzObj { return typeof v === 'object' && v !== null && BZ_OBJ_BRAND in v; }
function mkFn(call: (args: BzVal[], self?: BzVal) => BzVal): BzFn { return Object.freeze({ [BZ_FN_BRAND]: true as const, call }); }
function mkObj(entries?: Array<[string, BzVal]>, allowedWriteKeys: ReadonlySet<string> | null = null): BzObj {
  const props = new Map<string, BzVal>();
  if (entries) for (const [k, v] of entries) props.set(k, v);
  return Object.freeze({ [BZ_OBJ_BRAND]: true as const, props, allowedWriteKeys });
}
function getProp(obj: BzObj, key: string): BzVal {
  if (FORBIDDEN_KEYS.has(key)) return undefined;
  return obj.props.get(key);
}
function setProp(obj: BzObj, key: string, val: BzVal): void {
  if (FORBIDDEN_KEYS.has(key)) {
    throw new Error(`Disallowed Bazis property write: ${key}`);
  }
  if (obj.allowedWriteKeys !== null && !obj.allowedWriteKeys.has(key)) {
    return;
  }
  obj.props.set(key, val);
}

class Env {
  vars = new Map<string, BzVal>();
  constructor(public parent: Env | null) {}
  get(k: string): BzVal { for (let c: Env | null = this; c; c = c.parent) if (c.vars.has(k)) return c.vars.get(k); return undefined; }
  set(k: string, v: BzVal): void { for (let c: Env | null = this; c; c = c.parent) if (c.vars.has(k)) { c.vars.set(k, v); return; } this.vars.set(k, v); }
  define(k: string, v: BzVal): void { this.vars.set(k, v); }
}

interface RawBazisPanel {
  id: string; orientation: 'vertical' | 'horizontal' | 'front';
  x1: number; y1: number; z1: number; x2: number; y2: number; z2: number;
  thickness: number; block: string; material: string; butts: string[]; obj: BzObj;
}

export function evaluateBazisScript(
  src: string,
  cutlistRows?: CutlistRow[],
  companionCutlistName?: string,
): { furniture: FurnitureMetadata; materials: MaterialSummary[] } {
  const toks = lexJS(src);
  const hint = /(?:материал|толщин|thickness|material)[^0-9\n]{0,20}(\d+(?:[.,]\d+)?)\s*(?:мм|mm)/i.exec(src);
  const defaultThickness = hint ? (Number(hint[1].replace(',', '.')) || 16) : 16;
  let activeThickness = defaultThickness;
  let activeMaterial = 'ЛДСП ' + defaultThickness + ' мм';
  const blockStack: string[] = [];
  const blockOrder: string[] = [];
  const blocksSeen = new Set<string>();
  const hardware = new Map<string, number>();
  const rawPanels: RawBazisPanel[] = [];
  let projectName = '';
  let steps = 0;
  let depth = 0;
  let stringBytes = 0;

  const step = (): void => {
    if (++steps > MAX_BAZIS_STEPS) {
      throw new Error(`Bazis script exceeded execution step budget (${MAX_BAZIS_STEPS}).`);
    }
  };
  const withDepth = <T,>(fn: () => T): T => {
    if (++depth > MAX_BAZIS_DEPTH) {
      throw new Error(`Bazis script exceeded nesting depth budget (${MAX_BAZIS_DEPTH}).`);
    }
    try { return fn(); } finally { depth--; }
  };
  const allocStr = (s: string): string => {
    if (s.length > MAX_BAZIS_SINGLE_STRING) {
      throw new Error('Bazis script string exceeds 64 KiB limit.');
    }
    stringBytes += s.length;
    if (stringBytes > MAX_BAZIS_STRING_BYTES) {
      throw new Error('Bazis script exceeded string allocation budget.');
    }
    return s;
  };

  const makePanel = (orientation: 'vertical' | 'horizontal' | 'front', x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, thickness: number): BzObj => {
    if (rawPanels.length >= MAX_BAZIS_PANELS) {
      throw new Error(`Bazis script exceeded panel budget (${MAX_BAZIS_PANELS}).`);
    }
    const obj = mkObj([
      ['Name', ''],
      ['MaterialName', activeMaterial],
      ['Thickness', thickness],
    ], PANEL_WRITE_KEYS);
    const p: RawBazisPanel = {
      id: 'panel-' + (rawPanels.length + 1), orientation,
      x1: Math.min(x1, x2), y1: Math.min(y1, y2), z1: Math.min(z1, z2),
      x2: Math.max(x1, x2), y2: Math.max(y1, y2), z2: Math.max(z1, z2),
      thickness, block: blockStack[blockStack.length - 1] || '', material: activeMaterial, butts: [], obj,
    };
    obj.props.set('Build', mkFn((_a, self) => self));
    obj.props.set('AddButt', mkFn((args) => {
      if (p.butts.length >= MAX_BAZIS_BUTTS_PER_PART) {
        throw new Error(`Bazis panel exceeded edge banding limit (${MAX_BAZIS_BUTTS_PER_PART}).`);
      }
      p.butts.push(allocStr(String(args[0] || 'Edge')));
      return undefined;
    }));
    obj.props.set('Translate', mkFn((args, self) => {
      const dx = Number(args[0]) || 0, dy = Number(args[1]) || 0, dz = Number(args[2]) || 0;
      p.x1 += dx; p.x2 += dx; p.y1 += dy; p.y2 += dy; p.z1 += dz; p.z2 += dz; return self;
    }));
    rawPanels.push(p); return obj;
  };

  const rootEnv = new Env(null);
  const activeMatObj = mkObj([
    ['Thickness', defaultThickness],
    ['Name', activeMaterial],
    ['Make', mkFn((args, self) => {
      if (args[0]) { activeMaterial = allocStr(String(args[0])); if (isObj(self)) self.props.set('Name', activeMaterial); }
      if (Number(args[1]) > 0) { activeThickness = Number(args[1]); if (isObj(self)) self.props.set('Thickness', activeThickness); }
      return self;
    })],
  ], ACTIVE_MAT_WRITE_KEYS);
  rootEnv.define('ActiveMaterial', activeMatObj);
  rootEnv.define('SetActiveMaterial', mkFn((args) => {
    if (args[0]) { activeMaterial = allocStr(String(args[0])); activeMatObj.props.set('Name', activeMaterial); }
    if (Number(args[1]) > 0) { activeThickness = Number(args[1]); activeMatObj.props.set('Thickness', activeThickness); }
    return undefined;
  }));
  rootEnv.define('Math', mkObj([
    ['abs', mkFn((a) => Math.abs(Number(a[0]) || 0))],
    ['min', mkFn((a) => Math.min(Number(a[0]) || 0, Number(a[1]) || 0))],
    ['max', mkFn((a) => Math.max(Number(a[0]) || 0, Number(a[1]) || 0))],
    ['round', mkFn((a) => Math.round(Number(a[0]) || 0))],
    ['floor', mkFn((a) => Math.floor(Number(a[0]) || 0))],
    ['ceil', mkFn((a) => Math.ceil(Number(a[0]) || 0))],
    ['sqrt', mkFn((a) => Math.sqrt(Math.max(0, Number(a[0]) || 0)))],
    ['PI', Math.PI],
  ], READONLY_KEYS));
  rootEnv.define('Action', mkObj([['Finish', mkFn(() => undefined)]], READONLY_KEYS));
  rootEnv.define('ViewAll', mkFn(() => undefined));
  rootEnv.define('alert', mkFn(() => undefined));
  rootEnv.define('BeginBlock', mkFn((a) => {
    const name = allocStr(String(a[0] || 'Block'));
    if (!blockStack.length && !projectName) projectName = name;
    blockStack.push(name);
    if (!blocksSeen.has(name)) { blocksSeen.add(name); blockOrder.push(name); }
    return undefined;
  }));
  rootEnv.define('EndBlock', mkFn(() => { blockStack.pop(); return undefined; }));
  const defineOrientedPanel = (apiName: string, orientation: 'vertical' | 'horizontal' | 'front') => {
    rootEnv.define(apiName, mkFn((a) => {
      const c0 = Number(a[0]) || 0, c1 = Number(a[1]) || 0, c2 = Number(a[2]) || 0, c3 = Number(a[3]) || 0, pos = Number(a[4]) || 0;
      const t = Number(a[5]) > 0 ? Number(a[5]) : activeThickness;
      if (orientation === 'vertical') return makePanel('vertical', pos, c1, c0, pos + t, c3, c2, t);
      if (orientation === 'horizontal') return makePanel('horizontal', c0, pos, c1, c2, pos + t, c3, t);
      return makePanel('front', c0, c1, pos, c2, c3, pos + t, t);
    }));
  };
  defineOrientedPanel('AddVertPanel', 'vertical');
  defineOrientedPanel('AddHorizPanel', 'horizontal');
  defineOrientedPanel('AddFrontPanel', 'front');
  rootEnv.define('AddPanel', mkFn((a) => {
    const w = Number(a[0]) || 0, h = Number(a[1]) || 0, t = Number(a[2]) > 0 ? Number(a[2]) : activeThickness;
    return makePanel('horizontal', 0, 0, 0, w, t, h, t);
  }));
  rootEnv.define('AddFastener', mkFn((a) => { const n = allocStr(String(a[0] || 'Hardware')); hardware.set(n, (hardware.get(n) || 0) + 1); return undefined; }));

  const runTokens = (toksIn: Tok[], env: Env): BzVal => withDepth(() => {
    let pos = 0; let hasRet = false; let retVal: BzVal = undefined;
    const peek = (off = 0): Tok => toksIn[pos + off] || { kind: 'eof', val: '' };
    const next = (): Tok => toksIn[pos < toksIn.length ? pos++ : pos] || { kind: 'eof', val: '' };
    const match = (v: string): boolean => { if (peek().val === v) { pos++; return true; } return false; };
    const readBalanced = (open: string, close: string): Tok[] => {
      if (peek().val !== open) return [];
      const start = pos; let d = 0;
      while (peek().kind !== 'eof') { const t = next(); if (t.val === open) d++; else if (t.val === close && --d === 0) return toksIn.slice(start + 1, pos - 1); }
      return [];
    };
    const parseParams = (): string[] => {
      const ps: string[] = []; if (!match('(')) return ps;
      while (peek().kind !== 'eof' && peek().val !== ')') { if (peek().kind === 'ident') ps.push(next().val); else next(); match(','); }
      match(')'); return ps;
    };
    const makeClosure = (params: string[], body: Tok[], closureEnv: Env): BzFn => mkFn((args) => {
      const callEnv = new Env(closureEnv);
      params.forEach((p, idx) => callEnv.define(p, args[idx]));
      return runTokens([...body, { kind: 'eof', val: '' }], callEnv);
    });
    {
      let p = 0, d = 0;
      while (p < toksIn.length) {
        const t = toksIn[p];
        if (t.val === '{') { d++; p++; continue; }
        if (t.val === '}') { d--; p++; continue; }
        if (d === 0 && t.kind === 'ident' && t.val === 'function' && toksIn[p + 1]?.kind === 'ident') {
          const savedPos = pos; pos = p + 1; const name = next().val; const ps = parseParams(); const body = readBalanced('{', '}');
          env.define(name, makeClosure(ps, body, env)); p = pos; pos = savedPos; continue;
        }
        p++;
      }
    }
    const skipExprBranch = () => {
      let d = 0;
      while (peek().kind !== 'eof') {
        const v = peek().val;
        if (v === '(' || v === '[' || v === '{') d++;
        if (v === ')' || v === ']' || v === '}') { if (d === 0) return; d--; }
        if (d === 0 && (v === ':' || v === ',' || v === ';')) return;
        next();
      }
    };
    const skipStmt = (): void => withDepth(() => {
      if (peek().val === '{') { readBalanced('{', '}'); return; }
      if (peek().kind === 'ident' && peek().val === 'if') {
        next(); readBalanced('(', ')'); skipStmt();
        if (peek().kind === 'ident' && peek().val === 'else') { next(); skipStmt(); }
        return;
      }
      let dp = 0, db = 0;
      while (peek().kind !== 'eof') {
        const t = next(); if (t.val === '(') dp++; if (t.val === ')' && dp > 0) dp--; if (t.val === '{') db++; if (t.val === '}' && db > 0) db--;
        if (dp === 0 && db === 0 && t.val === ';') return;
      }
    });
    const evalPrimary = (): BzVal => {
      const t = peek();
      if (t.kind === 'num') { next(); return Number(t.val) || 0; }
      if (t.kind === 'str') { next(); return t.val; }
      if (t.kind === 'ident') {
        next();
        if (t.val === 'true') return true; if (t.val === 'false') return false; if (t.val === 'null' || t.val === 'undefined') return undefined;
        if (t.val === 'function') { if (peek().kind === 'ident') next(); const ps = parseParams(); const b = readBalanced('{', '}'); return makeClosure(ps, b, env); }
        if (peek().val === '++') { next(); const c = Number(env.get(t.val)) || 0; env.set(t.val, c + 1); return c; }
        if (peek().val === '--') { next(); const c = Number(env.get(t.val)) || 0; env.set(t.val, c - 1); return c; }
        return env.get(t.val);
      }
      if (t.val === '(') { next(); const v = evalExpr(); match(')'); return v; }
      if (t.val === '[') { readBalanced('[', ']'); return mkObj(); }
      if (t.val === '{') { readBalanced('{', '}'); return mkObj(); }
      next(); return undefined;
    };
    const evalPostfix = (): BzVal => {
      let parent: BzVal = undefined; let val = evalPrimary();
      while (true) {
        if (match('.')) { const prop = next().val; parent = val; val = isObj(val) ? getProp(val, prop) : undefined; continue; }
        if (match('(')) { const args: BzVal[] = []; while (peek().kind !== 'eof' && peek().val !== ')') { args.push(evalExpr()); if (!match(',')) break; } match(')'); step(); val = isFn(val) ? val.call(args, parent) : undefined; parent = undefined; continue; }
        break;
      }
      return val;
    };
    const evalUnary = (): BzVal => withDepth(() => {
      if (match('!')) return !evalUnary(); if (match('-')) return -(Number(evalUnary()) || 0); if (match('+')) return +(Number(evalUnary()) || 0);
      if (peek().kind === 'ident' && peek().val === 'new') { next(); return evalPostfix(); }
      return evalPostfix();
    });
    const evalMul = (): BzVal => {
      let l = evalUnary();
      while (peek().val === '*' || peek().val === '/' || peek().val === '%') { const op = next().val; const r = evalUnary(); const a = Number(l)||0, b = Number(r)||0; l = op==='*' ? a*b : (op==='/' ? (b?a/b:0) : (b?a%b:0)); }
      return l;
    };
    const addValues = (a: BzVal, b: BzVal): BzVal =>
      typeof a === 'string' || typeof b === 'string'
        ? allocStr(String(a ?? '') + String(b ?? ''))
        : (Number(a) || 0) + (Number(b) || 0);
    const readUntilSemi = (): Tok[] => {
      const start = pos;
      while (peek().kind !== 'eof' && peek().val !== ';') next();
      const slice = toksIn.slice(start, pos);
      match(';');
      return slice;
    };
    const evalAdd = (): BzVal => {
      let l = evalMul();
      while (peek().val === '+' || peek().val === '-') { const op = next().val; const r = evalMul(); l = op==='+' ? addValues(l, r) : (Number(l)||0)-(Number(r)||0); }
      return l;
    };
    const evalCompare = (): BzVal => {
      let l = evalAdd();
      while (['<','<=','>','>='].includes(peek().val)) { const op = next().val; const r = evalAdd(); const a=Number(l)||0, b=Number(r)||0; l = op==='<'?a<b:(op==='<='?a<=b:(op==='>'?a>b:a>=b)); }
      return l;
    };
    const evalEq = (): BzVal => {
      let l = evalCompare();
      while (['==','===','!=','!=='].includes(peek().val)) { const op = next().val; const r = evalCompare(); const eq = (typeof l==='string'||typeof r==='string') ? String(l)===String(r) : l===r; l = (op==='!='||op==='!==') ? !eq : eq; }
      return l;
    };
    const evalAnd = (): BzVal => { let l = evalEq(); while (match('&&')) { const r = evalEq(); if (l) l = r; } return l; };
    const evalOr = (): BzVal => { let l = evalAnd(); while (match('||')) { const r = evalAnd(); if (!l) l = r; } return l; };
    const evalTernary = (): BzVal => { const c = evalOr(); if (!match('?')) return c; if (c) { const t = evalExpr(); if (match(':')) skipExprBranch(); return t; } skipExprBranch(); return match(':') ? evalExpr() : undefined; };
    const evalAssign = (): BzVal => withDepth(() => {
      step();
      const saved = pos;
      if (peek().kind === 'ident') {
        const name = next().val;
        if (['=','+=','-=','*=','/='].includes(peek().val)) {
          const op = next().val; const rhs = evalAssign(); const cur = env.get(name); let res: BzVal = rhs;
          if (op==='+=') res = addValues(cur, rhs);
          else if (op==='-=') res = (Number(cur)||0)-(Number(rhs)||0);
          else if (op==='*=') res = (Number(cur)||0)*(Number(rhs)||0);
          else if (op==='/=') res = Number(rhs)?(Number(cur)||0)/Number(rhs):0;
          env.set(name, res); return res;
        }
        if (peek().val === '.' && peek(1).kind === 'ident' && peek(2).val === '=') {
          next(); const prop = next().val; next(); const rhs = evalAssign(); const obj = env.get(name);
          if (isObj(obj)) {
            setProp(obj, prop, rhs);
            if (name==='ActiveMaterial' && prop==='Thickness' && Number(rhs)>0) activeThickness=Number(rhs);
            if (name==='ActiveMaterial' && prop==='Name' && typeof rhs==='string') activeMaterial=allocStr(rhs);
          }
          return rhs;
        }
        pos = saved;
      }
      return evalTernary();
    });
    const evalExpr = (): BzVal => evalAssign();
    const execStmt = (): void => withDepth(() => {
      step();
      if (hasRet) return;
      const t = peek(); if (t.kind === 'eof') return; if (t.val === ';') { next(); return; }
      if (t.val === '{') { runTokens([...readBalanced('{', '}'), { kind: 'eof', val: '' }], env); return; }
      if (t.kind === 'ident') {
        if (t.val==='var'||t.val==='let'||t.val==='const') { next(); while (peek().kind!=='eof') { const n=next(); const v=match('=')?evalExpr():undefined; if (n.kind==='ident') env.define(n.val, v); if (!match(',')) break; } match(';'); return; }
        if (t.val==='function') { next(); const n=peek().kind==='ident'?next().val:''; const ps=parseParams(); const b=readBalanced('{','}'); if (n) env.define(n, makeClosure(ps, b, env)); return; }
        if (t.val==='return') { next(); retVal=(peek().val!==';'&&peek().val!=='}'&&peek().kind!=='eof')?evalExpr():undefined; hasRet=true; match(';'); return; }
        if (t.val==='if') { next(); match('('); const c=evalExpr(); match(')'); if (c) { execStmt(); if (peek().kind==='ident'&&peek().val==='else') { next(); skipStmt(); } } else { skipStmt(); if (peek().kind==='ident'&&peek().val==='else') { next(); execStmt(); } } return; }
        if (t.val==='for') {
          next(); if (!match('(')) return; const loopEnv = new Env(env);
          const initT = readUntilSemi();
          const condT = readUntilSemi();
          const s3=pos; let d=0; while (peek().kind!=='eof') { if (peek().val==='(') d++; if (peek().val===')') { if (d===0) break; d--; } next(); } const stepT=toksIn.slice(s3,pos); match(')');
          const bodyT = peek().val==='{' ? readBalanced('{','}') : (() => { const sb=pos; skipStmt(); return toksIn.slice(sb,pos); })();
          if (initT.length) runTokens([...initT, {kind:'punct',val:';'}, {kind:'eof',val:''}], loopEnv);
          let completed = false;
          for (let it = 0; it < MAX_BAZIS_LOOP_ITERS; it++) {
            step();
            if (condT.length && !runTokens([{kind:'ident',val:'return'}, ...condT, {kind:'punct',val:';'}, {kind:'eof',val:''}], loopEnv)) { completed = true; break; }
            runTokens([...bodyT, {kind:'eof',val:''}], loopEnv);
            if (stepT.length) runTokens([...stepT, {kind:'punct',val:';'}, {kind:'eof',val:''}], loopEnv);
          }
          if (!completed) {
            throw new Error(`Bazis script loop exceeded iteration limit (${MAX_BAZIS_LOOP_ITERS}).`);
          }
          return;
        }
      }
      evalExpr(); match(';');
    });
    while (peek().kind !== 'eof' && !hasRet) { step(); execStmt(); }
    return retVal;
  });

  runTokens(toks, rootEnv);
  if (rawPanels.length === 0) throw new Error('Bazis script executed with zero panels.');
  const cutMap = new Map<string, CutlistRow>();
  if (cutlistRows) for (const r of cutlistRows) cutMap.set(r.name.trim().toLowerCase(), r);

  const panels: FurniturePanelSummary[] = rawPanels.map((p) => {
    const name = String(getProp(p.obj, 'Name') || p.id);
    let material = String(getProp(p.obj, 'MaterialName') || p.material);
    let thicknessMm = Number(getProp(p.obj, 'Thickness')) || p.thickness;
    const dx = Math.abs(p.x2 - p.x1), dy = Math.abs(p.y2 - p.y1), dz = Math.abs(p.z2 - p.z1);
    let lenMm = p.orientation === 'vertical' ? dy : dx;
    let widMm = p.orientation === 'vertical' ? dz : (p.orientation === 'horizontal' ? dz : dy);
    if (lenMm < widMm) [lenMm, widMm] = [widMm, lenMm];
    let edgeSpec = p.butts.length > 0 ? p.butts.join(', ') : '';
    let edgeSides = p.butts.length;
    let note = '';
    const row = cutMap.get(name.trim().toLowerCase());
    if (row) {
      if (row.decor) material = row.decor;
      if (row.thicknessMm > 0) thicknessMm = row.thicknessMm;
      if (row.edgeBanding) { edgeSpec = row.edgeBanding; edgeSides = inferEdgeSides(edgeSpec); }
      note = row.note;
    }
    const style = guessDecorStyle(material);
    return {
      id: p.id, name, block: p.block || undefined, orientation: p.orientation,
      minMm: [round2(p.x1), round2(-p.z2), round2(p.y1)],
      maxMm: [round2(p.x2), round2(-p.z1), round2(p.y2)],
      lengthMm: round2(lenMm), widthMm: round2(widMm), thicknessMm: round2(thicknessMm),
      material, color: style.color, grain: inferGrain(material) || undefined,
      edgeBanding: edgeSpec || undefined, edgeSides: edgeSides || undefined,
      edgeLengthM: computeEdgeLengthM(lenMm, widMm, edgeSides) || undefined,
      areaM2: round3((lenMm * widMm) / 1_000_000), note: note || undefined,
    };
  });
  const hwList: HardwareSummary[] = Array.from(hardware.entries()).sort((a, b) => a[0].localeCompare(b[0])).map(([name, count]) => ({ name, count }));
  return aggregateFurniture('bazis-script', projectName, defaultThickness, companionCutlistName, blockOrder, hwList, panels);
}

export function layoutFlatPanels(panels: FurniturePanelSummary[]): void {
  const gap = 30, maxRowW = 2400;
  let curX = 0, curY = 0, rowDepth = 0, lastMat = '';
  for (const p of panels) {
    if (lastMat && p.material !== lastMat) { curX = 0; curY += rowDepth + gap * 2.5; rowDepth = 0; }
    if (curX > 0 && curX + p.lengthMm > maxRowW) { curX = 0; curY += rowDepth + gap; rowDepth = 0; }
    p.minMm = [round2(curX), round2(curY), 0];
    p.maxMm = [round2(curX + p.lengthMm), round2(curY + p.widthMm), round2(p.thicknessMm)];
    curX += p.lengthMm + gap;
    if (p.widthMm > rowDepth) rowDepth = p.widthMm;
    lastMat = p.material || '';
  }
}

export function aggregateFurniture(
  source: 'bazis-script' | 'bazis-xml' | 'cutlist-csv',
  projectName: string, defaultThicknessMm: number, companionCutlist: string | undefined,
  blocks: string[], hardware: HardwareSummary[], panels: FurniturePanelSummary[],
): { furniture: FurnitureMetadata; materials: MaterialSummary[] } {
  if (utf8ByteLength(projectName) > MAX_BAZIS_FIELD_BYTES) throw new Error(`Project name exceeds ${MAX_BAZIS_FIELD_BYTES}-byte limit.`);
  if (blocks.length > MAX_BAZIS_BLOCKS) throw new Error(`Furniture model exceeds maximum block count (${MAX_BAZIS_BLOCKS}).`);
  if (hardware.length > MAX_BAZIS_HARDWARE) throw new Error(`Furniture model exceeds maximum hardware entries (${MAX_BAZIS_HARDWARE}).`);
  let totalAreaM2 = 0, totalEdgeBandingM = 0;
  let expandedBytes = 0;
  const matMap = new Map<string, MaterialSummary>();
  const edgeMap = new Map<string, EdgeBandingSummary>();
  for (const p of panels) {
    validateBazisPanelStrings(p.name, p.block || '', p.material || '', p.edgeBanding || '', p.note || '');
    expandedBytes += utf8ByteLength(p.id) + utf8ByteLength(p.name) + utf8ByteLength(p.block || '') + utf8ByteLength(p.material || '') + utf8ByteLength(p.edgeBanding || '') + utf8ByteLength(p.note || '');
    if (expandedBytes > MAX_BAZIS_EXPANDED_BYTES) {
      throw new Error(`Furniture model exceeds expanded metadata budget (${MAX_BAZIS_EXPANDED_BYTES >> 10} KiB).`);
    }
    totalAreaM2 += p.areaM2; totalEdgeBandingM += p.edgeLengthM || 0;
    const mName = p.material || ('ЛДСП ' + p.thicknessMm + ' мм');
    const mKey = mName + '|' + p.thicknessMm;
    let m = matMap.get(mKey);
    if (!m) {
      if (matMap.size >= MAX_BAZIS_MATERIALS) throw new Error(`Furniture model exceeds maximum distinct material count (${MAX_BAZIS_MATERIALS}).`);
      const s = guessDecorStyle(mName);
      m = { name: mName, color: s.color, partCount: 0, areaM2: 0, thicknessMm: p.thicknessMm, textured: s.wood };
      matMap.set(mKey, m);
    }
    m.partCount = (m.partCount || 0) + 1; m.areaM2 = round3((m.areaM2 || 0) + p.areaM2);
    if (p.edgeBanding && p.edgeLengthM) {
      let e = edgeMap.get(p.edgeBanding);
      if (!e) {
        if (edgeMap.size >= MAX_BAZIS_EDGE_BANDINGS) throw new Error(`Furniture model exceeds maximum edge-banding variants (${MAX_BAZIS_EDGE_BANDINGS}).`);
        e = { spec: p.edgeBanding, totalMeters: 0, panelCount: 0 };
        edgeMap.set(p.edgeBanding, e);
      }
      e.totalMeters = round2(e.totalMeters + p.edgeLengthM); e.panelCount++;
    }
  }
  return {
    furniture: {
      source, projectName: projectName || undefined, defaultThicknessMm, panelCount: panels.length,
      totalAreaM2: round3(totalAreaM2), estimatedSheets: round2((totalAreaM2 * 1.15) / STANDARD_SHEET_AREA_M2),
      sheetFormatMm: '2800×2070', totalEdgeBandingM: round2(totalEdgeBandingM), companionCutlist,
      blocks: blocks.length ? blocks : undefined, edgeBandings: edgeMap.size ? Array.from(edgeMap.values()) : undefined,
      hardware: hardware.length ? hardware : undefined, panels,
    },
    materials: Array.from(matMap.values()),
  };
}

export function buildFurnitureFromCSV(raw: string, fileName: string): { furniture: FurnitureMetadata; materials: MaterialSummary[] } {
  const rows = parseFurnitureCSVText(raw);
  const panels: FurniturePanelSummary[] = []; const blocks: string[] = []; const seenBlocks = new Set<string>();
  let defaultThick = 16;
  for (const r of rows) {
    if (defaultThick === 16 && r.thicknessMm > 0) defaultThick = r.thicknessMm;
    const mat = r.decor || ('ЛДСП ' + r.thicknessMm + ' мм');
    if (!seenBlocks.has(mat)) { seenBlocks.add(mat); blocks.push(mat); }
    const style = guessDecorStyle(mat), sides = inferEdgeSides(r.edgeBanding);
    const lenMm = Math.max(r.dimA, r.dimB), widMm = Math.min(r.dimA, r.dimB);
    if (panels.length + r.qty > MAX_BAZIS_PANELS) {
      throw new Error(`Cutlist CSV exceeds maximum expanded panel limit (${MAX_BAZIS_PANELS}).`);
    }
    for (let i = 0; i < r.qty; i++) panels.push({
      id: 'panel-' + (panels.length + 1), name: r.name, block: mat, orientation: 'horizontal',
      minMm: [0,0,0], maxMm: [lenMm, widMm, r.thicknessMm], lengthMm: round2(lenMm), widthMm: round2(widMm), thicknessMm: round2(r.thicknessMm),
      material: mat, color: style.color, grain: inferGrain(mat) || undefined, edgeBanding: r.edgeBanding || undefined,
      edgeSides: sides || undefined, edgeLengthM: computeEdgeLengthM(lenMm, widMm, sides) || undefined,
      areaM2: round3((lenMm * widMm) / 1_000_000), note: r.note || undefined,
    });
  }
  layoutFlatPanels(panels);
  return aggregateFurniture('cutlist-csv', fileName.replace(/\.[^.]+$/, ''), defaultThick, undefined, blocks, [], panels);
}

export function exportFurnitureCutlistCSV(furniture: FurnitureMetadata): string {
  const header = 'Деталь;Блок;А мм;Б мм;Толщина мм;Декор;Кромление;Кромка п.м.;Площадь м2;Примечание';
  const lines = [header];
  const esc = (s?: string) => {
    let v = s ?? '';
    if (/^(?:[\t\r\n ]*[=+\-@]|[\t\r])/.test(v)) {
      v = '\'' + v;
    }
    if (/[;"\r\n]/.test(v)) {
      return '"' + v.replace(/"/g, '""') + '"';
    }
    return v;
  };
  for (const p of furniture.panels) {
    lines.push([esc(p.name), esc(p.block), p.lengthMm, p.widthMm, p.thicknessMm, esc(p.material), esc(p.edgeBanding), p.edgeLengthM ?? 0, p.areaM2, esc(p.note)].join(';'));
  }
  return '\uFEFF' + lines.join('\r\n');
}

