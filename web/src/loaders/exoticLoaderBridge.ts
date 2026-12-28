import * as THREE from 'three';
import type { StepAssetLoader } from './stepLoader';

export type ExoticLoadersModule = typeof import('./exoticLoadersEntry');

interface CaliperGlobal extends Record<string, unknown> {
  __CALIPER_THREE__?: typeof THREE;
  __CaliperExoticLoaders?: ExoticLoadersModule;
}

let cachedPromise: Promise<ExoticLoadersModule> | null = null;

function loadScriptBlob(bytes: Uint8Array): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const url = URL.createObjectURL(new Blob([copy as BlobPart], { type: 'text/javascript' }));
    const el = document.createElement('script');
    el.src = url;
    el.async = true;
    el.onload = () => {
      URL.revokeObjectURL(url);
      el.remove();
      resolve();
    };
    el.onerror = () => {
      URL.revokeObjectURL(url);
      el.remove();
      reject(new Error('Could not load format loader bundle.'));
    };
    document.head.appendChild(el);
  });
}

export function loadExoticLoaders(assetLoader?: StepAssetLoader, signal?: AbortSignal): Promise<ExoticLoadersModule> {
  const g = globalThis as unknown as CaliperGlobal;
  if (g.__CaliperExoticLoaders) return Promise.resolve(g.__CaliperExoticLoaders);
  if (cachedPromise) return cachedPromise;
  const task = (async (): Promise<ExoticLoadersModule> => {
    if (!assetLoader) {
      throw new Error('CAD WASM asset transport is unavailable.');
    }
    assetLoader.onProgress?.('Loading format decoder…');
    const jsBytes = await assetLoader.readAsset('wasm/exotic-loaders.js', signal);
    if (signal?.aborted) throw new DOMException('Model load aborted.', 'AbortError');
    g.__CALIPER_THREE__ = THREE;
    await loadScriptBlob(jsBytes);
    if (!g.__CaliperExoticLoaders) {
      throw new Error('Could not initialize format loader bundle.');
    }
    return g.__CaliperExoticLoaders;
  })().catch((err) => {
    cachedPromise = null;
    throw err;
  });
  cachedPromise = task;
  return task;
}
