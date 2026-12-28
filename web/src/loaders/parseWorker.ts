import { parse3MFData } from './threeMfParser';
import { parseSTLPositions } from './stlParser';
import { extractGcodeFrom3MF, parseGcodeToolpath } from './gcodeParser';
import { evaluateBazisScript, type CutlistRow } from './bazisCore';
import type { FilamentInfo } from '../types';

interface WorkerRequest {
  kind: 'stl' | '3mf' | 'gcode' | '3mf-gcode' | 'bazis-script';
  bytes?: ArrayBuffer;
  unitScale?: number;
  entryPath?: string;
  filaments?: FilamentInfo[];
  sourceText?: string;
  cutlistRows?: CutlistRow[];
  companionCutlistName?: string;
}

self.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  try {
    const req = ev.data;
    if (req.kind === 'bazis-script') {
      const bazis = evaluateBazisScript(req.sourceText || '', req.cutlistRows, req.companionCutlistName);
      (self as unknown as Worker).postMessage({ ok: true, kind: 'bazis-script', bazis });
      return;
    }
    const bytes = new Uint8Array(req.bytes!);
    if (req.kind === 'stl') {
      const positions = parseSTLPositions(bytes, req.unitScale ?? 1);
      (self as unknown as Worker).postMessage(
        { ok: true, kind: 'stl', positions: positions.buffer },
        [positions.buffer],
      );
      return;
    }
    if (req.kind === 'gcode' || req.kind === '3mf-gcode') {
      const gcBytes = req.kind === '3mf-gcode'
        ? extractGcodeFrom3MF(bytes, req.entryPath || 'Metadata/plate_1.gcode')
        : bytes;
      const gcode = parseGcodeToolpath(gcBytes, req.filaments);
      const transfer: Transferable[] = [
        gcode.extrudePositions.buffer,
        gcode.extrusionSizes.buffer,
        gcode.extrudeFeatureColors.buffer,
        gcode.extrudeFilamentColors.buffer,
        gcode.travelPositions.buffer,
      ];
      (self as unknown as Worker).postMessage({ ok: true, kind: req.kind, gcode }, transfer);
      return;
    }
    const parsed = parse3MFData(bytes);
    const transfer: Transferable[] = [];
    for (const part of parsed.parts) {
      for (const m of part.meshes) transfer.push(m.positions.buffer);
    }
    (self as unknown as Worker).postMessage({ ok: true, kind: '3mf', parsed }, transfer);
  } catch (err) {
    (self as unknown as Worker).postMessage({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
