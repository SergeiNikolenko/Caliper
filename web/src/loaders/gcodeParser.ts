import { Unzip, UnzipInflate, UnzipPassThrough } from 'fflate';
import { joinChunks } from './archiveUtils';
import type {
  FilamentInfo,
  GcodeLayerRange,
  GcodeToolpathData,
  PrintMetadata,
} from '../types';

const FEATURE_PALETTE: Array<{ match: RegExp; label: string; color: string }> = [
  { match: /outer\s*wall|external\s*perimeter|wall-outer/i, label: 'Outer wall', color: '#E66C2C' },
  { match: /inner\s*wall|perimeter|wall-inner/i, label: 'Inner wall', color: '#EAB308' },
  { match: /overhang/i, label: 'Overhang wall', color: '#06B6D4' },
  { match: /sparse\s*infill|internal\s*infill|^fill$/i, label: 'Sparse infill', color: '#D64545' },
  { match: /internal\s*solid|solid\s*infill/i, label: 'Solid infill', color: '#8B5CF6' },
  { match: /top\s*(?:surface|solid)/i, label: 'Top surface', color: '#C026D3' },
  { match: /bottom\s*(?:surface|solid)/i, label: 'Bottom surface', color: '#2563EB' },
  { match: /bridge/i, label: 'Bridge', color: '#3B82F6' },
  { match: /support/i, label: 'Support', color: '#10B981' },
  { match: /skirt|brim|raft/i, label: 'Skirt / Brim', color: '#14B8A6' },
  { match: /gap\s*infill|gap\s*fill/i, label: 'Gap infill', color: '#F59E0B' },
  { match: /prime\s*tower|wipe\s*tower/i, label: 'Prime tower', color: '#64748B' },
  { match: /ironing/i, label: 'Ironing', color: '#EC4899' },
];

const DEFAULT_FEATURE = { label: 'Other', color: '#788392' };

const MATERIAL_DENSITY: Record<string, number> = {
  PLA: 1.24, PETG: 1.27, ABS: 1.04, ASA: 1.07, TPU: 1.21, PA: 1.14, 'PA-CF': 1.22,
};

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
function hexToRgb01(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, '').trim();
  const norm = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean.slice(0, 6);
  const n = parseInt(norm, 16);
  if (!Number.isFinite(n)) return [0.70, 0.17, 0.03];
  return [srgbToLinear(((n >> 16) & 255) / 255), srgbToLinear(((n >> 8) & 255) / 255), srgbToLinear((n & 255) / 255)];
}

function classifyFeature(raw: string): { label: string; color: string } {
  const trimmed = raw.trim();
  for (const f of FEATURE_PALETTE) {
    if (f.match.test(trimmed)) return { label: f.label, color: f.color };
  }
  return trimmed ? { label: trimmed, color: DEFAULT_FEATURE.color } : DEFAULT_FEATURE;
}

