import * as THREE from 'three';
import type { StepQuality } from '../types';

export interface StepAssetLoader {
  readAsset: (assetPath: string, signal?: AbortSignal) => Promise<Uint8Array>;
  evictAsset?: (assetPath: string) => void;
  onProgress?: (msg: string) => void;
}

interface OcctMeshResult {
  name?: string;
  color?: [number, number, number];
  attributes: {
    position: { array: number[] };
    normal?: { array: number[] };
  };
  index?: { array: number[] };
  brep_faces?: Array<{ first: number; last: number; color?: [number, number, number] }>;
}

interface OcctImportResult {
  success: boolean;
  meshes: OcctMeshResult[];
}

const STEP_TIMEOUT_MS = 30_000;

let cachedWorkerUrl: string | null = null;
let cachedWasmBytes: Uint8Array | null = null;

const DEFLECTION_BY_QUALITY: Record<StepQuality, { linearDeflection: number; angularDeflection: number }> = {
  draft: { linearDeflection: 0.4, angularDeflection: 0.6 },
  standard: { linearDeflection: 0.12, angularDeflection: 0.35 },
  high: { linearDeflection: 0.03, angularDeflection: 0.15 },
};

const WORKER_HARNESS = `
self.onmessage = async (ev) => {
  try {
    const { fileBytes, format, params, wasmBytes } = ev.data;
    const occt = await self.occtimportjs({ wasmBinary: new Uint8Array(wasmBytes) });
    const input = new Uint8Array(fileBytes);
    const result = format === "iges"
      ? occt.ReadIgesFile(input, params)
      : format === "brep"
        ? occt.ReadBrepFile(input, params)
        : occt.ReadStepFile(input, params);
    self.postMessage({ ok: true, result });
  } catch (err) {
    self.postMessage({ ok: false, error: err && err.message ? err.message : String(err) });
  }
};
`;

export function disposeStepRuntime(): void {
  if (cachedWorkerUrl) {
    URL.revokeObjectURL(cachedWorkerUrl);
    cachedWorkerUrl = null;
  }
  cachedWasmBytes = null;
}

async function ensureOcctRuntime(loader: StepAssetLoader, signal?: AbortSignal): Promise<{ workerUrl: string; wasmBytes: Uint8Array }> {
  if (signal?.aborted) throw new DOMException('CAD load aborted.', 'AbortError');
  if (cachedWorkerUrl && cachedWasmBytes) {
    return { workerUrl: cachedWorkerUrl, wasmBytes: cachedWasmBytes };
  }
  loader.onProgress?.('Loading CAD kernel…');
  const [jsBytes, wasmBytes] = await Promise.all([
    loader.readAsset('wasm/occt-import-js.js'),
    loader.readAsset('wasm/occt-import-js.wasm'),
  ]);
  if (signal?.aborted) throw new DOMException('CAD load aborted.', 'AbortError');
  cachedWorkerUrl = URL.createObjectURL(new Blob([jsBytes as BlobPart, '\n', WORKER_HARNESS], { type: 'text/javascript' }));
  cachedWasmBytes = wasmBytes;
  return { workerUrl: cachedWorkerUrl, wasmBytes };
}

async function runOcctWorker(
  fileBytes: Uint8Array,
  format: 'step' | 'iges' | 'brep',
  quality: StepQuality,
  workerUrl: string,
  wasmBytes: Uint8Array,
  signal?: AbortSignal,
): Promise<OcctImportResult> {
  if (signal?.aborted) throw new DOMException('CAD tessellation aborted.', 'AbortError');
  return new Promise<OcctImportResult>((resolve, reject) => {
    const worker = new Worker(workerUrl);
    let settled = false;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      worker.terminate();
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAbort = () => fail(new DOMException('CAD tessellation aborted.', 'AbortError'));
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      fail(new Error(`CAD tessellation timed out after ${STEP_TIMEOUT_MS / 1000}s.`));
    }, STEP_TIMEOUT_MS);

    worker.onmessage = (ev) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!ev.data?.ok) {
        reject(new Error(ev.data?.error || 'STEP tessellation failed.'));
        return;
      }
      resolve(ev.data.result as OcctImportResult);
    };
    worker.onerror = (ev) => {
      fail(new Error(ev.message || 'CAD worker error.'));
    };
    const fileCopy = fileBytes.slice().buffer;
    const wasmCopy = wasmBytes.slice().buffer;
    worker.postMessage(
      {
        fileBytes: fileCopy,
        format,
        params: { linearUnit: 'millimeter', ...DEFLECTION_BY_QUALITY[quality] },
        wasmBytes: wasmCopy,
      },
      [fileCopy, wasmCopy],
    );
  });
}

export async function parseCADFile(
  bytes: Uint8Array,
  format: 'step' | 'iges' | 'brep',
  quality: StepQuality,
  loader: StepAssetLoader,
  signal?: AbortSignal,
): Promise<{ root: THREE.Group; partObjects: Map<string, THREE.Object3D> }> {
  const { workerUrl, wasmBytes } = await ensureOcctRuntime(loader, signal);
  loader.onProgress?.('Tessellating CAD solids…');
  const res = await runOcctWorker(bytes, format, quality, workerUrl, wasmBytes, signal);
  if (signal?.aborted) throw new DOMException('CAD tessellation aborted.', 'AbortError');
  if (!res || !res.success || !Array.isArray(res.meshes) || res.meshes.length === 0) {
    throw new Error('No tessellatable solid bodies found in CAD file.');
  }

  const root = new THREE.Group();
  const partObjects = new Map<string, THREE.Object3D>();

  res.meshes.forEach((m, idx) => {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(m.attributes.position.array, 3));
    if (m.attributes.normal?.array?.length) {
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(m.attributes.normal.array, 3));
    } else {
      geo.computeVertexNormals();
    }
    if (m.index?.array?.length) {
      geo.setIndex(m.index.array);
    }
    const color = m.color
      ? new THREE.Color(m.color[0], m.color[1], m.color[2])
      : new THREE.Color(0x9ea8b8);
    const mat = new THREE.MeshStandardMaterial({
      color,
      roughness: 0.52,
      metalness: 0.12,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geo, mat);
    const partId = `solid-${idx}`;
    const name = (m.name || '').trim() || `Solid ${idx + 1}`;
    mesh.name = name;
    mesh.userData.partId = partId;
    mesh.userData.partName = name;
    mesh.userData.sourceColor = `#${color.getHexString()}`;
    root.add(mesh);
    partObjects.set(partId, mesh);
  });

  return { root, partObjects };
}
