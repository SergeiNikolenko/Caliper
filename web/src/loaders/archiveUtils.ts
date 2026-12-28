import * as THREE from 'three';
import { Unzip, UnzipInflate, UnzipPassThrough } from 'fflate';

const MAX_ZIP_ENTRIES = 1024;
const MAX_ZIP_SINGLE_BYTES = 64 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 128 * 1024 * 1024;

export function joinChunks(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const joined = new Uint8Array(totalBytes);
  let off = 0;
  for (const c of chunks) {
    joined.set(c, off);
    off += c.byteLength;
  }
  return joined;
}

export function isZipBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05);
}

export function unzipBounded(bytes: Uint8Array, label: string): Record<string, Uint8Array> {
  const out: Record<string, Uint8Array> = {};
  let entryCount = 0;
  let totalSize = 0;
  let abortErr: Error | null = null;
  const uz = new Unzip();
  uz.register(UnzipInflate);
  uz.register(UnzipPassThrough);
  uz.onfile = (file) => {
    if (abortErr) return;
    entryCount++;
    if (entryCount > MAX_ZIP_ENTRIES) {
      abortErr = new Error(`${label} archive exceeds maximum entry count (${MAX_ZIP_ENTRIES}).`);
      return;
    }
    const declaredUncomp = file.originalSize ?? 0;
    const declaredComp = file.size ?? 0;
    if (declaredUncomp > MAX_ZIP_SINGLE_BYTES || declaredComp > MAX_ZIP_SINGLE_BYTES || totalSize + declaredUncomp > MAX_ZIP_TOTAL_BYTES) {
      abortErr = new Error(`${label} archive exceeds decompressed size budget.`);
      return;
    }
    const chunks: Uint8Array[] = [];
    let entryBytes = 0;
    file.ondata = (err, data, final) => {
      if (abortErr) return;
      if (err) {
        abortErr = err instanceof Error ? err : new Error(String(err));
        return;
      }
      if (data && data.byteLength > 0) {
        entryBytes += data.byteLength;
        totalSize += data.byteLength;
        if (entryBytes > MAX_ZIP_SINGLE_BYTES || totalSize > MAX_ZIP_TOTAL_BYTES) {
          abortErr = new Error(`${label} archive exceeds decompressed size budget.`);
          return;
        }
        chunks.push(data);
      }
      if (final) {
        out[file.name] = joinChunks(chunks, entryBytes);
      }
    };
    file.start();
  };
  const CHUNK = 32 * 1024;
  for (let off = 0; off < bytes.byteLength; off += CHUNK) {
    const end = Math.min(off + CHUNK, bytes.byteLength);
    uz.push(bytes.subarray(off, end), end >= bytes.byteLength);
    if (abortErr) throw abortErr;
  }
  if (abortErr) throw abortErr;
  return out;
}

export function normalizeRelativePath(baseDir: string, rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(trimmed) || trimmed.startsWith('//') || trimmed.startsWith('/')) {
    return null;
  }
  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    return null;
  }
  const combined = baseDir ? `${baseDir}/${decoded}` : decoded;
  const stack: string[] = [];
  for (const part of combined.replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.length > 0 ? stack.join('/') : null;
}

export function attachNamedPart(
  parent: THREE.Object3D,
  partObjects: Map<string, THREE.Object3D>,
  obj: THREE.Object3D,
  partId: string,
  name: string,
): void {
  obj.name = name;
  obj.userData.partId = partId;
  obj.userData.partName = name;
  parent.add(obj);
  partObjects.set(partId, obj);
}
