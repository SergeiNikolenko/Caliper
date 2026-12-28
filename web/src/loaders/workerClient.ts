import ParseWorker from './parseWorker?worker&inline';
import { parseSTLPositions } from './stlParser';
import { parse3MFData, type Parsed3MFData } from './threeMfParser';
import { extractGcodeFrom3MF, parseGcodeToolpath } from './gcodeParser';
import { evaluateBazisScript, type CutlistRow } from './bazisCore';
import type { FilamentInfo, FurnitureMetadata, GcodeToolpathData, MaterialSummary } from '../types';

const WORKER_TIMEOUT_MS = 45_000;
const BAZIS_WORKER_TIMEOUT_MS = 15_000;
const INLINE_STL_MAX_BYTES = 2 * 1024 * 1024;

let warmWorker: Worker | null = null;
let warmWorkerBusy = false;

function acquireWorker(): { worker: Worker; shared: boolean } {
  if (!warmWorkerBusy) {
    if (!warmWorker) warmWorker = new ParseWorker();
    warmWorkerBusy = true;
    return { worker: warmWorker, shared: true };
  }
  return { worker: new ParseWorker(), shared: false };
}

function runParseWorker<T>(
  payload: {
    kind: 'stl' | '3mf' | 'gcode' | '3mf-gcode' | 'bazis-script';
    unitScale?: number;
    entryPath?: string;
    filaments?: FilamentInfo[];
    sourceText?: string;
    cutlistRows?: CutlistRow[];
    companionCutlistName?: string;
  },
  bytes: Uint8Array | null,
  signal?: AbortSignal,
  timeoutMs = WORKER_TIMEOUT_MS,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(new DOMException('Model load aborted.', 'AbortError'));
  return new Promise<T>((resolve, reject) => {
    const { worker, shared } = acquireWorker();
    let settled = false;
    const cleanup = (terminate: boolean) => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      worker.onmessage = null;
      worker.onerror = null;
      if (terminate || !shared) {
        worker.terminate();
        if (shared) {
          warmWorker = null;
          warmWorkerBusy = false;
        }
      } else {
        warmWorkerBusy = false;
      }
    };
    const finishErr = (err: Error) => { if (settled) return; settled = true; cleanup(true); reject(err); };
    const onAbort = () => finishErr(new DOMException('Model load aborted.', 'AbortError'));
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => finishErr(new Error('Model parsing timed out after ' + (timeoutMs / 1000) + 's.')), timeoutMs);
    worker.onmessage = (ev: MessageEvent<{
      ok: boolean;
      error?: string;
      positions?: ArrayBuffer;
      parsed?: Parsed3MFData;
      gcode?: GcodeToolpathData;
      bazis?: { furniture: FurnitureMetadata; materials: MaterialSummary[] };
    }>) => {
      if (settled) return; settled = true; cleanup(false);
      if (!ev.data?.ok) { reject(new Error(ev.data?.error || 'Model parsing failed.')); return; }
      if (payload.kind === 'stl') resolve(new Float32Array(ev.data.positions!) as unknown as T);
      else if (payload.kind === 'gcode' || payload.kind === '3mf-gcode') resolve(ev.data.gcode as unknown as T);
      else if (payload.kind === 'bazis-script') resolve(ev.data.bazis as unknown as T);
      else resolve(ev.data.parsed as unknown as T);
    };
    worker.onerror = (ev) => finishErr(new Error(ev.message || 'Parser worker failed.'));
    if (bytes) {
      const copy = bytes.slice().buffer;
      worker.postMessage({ ...payload, bytes: copy }, [copy]);
    } else {
      worker.postMessage(payload);
    }
  });
}

export async function parseSTLAsync(bytes: Uint8Array, unitScale: number, signal?: AbortSignal): Promise<Float32Array> {
  if (signal?.aborted) throw new DOMException('Model load aborted.', 'AbortError');
  if (bytes.byteLength <= INLINE_STL_MAX_BYTES) return parseSTLPositions(bytes, unitScale);
  if (typeof Worker !== 'undefined') return runParseWorker<Float32Array>({ kind: 'stl', unitScale }, bytes, signal);
  return parseSTLPositions(bytes, unitScale);
}

export async function parse3MFAsync(bytes: Uint8Array, signal?: AbortSignal): Promise<Parsed3MFData> {
  if (signal?.aborted) throw new DOMException('Model load aborted.', 'AbortError');
  if (typeof Worker !== 'undefined') return runParseWorker<Parsed3MFData>({ kind: '3mf' }, bytes, signal);
  return parse3MFData(bytes);
}

export async function parseGcodeAsync(bytes: Uint8Array, filaments?: FilamentInfo[], signal?: AbortSignal): Promise<GcodeToolpathData> {
  if (signal?.aborted) throw new DOMException('Model load aborted.', 'AbortError');
  if (typeof Worker !== 'undefined') return runParseWorker<GcodeToolpathData>({ kind: 'gcode', filaments }, bytes, signal);
  return parseGcodeToolpath(bytes, filaments);
}

export async function parse3MFGcodeAsync(bytes: Uint8Array, entryPath: string, filaments?: FilamentInfo[], signal?: AbortSignal): Promise<GcodeToolpathData> {
  if (signal?.aborted) throw new DOMException('Model load aborted.', 'AbortError');
  if (typeof Worker !== 'undefined') return runParseWorker<GcodeToolpathData>({ kind: '3mf-gcode', entryPath, filaments }, bytes, signal);
  return parseGcodeToolpath(extractGcodeFrom3MF(bytes, entryPath), filaments);
}

export async function evaluateBazisScriptAsync(
  sourceText: string,
  cutlistRows?: CutlistRow[],
  companionCutlistName?: string,
  signal?: AbortSignal,
): Promise<{ furniture: FurnitureMetadata; materials: MaterialSummary[] }> {
  if (signal?.aborted) throw new DOMException('Model load aborted.', 'AbortError');
  if (typeof Worker !== 'undefined') {
    return runParseWorker<{ furniture: FurnitureMetadata; materials: MaterialSummary[] }>(
      { kind: 'bazis-script', sourceText, cutlistRows, companionCutlistName },
      null,
      signal,
      BAZIS_WORKER_TIMEOUT_MS,
    );
  }
  return evaluateBazisScript(sourceText, cutlistRows, companionCutlistName);
}
