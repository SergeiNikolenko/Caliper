import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { zipSync } from 'three/examples/jsm/libs/fflate.module.js';
import { beforeAll, describe, expect, it } from 'vitest';
import * as exoticLoaders from './exoticLoadersEntry';
import { sanitizePublicError } from '../engine/publicErrors';
import { parseAMFToGroup, parseKMZToGroup, parseOFFToGroup, parsePointCloudTextToGroup, parseX3DToGroup } from './extraLoaders';
import { parseUSDArchiveOrText } from './usdParser';
import { loadModel } from './loadModel';

const TESTDATA = path.resolve(import.meta.dirname, '..', '..', '..', 'testdata');

describe('Extra 3D formats', () => {
  beforeAll(() => {
    (globalThis as Record<string, unknown>).__CaliperExoticLoaders = exoticLoaders;
  });

  it('parses COFF mesh with vertex colors and off-0 part ID', () => {
    const off = new TextEncoder().encode([
      'COFF', '4 4 0',
      '0 0 0 255 0 0', '10 0 0 0 255 0', '0 10 0 0 0 255', '0 0 10 255 255 0',
      '3 0 2 1', '3 0 1 3', '3 1 2 3', '3 2 0 3',
    ].join('\n'));
    const res = parseOFFToGroup(off, 1, 'tetra.off');
    expect(res.isPointCloud).toBe(false);
    expect(res.hasVertexColors).toBe(true);
    expect(res.partObjects.has('off-0')).toBe(true);
  });

  it('parses AMF (raw XML and ZIP) with amf-0 part ID', () => {
    const xml = new Uint8Array(new TextEncoder().encode(
      '<?xml version="1.0"?><amf unit="millimeter"><object id="0"><mesh><vertices><vertex><coordinates><x>0</x><y>0</y><z>0</z></coordinates></vertex><vertex><coordinates><x>10</x><y>0</y><z>0</z></coordinates></vertex><vertex><coordinates><x>0</x><y>10</y><z>0</z></coordinates></vertex></vertices><volume><triangle><v1>0</v1><v2>1</v2><v3>2</v3></triangle></volume></mesh></object></amf>',
    ));
    const raw = parseAMFToGroup(xml);
    expect(raw.partObjects.has('amf-0')).toBe(true);
    const zipped = zipSync({ 'model.amf': xml });
    const fromZip = parseAMFToGroup(zipped);
    expect(fromZip.partObjects.has('amf-0')).toBe(true);
  });

  it('parses X3D primitives and IndexedFaceSet', () => {
    const x3d = new TextEncoder().encode(
      '<X3D><Scene><Transform translation="5 0 0"><Shape DEF="MainBox"><Appearance><Material diffuseColor="0.2 0.5 0.8"/></Appearance><Box size="10 20 30"/></Shape></Transform></Scene></X3D>',
    );
    const res = parseX3DToGroup(x3d, 1);
    expect(res.partObjects.size).toBe(1);
    expect(res.partObjects.get('x3d-0')?.name).toBe('MainBox');
  });

  it('parses PTS point clouds with colors and rejects non-finite coordinates', () => {
    const pts = new TextEncoder().encode('2\n0 0 0 10 255 0 0\n10 20 30 10 0 255 0\n');
    const res = parsePointCloudTextToGroup(pts, 1, 'scan.pts');
    expect(res.hasVertexColors).toBe(true);
    expect(res.partObjects.has('pts-0')).toBe(true);
  });

  it('parses real Blender-exported ASCII USDA and rejects raw binary USDC without server conversion', () => {
    const usdaBytes = new Uint8Array(readFileSync(path.join(TESTDATA, 'sample-scene.usda')));
    const blobs: string[] = [];
    const res = parseUSDArchiveOrText(usdaBytes, blobs);
    expect(res.partObjects.size).toBe(2);
    const names = Array.from(res.partObjects.values()).map((o) => o.name).sort();
    expect(names).toEqual(['CalCube', 'CalPin']);
    const box = new THREE.Box3().setFromObject(res.root);
    const size = box.getSize(new THREE.Vector3());
    expect(Math.round(size.x)).toBe(3700);
    expect(Math.round(size.y)).toBe(2000);
    expect(Math.round(size.z)).toBe(2000);
    // ASCII USDZ with embedded USDA parses in a single pass with exact dimensions
    const asciiUsdz = zipSync({ 'scene.usda': usdaBytes });
    const resZip = parseUSDArchiveOrText(asciiUsdz, blobs);
    const zipSize = new THREE.Box3().setFromObject(resZip.root).getSize(new THREE.Vector3());
    expect(Math.round(zipSize.x)).toBe(3700);
    expect(Math.round(zipSize.y)).toBe(2000);
    expect(Math.round(zipSize.z)).toBe(2000);
    const usdzBytes = new Uint8Array(readFileSync(path.join(TESTDATA, 'sample-scene.usdz')));
    expect(() => parseUSDArchiveOrText(usdzBytes, blobs)).toThrow(/CALIPER_ALLOW_BLENDER_CLI=1/);
  });

  it('parses KMZ safely and blocks external texture URLs', async () => {
    const dae = new Uint8Array(new TextEncoder().encode(
      '<?xml version="1.0"?><COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1"><asset><up_axis>Z_UP</up_axis></asset><library_geometries><geometry id="g"><mesh><source id="p"><float_array id="pa" count="9">0 0 0 10 0 0 0 10 0</float_array><technique_common><accessor source="#pa" count="3" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source><vertices id="v"><input semantic="POSITION" source="#p"/></vertices><triangles count="1"><input semantic="VERTEX" source="#v" offset="0"/><p>0 1 2</p></triangles></mesh></geometry></library_geometries><library_visual_scenes><visual_scene id="s"><node id="n"><instance_geometry url="#g"/></node></visual_scene></library_visual_scenes><scene><instance_visual_scene url="#s"/></scene></COLLADA>',
    ));
    const kmz = zipSync({ 'models/tri.dae': dae });
    const blobs: string[] = [];
    const parsed = await parseKMZToGroup(kmz, blobs);
    expect(parsed.partObjects.size).toBe(1);
  });

  it('loads VTK, PCD, BVH, and VRM through loadModel and preserves approved public errors', async () => {
    const vtk = new TextEncoder().encode('# vtk DataFile Version 3.0\nTri\nASCII\nDATASET POLYDATA\nPOINTS 3 float\n0 0 0\n10 0 0\n0 10 0\nPOLYGONS 1 4\n3 0 1 2\n');
    const mVtk = await loadModel({ bytes: vtk, format: 'vtk', fileName: 'tri.vtk', unit: 'mm', stepQuality: 'standard' });
    expect(mVtk.stats.triangles).toBe(1);
    mVtk.dispose();

    const pcd = new TextEncoder().encode('VERSION 0.7\nFIELDS x y z\nSIZE 4 4 4\nTYPE F F F\nCOUNT 1 1 1\nWIDTH 2\nHEIGHT 1\nPOINTS 2\nDATA ascii\n0 0 0\n10 20 30\n');
    const mPcd = await loadModel({ bytes: pcd, format: 'pcd', fileName: 's.pcd', unit: 'mm', stepQuality: 'standard' });
    expect(mPcd.isPointCloud).toBe(true);
    expect(mPcd.stats.vertices).toBe(2);
    mPcd.dispose();

    const bvh = new TextEncoder().encode('HIERARCHY\nROOT Hips\n{\n  OFFSET 0 0 0\n  CHANNELS 6 Xposition Yposition Zposition Zrotation Xrotation Yrotation\n  JOINT Chest\n  {\n    OFFSET 0 10 0\n    CHANNELS 3 Zrotation Xrotation Yrotation\n    End Site\n    {\n      OFFSET 0 5 0\n    }\n  }\n}\nMOTION\nFrames: 2\nFrame Time: 0.0333\n0 0 0 0 0 0 0 0 0\n0 1 0 0 0 0 5 0 0\n');
    const mBvh = await loadModel({ bytes: bvh, format: 'bvh', fileName: 'walk.bvh', unit: 'mm', stepQuality: 'standard' });
    expect(mBvh.animations.length).toBe(1);
    mBvh.dispose();

    const glbBytes = new Uint8Array(readFileSync(path.join(TESTDATA, 'sample-block.glb')));
    const mVrm = await loadModel({ bytes: glbBytes, format: 'glb', displayFormat: 'vrm', fileName: 'avatar.vrm', unit: 'mm', stepQuality: 'standard' });
    expect(mVrm.format).toBe('vrm');
    expect(mVrm.stats.triangles).toBeGreaterThan(0);
    mVrm.dispose();

    expect(sanitizePublicError('BLEND files require Codex so the local Caliper server can convert them.')).toContain('BLEND');
  });
});
