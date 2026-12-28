export const MAX_STL_TRIANGLES = 10_000_000;

export function assertFiniteXYZ(x: number, y: number, z: number, label: string): void {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    throw new Error(`${label} contains non-finite vertex coordinates.`);
  }
}

export function parseSTLPositions(bytes: Uint8Array, unitScale: number): Float32Array {
  if (bytes.byteLength < 15) {
    throw new Error('STL file is too short.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength >= 84) {
    const triCount = view.getUint32(80, true);
    const expected = 84 + triCount * 50;
    if (expected === bytes.byteLength) {
      if (triCount === 0) throw new Error('STL contains no triangles.');
      if (triCount > MAX_STL_TRIANGLES) {
        throw new Error(`STL triangle count ${triCount} exceeds limit ${MAX_STL_TRIANGLES}.`);
      }
      const out = new Float32Array(triCount * 9);
      let off = 84;
      let w = 0;
      for (let i = 0; i < triCount; i++) {
        for (let v = 0; v < 3; v++) {
          const base = off + 12 + v * 12;
          const x = view.getFloat32(base, true) * unitScale;
          const y = view.getFloat32(base + 4, true) * unitScale;
          const z = view.getFloat32(base + 8, true) * unitScale;
          assertFiniteXYZ(x, y, z, 'STL');
          out[w++] = x;
          out[w++] = y;
          out[w++] = z;
        }
        off += 50;
      }
      return out;
    }
  }

  const text = new TextDecoder().decode(bytes);
  const coords: number[] = [];
  const lines = text.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line.startsWith('vertex')) continue;
    const fields = line.split(/\s+/);
    if (fields.length < 4) continue;
    const x = parseFloat(fields[1]) * unitScale;
    const y = parseFloat(fields[2]) * unitScale;
    const z = parseFloat(fields[3]) * unitScale;
    assertFiniteXYZ(x, y, z, 'ASCII STL');
    coords.push(x, y, z);
    if (coords.length / 9 > MAX_STL_TRIANGLES) {
      throw new Error(`STL triangle count exceeds limit ${MAX_STL_TRIANGLES}.`);
    }
  }
  const usable = Math.floor(coords.length / 9) * 9;
  if (usable === 0) throw new Error('STL contains no valid triangles.');
  return new Float32Array(coords.slice(0, usable));
}