export function normalizeBedTypeName(raw: string): string {
  const s = raw.replace(/^["']|["']$/g, '').trim();
  switch (s.toLowerCase()) {
    case 'textured_plate':
    case 'textured pei plate':
      return 'Textured PEI Plate';
    case 'hot_plate':
    case 'high temp plate':
    case 'smooth pei plate':
    case 'smooth pei plate / high temp plate':
      return 'Smooth PEI / High Temp Plate';
    case 'cool_plate':
    case 'cool plate':
      return 'Cool Plate';
    case 'eng_plate':
    case 'engineering plate':
      return 'Engineering Plate';
    case 'supertack_plate':
    case 'cool plate supertack':
      return 'Cool Plate SuperTack';
    default:
      return s;
  }
}

function parseDurationComment(raw: string): number {
  const s = raw.trim();
  if (!s) return 0;
  if (/^\d+$/.test(s)) return Number(s);
  let total = 0;
  for (const tok of s.replace(/,/g, ' ').split(/\s+/)) {
    const m = /^(\d+)([dhms])$/i.exec(tok);
    if (!m) continue;
    const val = Number(m[1]);
    const u = m[2].toLowerCase();
    if (u === 'd') total += val * 86400;
    else if (u === 'h') total += val * 3600;
    else if (u === 'm') total += val * 60;
    else if (u === 's') total += val;
  }
  return total;
}

function splitList(raw: string): string[] {
  const sep = raw.includes(';') && !raw.includes(',') ? ';' : ',';
  return raw.split(sep).map((p) => p.replace(/^["']|["']$/g, '').trim()).filter(Boolean);
}

function parseNums(raw: string): number[] {
  return splitList(raw).map((v) => Number(v.replace(/%$/, ''))).filter((v) => Number.isFinite(v));
}

export const MAX_BED_EXTENT_MM = 2000;

export function parsePrintableAreaList(entries: string[]): [number, number] | null {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let n = 0;
  for (const e of entries) {
    const parts = e.toLowerCase().split('x');
    if (parts.length !== 2) continue;
    const x = Number(parts[0].trim());
    const y = Number(parts[1].trim());
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    n++;
  }
  if (n < 2 || maxX <= minX || maxY <= minY) return null;
  const dx = Math.round((maxX - minX) * 100) / 100;
  const dy = Math.round((maxY - minY) * 100) / 100;
  if (dx <= 0 || dy <= 0 || dx > MAX_BED_EXTENT_MM || dy > MAX_BED_EXTENT_MM) return null;
  return [dx, dy];
}

class FloatGrow {
  buf: Float32Array;
  len = 0;
  constructor(initial = 65536) { this.buf = new Float32Array(initial); }
  push2(a: number, b: number): void {
    this.reserve(2);
    this.buf[this.len++] = a;
    this.buf[this.len++] = b;
  }
  private reserve(size: number): void {
    if (this.len + size <= this.buf.length) return;
    const next = new Float32Array(this.buf.length * 2);
    next.set(this.buf);
    this.buf = next;
  }
  push6(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.reserve(6);
    const i = this.len;
    this.buf[i] = a; this.buf[i + 1] = b; this.buf[i + 2] = c;
    this.buf[i + 3] = d; this.buf[i + 4] = e; this.buf[i + 5] = f;
    this.len += 6;
  }
  finish(): Float32Array { return this.buf.subarray(0, this.len); }
}

export function parseGcodeToolpath(bytes: Uint8Array, presetFilaments?: FilamentInfo[]): GcodeToolpathData {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  const lines = text.split(/\r?\n/);
  const meta: PrintMetadata = {};
  const filTypes: string[] = [];
  const filColors: string[] = [];
  const filGrams: number[] = [];
  const filMeters: number[] = [];
  const filCm3: number[] = [];
  const filVendors: string[] = [];
  const filProfiles: string[] = [];
  const filCosts: number[] = [];

  if (presetFilaments && presetFilaments.length > 0) {
    for (const f of presetFilaments) { filTypes.push(f.type); filColors.push(f.color); }
  }

  let curX = 0, curY = 0, curZ = 0, curE = 0;
  let relXYZ = false, relE = false, activeTool = 0;
  let curFeature = classifyFeature('Outer wall');
  let curLayerIdx = -1, lastExtrudeZ = -1, hasExplicitLayers = false;
  let validCommands = 0, totalExtrudeMm = 0;
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

  let lineWidth = 0, firstLineWidth = 0, pathWidth = 0, pathHeight = 0;
  const extrusionSizes = new FloatGrow(65536);
  const extrudePos = new FloatGrow(131072);
  const extrudeFeatCol = new FloatGrow(131072);
  const extrudeFilCol = new FloatGrow(131072);
  const travelPos = new FloatGrow(32768);
  const layers: GcodeLayerRange[] = [];
  const featureStats = new Map<string, { id: number; name: string; color: string; segments: number; extrusionMm: number }>();

  const ensureLayer = (zHint: number) => {
    if (curLayerIdx >= 0) return;
    curLayerIdx = 0;
    layers.push({ layerIndex: 0, zMm: zHint, extrudeVertexStart: 0, extrudeVertexCount: 0, travelVertexStart: 0, travelVertexCount: 0 });
  };

  const startNewLayer = (zHint: number) => {
    if (curLayerIdx >= 0) {
      const prev = layers[curLayerIdx];
      prev.extrudeVertexCount = extrudePos.len / 3 - prev.extrudeVertexStart;
      prev.travelVertexCount = travelPos.len / 3 - prev.travelVertexStart;
      if (prev.extrudeVertexCount === 0 && layers.length === 1) {
        prev.zMm = zHint;
        return;
      }
    }
    curLayerIdx = layers.length;
    layers.push({
      layerIndex: curLayerIdx,
      zMm: zHint,
      extrudeVertexStart: extrudePos.len / 3,
      extrudeVertexCount: 0,
      travelVertexStart: travelPos.len / 3,
      travelVertexCount: 0,
    });
  };

  const getFilRgb = (tool: number): [number, number, number] => hexToRgb01(filColors[tool] || filColors[0] || '#E66C2C');

  const recordExtrudeSeg = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, dE: number) => {
    if (z1 <= 0.001 && x0 < 5 && x1 < 5) return;
    if (!hasExplicitLayers && (curLayerIdx < 0 || z1 > lastExtrudeZ + 0.04)) {
      startNewLayer(z1);
      lastExtrudeZ = z1;
    } else {
      ensureLayer(z1);
      if (layers[curLayerIdx].zMm === 0 && z1 > 0) layers[curLayerIdx].zMm = z1;
    }
    const first = curLayerIdx === 0;
    const width = pathWidth || (first && firstLineWidth) || lineWidth || meta.nozzleDiameterMm || 0.4;
    const dz = z1 - (layers[curLayerIdx - 1]?.zMm ?? 0);
    const height = pathHeight || (first && meta.firstLayerHeightMm) || (dz > 0.005 && dz <= 1.5 ? dz : meta.layerHeightMm) || 0.2;
    extrusionSizes.push2(width > 0 && width <= 10 ? width : 0.4, height > 0 && height <= 5 ? height : 0.2);
    extrudePos.push6(x0, y0, z0, x1, y1, z1);
    const fc = hexToRgb01(curFeature.color);
    extrudeFeatCol.push6(fc[0], fc[1], fc[2], fc[0], fc[1], fc[2]);
    const mc = getFilRgb(activeTool);
    extrudeFilCol.push6(mc[0], mc[1], mc[2], mc[0], mc[1], mc[2]);
    if (x0 < minX) minX = x0; if (x1 < minX) minX = x1;
    if (x0 > maxX) maxX = x0; if (x1 > maxX) maxX = x1;
    if (y0 < minY) minY = y0; if (y1 < minY) minY = y1;
    if (y0 > maxY) maxY = y0; if (y1 > maxY) maxY = y1;
    if (z0 < minZ) minZ = z0; if (z1 < minZ) minZ = z1;
    if (z0 > maxZ) maxZ = z0; if (z1 > maxZ) maxZ = z1;
    totalExtrudeMm += dE;
    let st = featureStats.get(curFeature.label);
    if (!st) {
      st = { id: featureStats.size, name: curFeature.label, color: curFeature.color, segments: 0, extrusionMm: 0 };
      featureStats.set(curFeature.label, st);
    }
    st.segments++;
    st.extrusionMm += dE;
  };

  const MAX_SEGMENTS = 1_500_000;
  const MAX_TRAVEL_SEGMENTS = 350_000;
  let droppedExtrudeSegments = 0;
  let droppedTravelSegments = 0;
  let droppedImplicitLayers = 0;
  const noteDroppedExtrusion = (x0: number, x1: number, z1: number, dE: number) => {
    droppedExtrudeSegments++;
    totalExtrudeMm += dE;
    if (z1 <= 0.001 && x0 < 5 && x1 < 5) return;
    if (!hasExplicitLayers && (curLayerIdx < 0 || z1 > lastExtrudeZ + 0.04)) {
      droppedImplicitLayers++;
      lastExtrudeZ = z1;
    }
  };
  const recordTemperatureCommand = (parts: string[], target: 'nozzle' | 'bed') => {
    validCommands++;
    for (let k = 1; k < parts.length; k++) {
      if (parts[k][0]?.toUpperCase() !== 'S') continue;
      const v = Number(parts[k].slice(1));
      if (!Number.isFinite(v) || v <= 0) continue;
      if (target === 'nozzle') {
        if (!meta.nozzleTempInitialC) meta.nozzleTempInitialC = v;
        if (!meta.nozzleTempC) meta.nozzleTempC = v;
      } else {
        if (!meta.bedTempInitialC) meta.bedTempInitialC = v;
        if (!meta.bedTempC) meta.bedTempC = v;
      }
    }
  };

  for (let li = 0; li < lines.length; li++) {
    let line = lines[li].trim();
    if (!line) continue;
    if (line.startsWith(';')) {
      const c = line.slice(1).trim();
      const low = c.toLowerCase();
      if (c.startsWith('LINE_WIDTH:') || c.startsWith('WIDTH:')) {
        const value = Number(c.slice(c.indexOf(':') + 1));
        pathWidth = value > 0 && value <= 10 ? value : 0;
        continue;
      }
      if (c.startsWith('LAYER_HEIGHT:') || c.startsWith('HEIGHT:')) {
        const value = Number(c.slice(c.indexOf(':') + 1));
        pathHeight = value > 0 && value <= 5 ? value : 0;
        continue;
      }
      if (c.startsWith('FEATURE:')) { curFeature = classifyFeature(c.slice(8)); continue; }
      if (c.startsWith('TYPE:')) { curFeature = classifyFeature(c.slice(5)); continue; }
      if (c.startsWith('CHANGE_LAYER') || c.startsWith('LAYER_CHANGE') || /^LAYER:\s*\d+/i.test(c)) {
        hasExplicitLayers = true; startNewLayer(curZ); continue;
      }
      if (c.startsWith('Z_HEIGHT:')) {
        const z = Number(c.slice(9).trim());
        if (Number.isFinite(z) && z > 0 && curLayerIdx >= 0) layers[curLayerIdx].zMm = z;
        continue;
      }
      if (!meta.slicer && (low.includes('bambustudio') || low.includes('orcaslicer') || low.includes('prusaslicer') || low.includes('cura'))) {
        meta.slicer = c;
      }
      const eq = c.indexOf('=');
      const col = c.indexOf(':');
      let key = '', val = '';
      if (eq > 0 && (col < 0 || eq < col)) { key = c.slice(0, eq).trim().toLowerCase(); val = c.slice(eq + 1).trim(); }
      else if (col > 0) { key = c.slice(0, col).trim().toLowerCase(); val = c.slice(col + 1).trim(); }
      if (!key) continue;
      switch (key) {
        case 'total layer number': case 'layer_count': {
          const n = parseInt(val, 10); if (Number.isFinite(n) && n > 0) meta.layerCount = n; break;
        }
        case 'model printing time': {
          const totalIdx = val.toLowerCase().indexOf('total estimated time:');
          if (totalIdx >= 0) { const sec = parseDurationComment(val.slice(totalIdx + 21)); if (sec > 0) meta.estimatedTimeSec = sec; }
          else if (!meta.estimatedTimeSec) { const sec = parseDurationComment(val.split(';')[0]); if (sec > 0) meta.estimatedTimeSec = sec; }
          break;
        }
        case 'total estimated time': case 'estimated printing time (normal mode)': {
          const sec = parseDurationComment(val); if (sec > 0 && !meta.estimatedTimeSec) meta.estimatedTimeSec = sec; break;
        }
        case 'printer_model': case 'printer_settings_id': if (!meta.printerModel && val) meta.printerModel = val.replace(/^"|"$/g, ''); break;
        case 'curr_bed_type': case 'bed_type': if (val) meta.bedType = normalizeBedTypeName(val); break;
        case 'nozzle_diameter': { const ns = parseNums(val); if (ns[0] > 0) meta.nozzleDiameterMm = ns[0]; break; }
        case 'line_width': case 'extrusion_width': lineWidth = Number(val) || 0; break;
        case 'initial_layer_line_width': case 'first_layer_extrusion_width': firstLineWidth = Number(val) || 0; break;
        case 'layer_height': { const ns = parseNums(val); if (ns[0] > 0) meta.layerHeightMm = ns[0]; break; }
        case 'initial_layer_print_height': case 'first_layer_height': { const ns = parseNums(val); if (ns[0] > 0) meta.firstLayerHeightMm = ns[0]; break; }
        case 'sparse_infill_density': case 'fill_density': if (val) meta.infillDensity = val; break;
        case 'sparse_infill_pattern': case 'fill_pattern': if (val) meta.infillPattern = val; break;
        case 'wall_loops': case 'perimeters': { const n = parseInt(val, 10); if (n > 0) meta.wallLoops = n; break; }
        case 'top_shell_layers': case 'top_solid_layers': { const n = parseInt(val, 10); if (n >= 0) meta.topShellLayers = n; break; }
        case 'bottom_shell_layers': case 'bottom_solid_layers': { const n = parseInt(val, 10); if (n >= 0) meta.bottomShellLayers = n; break; }
        case 'enable_support': case 'support_material': meta.supportEnabled = val === '1' || val.toLowerCase() === 'true'; break;
        case 'support_type': meta.supportType = val; break;
        case 'brim_type': meta.brimType = val; break;
        case 'brim_width': { const ns = parseNums(val); if (ns[0] > 0) meta.brimWidthMm = ns[0]; break; }
        case 'nozzle_temperature': { const ns = parseNums(val); if (ns[0] > 0) meta.nozzleTempC = ns[0]; break; }
        case 'nozzle_temperature_initial_layer': { const ns = parseNums(val); if (ns[0] > 0) meta.nozzleTempInitialC = ns[0]; break; }
        case 'bed_temperature': case 'textured_plate_temp': case 'hot_plate_temp': { const ns = parseNums(val); if (ns[0] > 0 && !meta.bedTempC) meta.bedTempC = ns[0]; break; }
        case 'bed_temperature_initial_layer': case 'textured_plate_temp_initial_layer': case 'hot_plate_temp_initial_layer': { const ns = parseNums(val); if (ns[0] > 0 && !meta.bedTempInitialC) meta.bedTempInitialC = ns[0]; break; }
        case 'filament_type': if (filTypes.length === 0) filTypes.push(...splitList(val)); break;
        case 'filament_colour': case 'extruder_colour': if (filColors.length === 0) filColors.push(...splitList(val)); break;
        case 'filament_vendor': if (filVendors.length === 0) filVendors.push(...splitList(val)); break;
        case 'filament_settings_id': if (filProfiles.length === 0) filProfiles.push(...splitList(val)); break;
        case 'filament_cost': if (filCosts.length === 0) filCosts.push(...parseNums(val)); break;
        case 'filament used [g]': case 'total filament weight [g]': filGrams.push(...parseNums(val)); break;
        case 'filament used [m]': case 'total filament length [m]': filMeters.push(...parseNums(val)); break;
        case 'filament used [mm]': case 'total filament length [mm]': for (const mm of parseNums(val)) filMeters.push(Math.round((mm / 1000) * 100) / 100); break;
        case 'filament used [cm3]': case 'total filament volume [cm3]': case 'total filament volume [cm^3]': filCm3.push(...parseNums(val)); break;
        case 'printable_area': { const bed = parsePrintableAreaList(splitList(val)); if (bed) meta.bedSizeMm = [bed[0], bed[1], meta.bedSizeMm?.[2] ?? 180]; break; }
        case 'printable_height': { const ns = parseNums(val); if (ns[0] > 0 && ns[0] <= MAX_BED_EXTENT_MM) meta.bedSizeMm = [meta.bedSizeMm?.[0] ?? 220, meta.bedSizeMm?.[1] ?? 220, ns[0]]; break; }
      }
      continue;
    }

    const semi = line.indexOf(';');
    if (semi >= 0) line = line.slice(0, semi).trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    const cmd = parts[0].toUpperCase();
    if (/^T\d+$/.test(cmd)) { const idx = parseInt(cmd.slice(1), 10); if (idx >= 0 && idx < 16) activeTool = idx; validCommands++; continue; }
    switch (cmd) {
      case 'G90': relXYZ = false; validCommands++; break;
      case 'G91': relXYZ = true; validCommands++; break;
      case 'M82': relE = false; validCommands++; break;
      case 'M83': relE = true; validCommands++; break;
      case 'G92':
        validCommands++;
        for (let k = 1; k < parts.length; k++) {
          const code = parts[k][0]?.toUpperCase(); const v = Number(parts[k].slice(1)); if (!Number.isFinite(v)) continue;
          if (code === 'E') curE = v; else if (code === 'X') curX = v; else if (code === 'Y') curY = v; else if (code === 'Z') curZ = v;
        }
        break;
      case 'M104': case 'M109':
        recordTemperatureCommand(parts, 'nozzle');
        break;
      case 'M140': case 'M190':
        recordTemperatureCommand(parts, 'bed');
        break;
      case 'G0': case 'G1': case 'G2': case 'G3': {
        validCommands++;
        let nx = curX, ny = curY, nz = curZ, arcI = 0, arcJ = 0, hasXY = false, dE = 0;
        for (let k = 1; k < parts.length; k++) {
          const code = parts[k][0]?.toUpperCase(); const v = Number(parts[k].slice(1)); if (!Number.isFinite(v)) continue;
          if (code === 'X') { nx = relXYZ ? curX + v : v; hasXY = true; }
          else if (code === 'Y') { ny = relXYZ ? curY + v : v; hasXY = true; }
          else if (code === 'Z') { nz = relXYZ ? curZ + v : v; }
          else if (code === 'I') { arcI = v; }
          else if (code === 'J') { arcJ = v; }
          else if (code === 'E') { if (relE) { dE = v; curE += v; } else { dE = v - curE; curE = v; } }
        }
        if (hasXY) {
          if (dE > 0 && (cmd === 'G1' || cmd === 'G2' || cmd === 'G3')) {
            if (extrudePos.len / 6 >= MAX_SEGMENTS) {
              noteDroppedExtrusion(curX, nx, nz, dE);
            } else if ((cmd === 'G2' || cmd === 'G3') && (arcI !== 0 || arcJ !== 0)) {
              const cx = curX + arcI, cy = curY + arcJ, r = Math.hypot(arcI, arcJ);
              if (r > 0.01) {
                const startAng = Math.atan2(curY - cy, curX - cx);
                const endAng = Math.atan2(ny - cy, nx - cx);
                let sweep = endAng - startAng;
                if (cmd === 'G2') { if (sweep >= 0) sweep -= Math.PI * 2; } else { if (sweep <= 0) sweep += Math.PI * 2; }
                const steps = Math.max(2, Math.min(36, Math.ceil((Math.abs(sweep) * r) / 0.9)));
                let px = curX, py = curY, pz = curZ;
                for (let s = 1; s <= steps; s++) {
                  const t = s / steps, ang = startAng + sweep * t;
                  const sx = s === steps ? nx : cx + Math.cos(ang) * r;
                  const sy = s === steps ? ny : cy + Math.sin(ang) * r;
                  const sz = curZ + (nz - curZ) * t;
                  if (extrudePos.len / 6 < MAX_SEGMENTS) {
                    recordExtrudeSeg(px, py, pz, sx, sy, sz, dE / steps);
                  } else {
                    noteDroppedExtrusion(px, sx, sz, dE / steps);
                  }
                  px = sx; py = sy; pz = sz;
                }
              } else { recordExtrudeSeg(curX, curY, curZ, nx, ny, nz, dE); }
            } else { recordExtrudeSeg(curX, curY, curZ, nx, ny, nz, dE); }
          } else if (curLayerIdx >= 0 && curZ > 0.05) {
            if (travelPos.len / 6 < MAX_TRAVEL_SEGMENTS) {
              travelPos.push6(curX, curY, curZ, nx, ny, nz);
            } else {
              droppedTravelSegments++;
            }
          }
        }
        curX = nx; curY = ny; curZ = nz;
        break;
      }
    }
  }

  if (validCommands === 0 || extrudePos.len === 0) {
    throw new Error('G-code contains no printable extrusion moves.');
  }
  if (curLayerIdx >= 0) {
    const last = layers[curLayerIdx];
    last.extrudeVertexCount = extrudePos.len / 3 - last.extrudeVertexStart;
    last.travelVertexCount = travelPos.len / 3 - last.travelVertexStart;
  }
  const nonEmptyLayers = layers.filter((l) => l.extrudeVertexCount > 0);
  nonEmptyLayers.forEach((l, i) => { l.layerIndex = i; });
  const truncatedExtrude = droppedExtrudeSegments > 0;
  const truncatedTravel = droppedTravelSegments > 0;
  const truncated = truncatedExtrude || truncatedTravel;
  const truncatedReason = truncatedExtrude
    ? 'exceeds_extrusion_segment_limit'
    : (truncatedTravel ? 'exceeds_travel_segment_limit' : undefined);
  const observedLayers = layers.length + droppedImplicitLayers;
  meta.layerCount = Math.max(meta.layerCount || 0, observedLayers, nonEmptyLayers.length, 1);
  if (truncated) {
    meta.truncated = true;
    meta.truncatedExtrude = truncatedExtrude;
    meta.truncatedTravel = truncatedTravel;
    meta.truncatedReason = truncatedReason;
    meta.parsedLayerCount = nonEmptyLayers.length;
  }

  const nFil = Math.max(filTypes.length, filColors.length, filGrams.length, filMeters.length, filCm3.length, 1);
  const filaments: FilamentInfo[] = [];
  let sumG = 0, sumM = 0, sumCm3 = 0, sumCost = 0;
  for (let i = 0; i < nFil; i++) {
    const type = filTypes[i] || 'PLA';
    const color = filColors[i] || '#E66C2C';
    let usedG = filGrams[i] || 0;
    let usedM = filMeters[i] || (i === 0 ? Math.round((totalExtrudeMm / 1000) * 100) / 100 : 0);
    let usedCm3 = filCm3[i] || 0;
    if (usedM > 0 && usedCm3 > usedM * 100) usedCm3 = Math.round((usedCm3 / 1000) * 100) / 100;
    if (!usedCm3 && usedM > 0) usedCm3 = Math.round(usedM * 100 * Math.PI * 0.0875 * 0.0875 * 100) / 100;
    const dens = MATERIAL_DENSITY[type.toUpperCase()] ?? 1.24;
    if (!usedG && usedCm3 > 0) usedG = Math.round(usedCm3 * dens * 100) / 100;
    const costPerKg = filCosts[i] || 0;
    const estCost = usedG > 0 && costPerKg > 0 ? Math.round((usedG / 1000) * costPerKg * 100) / 100 : 0;
    filaments.push({
      id: i + 1, type, color,
      vendor: filVendors[i] || undefined,
      profile: filProfiles[i] || undefined,
      costPerKg: costPerKg || undefined,
      usedGrams: usedG || undefined,
      usedMeters: usedM || undefined,
      usedCm3: usedCm3 || undefined,
      estimatedCost: estCost || undefined,
    });
    sumG += usedG; sumM += usedM; sumCm3 += usedCm3; sumCost += estCost;
  }
  meta.filaments = filaments;
  meta.estimatedWeightG = Math.round(sumG * 100) / 100;
  meta.totalFilamentMeters = Math.round(sumM * 100) / 100;
  meta.totalFilamentCm3 = Math.round(sumCm3 * 100) / 100;
  if (sumCost > 0) meta.estimatedCost = Math.round(sumCost * 100) / 100;
  meta.features = Array.from(featureStats.values())
    .sort((a, b) => b.extrusionMm - a.extrusionMm)
    .map((f) => ({ ...f, extrusionMm: Math.round(f.extrusionMm * 10) / 10 }));

  return {
    extrudePositions: extrudePos.finish(),
    extrusionSizes: extrusionSizes.finish(),
    extrudeFeatureColors: extrudeFeatCol.finish(),
    extrudeFilamentColors: extrudeFilCol.finish(),
    travelPositions: travelPos.finish(),
    layers: nonEmptyLayers,
    bboxMin: [minX, minY, minZ],
    bboxMax: [maxX, maxY, maxZ],
    print: meta,
    ...(truncated ? {
      truncated: true,
      truncatedExtrude,
      truncatedTravel,
      truncatedReason,
      droppedExtrudeSegments,
      droppedTravelSegments,
    } : {}),
  };
}

export function extractGcodeFrom3MF(bytes: Uint8Array, entryPath: string): Uint8Array {
  const target = entryPath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  const MAX_BYTES = 48 * 1024 * 1024;
  let result: Uint8Array | null = null;
  let abortErr: Error | null = null;
  const uz = new Unzip();
  uz.register(UnzipInflate);
  uz.register(UnzipPassThrough);
  uz.onfile = (file) => {
    if (abortErr || result) return;
    const norm = file.name.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
    if (norm !== target) return;
    const chunks: Uint8Array[] = [];
    let total = 0;
    file.ondata = (err, data, final) => {
      if (abortErr) return;
      if (err) { abortErr = err instanceof Error ? err : new Error(String(err)); return; }
      if (data && data.byteLength > 0) {
        total += data.byteLength;
        if (total > MAX_BYTES) { abortErr = new Error('Embedded G-code exceeds 48 MiB limit.'); return; }
        chunks.push(data);
      }
      if (final) {
        result = joinChunks(chunks, total);
      }
    };
    file.start();
  };
  uz.push(bytes, true);
  if (abortErr) throw abortErr;
  if (!result) throw new Error('Embedded G-code entry not found.');
  return result;
}
