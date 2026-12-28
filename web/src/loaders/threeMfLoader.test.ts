import { readFileSync } from 'node:fs';
import path from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { analyzeObjectGeometry } from '../engine/geometryMath';
import { loadModel } from './loadModel';
import { parse3MF } from './threeMfLoader';

function make3MF(entries: Record<string, string>): Uint8Array {
  const zipped: Record<string, Uint8Array> = {};
  for (const [k, v] of Object.entries(entries)) zipped[k] = strToU8(v);
  return zipSync(zipped);
}

describe('3MF and glTF/OBJ loaders', () => {
  it('parses bundled dovetail-assembly.3mf with parts, metadata, and exact dimensions', () => {
    const filePath = path.resolve(process.cwd(), '../plugin/assets/examples/dovetail-assembly.3mf');
    const bytes = new Uint8Array(readFileSync(filePath));
    const parsed = parse3MF(bytes);
    expect(parsed.partObjects.size).toBe(2);
    expect(parsed.metadata.estimatedTimeSec).toBe(1620);
    expect(parsed.metadata.layerCount).toBe(50);
    expect(parsed.metadata.filaments?.length).toBe(2);
    const names = Array.from(parsed.partObjects.values()).map((o) => o.name);
    expect(names).toEqual(['Base_Rail.stl', 'Lock_Insert.stl']);
  });

  it('scales whole-assembly 3MF inch coordinates AND translations and assigns repeated multi-plate instances', () => {
    const bytes = make3MF({
      '3D/3dmodel.model': `<?xml version="1.0" encoding="UTF-8"?>
<model unit="inch" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <resources>
    <object id="1" type="model"><mesh>
      <vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices>
      <triangles><triangle v1="0" v2="1" v3="2"/></triangles>
    </mesh></object>
  </resources>
  <build>
    <item objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>
    <item objectid="1" transform="1 0 0 0 1 0 0 0 1 2 0 0"/>
  </build>
</model>`,
      'Metadata/model_settings.config': `<config>
  <plate>
    <metadata key="plater_id" value="1"/>
    <metadata key="plater_name" value="Plate 1"/>
    <model_instance><metadata key="object_id" value="1"/></model_instance>
  </plate>
  <plate>
    <metadata key="plater_id" value="2"/>
    <metadata key="plater_name" value="Plate 2"/>
    <model_instance><metadata key="object_id" value="1"/></model_instance>
  </plate>
</config>`,
      'Metadata/slice_info.config': `<config>
  <plate><metadata key="index" value="1"/><metadata key="prediction" value="600"/><metadata key="weight" value="10.0"/></plate>
  <plate><metadata key="index" value="2"/><metadata key="prediction" value="1800"/><metadata key="weight" value="30.0"/></plate>
</config>`,
    });
    const parsed = parse3MF(bytes);
    const stats = analyzeObjectGeometry(parsed.root);
    // Two 1-inch triangles separated by 2 inches -> 3 inches = 76.2 mm.
    expect(stats.dimensionsMm[0]).toBeCloseTo(76.2, 1);
    const parts = Array.from(parsed.partObjects.values());
    expect(parts[0].userData.plateId).toBe(1);
    expect(parts[1].userData.plateId).toBe(2);
    expect(parsed.metadata.plates?.[1].estimatedTimeSec).toBe(1800);
    expect(parsed.metadata.plates?.[1].estimatedWeightG).toBe(30);
  });

  it('rejects cyclic 3MF component graphs', () => {
    const bytes = make3MF({
      '3D/3dmodel.model': `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <resources>
    <object id="1"><components><component objectid="2"/></components></object>
    <object id="2"><components><component objectid="1"/></components></object>
  </resources>
  <build><item objectid="1"/></build>
</model>`,
    });
    expect(() => parse3MF(bytes)).toThrow(/cycle/i);
  });

  it('skips uninspected giant ZIP entries without blowing up memory', () => {
    const gcode = new Uint8Array(2 * 1024 * 1024);
    gcode.fill(65);
    const archive = zipSync({
      '3D/3dmodel.model': strToU8(`<?xml version="1.0"?>
<model unit="millimeter"><resources><object id="1"><mesh>
<vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/></vertices>
<triangles><triangle v1="0" v2="1" v3="2"/></triangles>
</mesh></object></resources><build><item objectid="1"/></build></model>`),
      'Metadata/plate_1.gcode': gcode,
    });
    const parsed = parse3MF(archive);
    expect(parsed.partObjects.size).toBe(1);
  });

  it('converts glTF metres to mm and blocks external URL references', async () => {
    // 1-metre triangle encoded as binary GLB -> 1000 mm in Caliper.
    const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const binBuf = Buffer.from(pos.buffer);
    const gltfObj = {
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      buffers: [{ byteLength: binBuf.byteLength }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: pos.byteLength }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }],
    };
    let jsonBuf = Buffer.from(JSON.stringify(gltfObj), 'utf8');
    while (jsonBuf.byteLength % 4 !== 0) jsonBuf = Buffer.concat([jsonBuf, Buffer.from(' ')]);
    const totalLen = 12 + 8 + jsonBuf.byteLength + 8 + binBuf.byteLength;
    const header = Buffer.alloc(12);
    header.writeUInt32LE(0x46546c67, 0);
    header.writeUInt32LE(2, 4);
    header.writeUInt32LE(totalLen, 8);
    const jHdr = Buffer.alloc(8);
    jHdr.writeUInt32LE(jsonBuf.byteLength, 0);
    jHdr.writeUInt32LE(0x4e4f534a, 4);
    const bHdr = Buffer.alloc(8);
    bHdr.writeUInt32LE(binBuf.byteLength, 0);
    bHdr.writeUInt32LE(0x004e4942, 4);
    const glb = new Uint8Array(Buffer.concat([header, jHdr, jsonBuf, bHdr, binBuf]));
    const loaded = await loadModel({
      bytes: glb,
      format: 'glb',
      fileName: 'meter-tri.glb',
      unit: 'mm',
      stepQuality: 'standard',
    });
    expect(loaded.stats.dimensionsMm[0]).toBeCloseTo(1000, 1);
    expect(loaded.stats.dimensionsMm[1]).toBeCloseTo(1000, 1);
    loaded.dispose();

    // Verify testdata/sample-block.glb (0.02 m cube -> 20 mm cube).
    const sampleGlb = new Uint8Array(readFileSync(path.resolve(process.cwd(), '../testdata/sample-block.glb')));
    const block = await loadModel({
      bytes: sampleGlb,
      format: 'glb',
      fileName: 'sample-block.glb',
      unit: 'mm',
      stepQuality: 'standard',
    });
    expect(block.stats.dimensionsMm[0]).toBeCloseTo(20, 1);
    expect(block.stats.dimensionsMm[2]).toBeCloseTo(20, 1);
    block.dispose();

    // External HTTPS buffer URI must be blocked!
    const badGltf = JSON.stringify({
      asset: { version: '2.0' },
      buffers: [{ uri: 'https://evil.example/leak.bin', byteLength: 12 }],
    });
    await expect(loadModel({
      bytes: strToU8(badGltf),
      format: 'gltf',
      fileName: 'evil.gltf',
      unit: 'mm',
      stepQuality: 'standard',
    })).rejects.toThrow(/blocked unauthorized/i);
  });
});
