import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { zipSync, strToU8 } from 'fflate';
import { describe, expect, it } from 'vitest';
import { analyzeObjectGeometry, isManifoldSolidCapEligible } from '../engine/geometryMath';
import { PlateToolpathController, type ToolpathHostContext } from '../engine/plateToolpathController';
import { sanitizePublicError } from '../engine/publicErrors';
import { ViewportEngine } from '../engine/ViewportEngine';
import { CaliperBridge } from '../bridge/mcpBridge';
import { parseDXFToGroup } from './dxfLoader';
import { evaluateBazisScript, exportFurnitureCutlistCSV, parseBazisXML, parseFurnitureCSVText } from './bazisLoader';
import { parseGcodeToolpath, parsePrintableAreaList } from './gcodeParser';
import { loadModel } from './loadModel';
import { parse3MFData } from './threeMfParser';
import { readTomlPluginEnabled, upsertTomlPluginEnabled } from '../../../scripts/install-local.mjs';

function buildCubeGeometry(reverseFirstTri = false): THREE.BufferGeometry {
  const positions = new Float32Array([
    0, 0, 0,  10, 0, 0,  10, 10, 0,  0, 10, 0,
    0, 0, 10, 10, 0, 10, 10, 10, 10, 0, 10, 10,
  ]);
  const indices = [
    0, 2, 1,  0, 3, 2,
    4, 5, 6,  4, 6, 7,
    0, 1, 5,  0, 5, 4,
    2, 3, 7,  2, 7, 6,
    0, 4, 7,  0, 7, 3,
    1, 2, 6,  1, 6, 5,
  ];
  if (reverseFirstTri) {
    const tmp = indices[1];
    indices[1] = indices[2];
    indices[2] = tmp;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setIndex(indices);
  return geo;
}

describe('Regression audit coverage', () => {
  it('rejects reversed single triangle on 10mm cube for winding, volume, and cap fill', () => {
    const root = new THREE.Group();
    root.add(new THREE.Mesh(buildCubeGeometry(true), new THREE.MeshStandardMaterial()));
    const stats = analyzeObjectGeometry(root);
    expect(stats.manifold.checked).toBe(true);
    expect(stats.manifold.watertight).toBe(false);
    expect(stats.manifold.invertedWinding).toBe(true);
    expect(stats.volumeCm3).toBeNull();
    expect(isManifoldSolidCapEligible(stats.manifold, false)).toBe(false);
  });

  it('computes non-zero bounding dimensions for line-only DXF models', () => {
    const dxf = [
      '0', 'SECTION', '2', 'HEADER', '9', '$INSUNITS', '70', '4', '0', 'ENDSEC',
      '0', 'SECTION', '2', 'ENTITIES',
      '0', 'LINE', '8', 'OUTLINE', '10', '0', '20', '0', '30', '0', '11', '100', '21', '0', '31', '0',
      '0', 'LINE', '8', 'OUTLINE', '10', '100', '20', '0', '30', '0', '11', '100', '21', '200', '31', '0',
      '0', 'ENDSEC', '0', 'EOF',
    ].join('\n');
    const { root } = parseDXFToGroup(new TextEncoder().encode(dxf));
    const stats = analyzeObjectGeometry(root);
    expect(stats.dimensionsMm).toEqual([100, 200, 0]);
  });

  it('blocks prototype pollution and host function forgery in Bazis scripts', () => {
    const polluter = 'var p = AddVertPanel(0,0,100,100,0,16); var x = {}; x.__proto__ = 1;';
    expect(() => evaluateBazisScript(polluter)).toThrow(/Disallowed Bazis property write/);
    expect((Object.prototype as Record<string, unknown>).caliperPolluted).toBeUndefined();

    const ctorAttack = 'var p = AddVertPanel(0,0,100,100,0,16); p.constructor = 1;';
    expect(() => evaluateBazisScript(ctorAttack)).toThrow(/Disallowed Bazis property write/);

    const forgedFn = 'var p = AddVertPanel(0,0,100,100,0,16); var f = {}; f.__fn = true; f();';
    const res = evaluateBazisScript(forgedFn);
    expect(res.furniture.panelCount).toBe(1);
  });

  it('enforces shared Go/TS resource budgets in Bazis JS, CSV, and XML parsers', () => {
    expect(() => evaluateBazisScript('var p = AddVertPanel(0,0,100,100,0,16); var s = "aaaaaaaa"; for (var i = 0; i < 30; i++) { s += s; }')).toThrow(/budget|limit/i);
    expect(() => evaluateBazisScript('var p = AddVertPanel(0,0,100,100,0,16); function r(n) { return r(n + 1); } r(0);')).toThrow(/depth|budget/i);
    expect(() => evaluateBazisScript('var p = AddVertPanel(0,0,100,100,0,16); for (var i = 0; i < 10000; i++) { var x = i; }')).toThrow(/iteration|budget/i);
    expect(() => parseFurnitureCSVText('Деталь;А мм;Б мм;Кол-во;Толщина мм;Декор\nПолка;500;300;999;16;Белая')).toThrow(/quantity/i);
    expect(() => parseBazisXML('<Проект><Панель Наименование="Полка" Длина="500" Ширина="300" Количество="999"/></Проект>')).toThrow(/quantity/i);
  });

  it('assigns deterministic OBJ and fallback 3MF part IDs matching Go inspect.go', async () => {
    const objBytes = new Uint8Array(readFileSync(path.resolve(process.cwd(), '../testdata/sample-bracket.obj')));
    const objModel = await loadModel({ bytes: objBytes, format: 'obj', fileName: 'sample-bracket.obj', unit: 'mm', stepQuality: 'standard' });
    expect(objModel.partObjects.has('obj-0')).toBe(true);
    expect(objModel.parts[0].id).toBe('obj-0');
    objModel.dispose();

    const xml = '<?xml version="1.0" encoding="UTF-8"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="7" name="PartSeven" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object></resources></model>';
    const mfBytes = zipSync({ '3D/3dmodel.model': strToU8(xml) });
    const parsed = parse3MFData(mfBytes);
    expect(parsed.parts[0].id).toBe('obj-7');
  });

  it('scopes TOML plugin enabled verification strictly to the matching plugin section', () => {
    expect(readTomlPluginEnabled('[plugins."other@local"]\nenabled = true\n', 'caliper@caliper-local')).toBeNull();
    expect(readTomlPluginEnabled('[plugins."caliper@caliper-local"]\n[plugins."other@local"]\nenabled = true\n', 'caliper@caliper-local')).toBeNull();
    expect(readTomlPluginEnabled('[plugins."caliper@caliper-local"]\nenabled = false\n[plugins."other@local"]\nenabled = true\n', 'caliper@caliper-local')).toBe(false);
    expect(readTomlPluginEnabled('[plugins."caliper@caliper-local"]\nenabled = true\n', 'caliper@caliper-local')).toBe(true);

    const commentedAndIndented = [
      '# [plugins."caliper@caliper-local"]',
      '[plugins."other@local"]',
      'enabled = false',
    ].join('\n');
    const updatedCommented = upsertTomlPluginEnabled(commentedAndIndented, 'caliper@caliper-local');
    expect(readTomlPluginEnabled(updatedCommented, 'caliper@caliper-local')).toBe(true);
    expect(readTomlPluginEnabled(updatedCommented, 'other@local')).toBe(false);

    const indentedNeighbor = [
      '[plugins."caliper@caliper-local"]',
      '  [plugins."other@local"]',
      '  enabled = false',
    ].join('\n');
    const updatedIndented = upsertTomlPluginEnabled(indentedNeighbor, 'caliper@caliper-local');
    expect(readTomlPluginEnabled(updatedIndented, 'caliper@caliper-local')).toBe(true);
    expect(readTomlPluginEnabled(updatedIndented, 'other@local')).toBe(false);
  });

  it('rejects disjoint negative tetrahedron inside outer AABB', () => {
    const mkTetra = (pts: [number, number, number][], flip: boolean) => {
      const idx = flip ? [0, 1, 2, 0, 3, 1, 1, 3, 2, 2, 3, 0] : [0, 2, 1, 0, 1, 3, 1, 2, 3, 2, 0, 3];
      const pos: number[] = [];
      for (const i of idx) pos.push(...pts[i]);
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      return new THREE.Mesh(g, new THREE.MeshStandardMaterial());
    };
    const root = new THREE.Group();
    root.add(mkTetra([[0, 0, 0], [100, 0, 0], [0, 100, 0], [0, 0, 100]], false));
    root.add(mkTetra([[60, 60, 60], [80, 60, 60], [60, 80, 60], [60, 60, 80]], true));
    const stats = analyzeObjectGeometry(root);
    expect(stats.manifold.invertedWinding).toBe(true);
    expect(stats.volumeCm3).toBeNull();
    expect(isManifoldSolidCapEligible(stats.manifold, false)).toBe(false);
  });

  it('keeps bed fit invariant when entering layer mode with hidden off-bed parts', () => {
    const modelPivot = new THREE.Group();
    const plyPointsGroup = new THREE.Group();
    const selectedBox = new THREE.Mesh(new THREE.BoxGeometry(20, 20, 20), new THREE.MeshStandardMaterial());
    selectedBox.position.set(50, 50, 10);
    selectedBox.userData.partId = 'p1';
    const hiddenBox = new THREE.Mesh(new THREE.BoxGeometry(20, 20, 20), new THREE.MeshStandardMaterial());
    hiddenBox.position.set(350, 50, 10);
    hiddenBox.visible = false;
    hiddenBox.userData.partId = 'p2';
    modelPivot.add(selectedBox, hiddenBox);
    const fakeEngine = Object.assign(Object.create(ViewportEngine.prototype) as object, {
      modelPivot,
      plyPointsGroup,
      upAxis: 'z',
      overlays: { grid: true, axes: false, bbox: false, overhangs: false, overhangAngleDeg: 45, openEdges: false, edgeBanding: false, buildPlate: 'bambu256', buildPlateSurface: 'auto' },
      loaded: {
        root: modelPivot,
        partObjects: new Map([['p1', selectedBox], ['p2', hiddenBox]]),
        preserveBedCoordinates: true,
        stats: { dimensionsMm: [360, 20, 20] },
      },
    }) as unknown as ViewportEngine;
    const fitModel = fakeEngine.getBuildPlateFit();
    expect(fitModel?.fits).toBe(true);
    modelPivot.visible = false;
    const fitLayers = fakeEngine.getBuildPlateFit();
    expect(fitLayers?.fits).toBe(true);
    expect(fitLayers?.overflowAxes).toEqual([]);
  });

  it('rejects oversized bed extents, blocks URI leaks in glTF errors, and escapes CSV export safely', async () => {
    expect(parsePrintableAreaList(['0x0', '10000000x0', '10000000x10000000', '0x10000000'])).toBeNull();
    expect(parsePrintableAreaList(['0x0', '256x0', '256x256', '0x256'])).toEqual([256, 256]);

    const badGltf = JSON.stringify({ asset: { version: '2.0' }, buffers: [{ byteLength: 4, uri: '../private/secret.bin' }] });
    await expect(loadModel({
      bytes: new TextEncoder().encode(badGltf),
      format: 'gltf',
      fileName: 'bad.gltf',
      unit: 'mm',
      stepQuality: 'standard',
    })).rejects.toThrow(/^Blocked unauthorized glTF buffer reference\.$/);

    const exported = exportFurnitureCutlistCSV({
      source: 'cutlist-csv',
      panelCount: 1,
      totalAreaM2: 0.28,
      panels: [{
        id: 'panel-1',
        name: '=CMD("calc");Боковина',
        block: '+Корпус',
        orientation: 'horizontal',
        minMm: [0, 0, 0],
        maxMm: [700, 400, 16],
        lengthMm: 700,
        widthMm: 400,
        thicknessMm: 16,
        material: 'Дуб; Натуральный',
        edgeBanding: 'ПВХ 2 мм',
        areaM2: 0.28,
        note: 'Строка 1\nСтрока 2',
      }],
    });
    const roundTripped = parseFurnitureCSVText(exported);
    expect(roundTripped).toHaveLength(1);
    expect(roundTripped[0].name).toBe('\'=CMD("calc");Боковина');
    expect(roundTripped[0].decor).toBe('Дуб; Натуральный');
    expect(roundTripped[0].note).toBe('Строка 1\nСтрока 2');
  });

  it('flags truncated G-code previews explicitly when travel segment cap is exceeded', () => {
    const parts = ['; generated by OrcaSlicer', 'G90', 'M83', 'G1 Z0.2', 'G1 X10 Y10 E1.0'];
    for (let i = 0; i < 350_005; i++) {
      parts.push(i % 2 === 0 ? 'G0 X12 Y10' : 'G0 X10 Y10');
    }
    const parsed = parseGcodeToolpath(new TextEncoder().encode(parts.join('\n')));
    expect(parsed.truncated).toBe(true);
    expect(parsed.truncatedTravel).toBe(true);
    expect(parsed.print.truncated).toBe(true);
    expect(parsed.droppedTravelSegments).toBeGreaterThan(0);
  });

  it('supersedes delayed plate selection when a newer plate is selected in layers mode', async () => {
    const makeData = (layersCount: number) => ({
      extrusionSizes: new Float32Array([0.42, 0.2]),
      extrudePositions: new Float32Array([0, 0, 0.2, 10, 0, 0.2]),
      extrudeFeatureColors: new Float32Array([1, 0, 0, 1, 0, 0]),
      extrudeFilamentColors: new Float32Array([1, 0, 0, 1, 0, 0]),
      travelPositions: new Float32Array(0),
      layers: Array.from({ length: layersCount }, (_, i) => ({
        layerIndex: i, zMm: (i + 1) * 0.2, extrudeVertexStart: 0, extrudeVertexCount: 2, travelVertexStart: 0, travelVertexCount: 0,
      })),
      bboxMin: [0, 0, 0.2] as [number, number, number],
      bboxMax: [10, 10, 1] as [number, number, number],
      print: { layerCount: layersCount },
    });
    const pending = new Map<string, { resolve: (d: ReturnType<typeof makeData>) => void; signal: AbortSignal }>();
    const ctrl = new PlateToolpathController((_raw, entry, _fils, signal) => new Promise((resolve) => {
      pending.set(entry, { resolve, signal });
    }));
    const commits: Array<number | null> = [];
    let activePlate: number | null = 1;
    let loading = false;
    const fakeModel = {
      rawBytes: new Uint8Array([1, 2, 3]),
      embeddedGcodeEntries: ['Metadata/plate_1.gcode', 'Metadata/plate_2.gcode', 'Metadata/plate_3.gcode'],
      threeMf: { plates: [{ id: 1, name: 'P1', objectIds: [] }, { id: 2, name: 'P2', objectIds: [] }, { id: 3, name: 'P3', objectIds: [] }] },
    } as unknown as ToolpathHostContext['model'];
    const makeCtx = (): ToolpathHostContext => ({
      docId: 'doc-1',
      revision: 'rev-1',
      model: fakeModel,
      activePlateId: activePlate,
      getCurrentDocId: () => 'doc-1',
      getCurrentRevision: () => 'rev-1',
      getCurrentPlateId: () => activePlate,
      commitPlate: (pid) => { activePlate = pid; commits.push(pid); },
      onLoadingChange: (v) => { loading = v; },
      onViewModeChange: () => {},
      onToolpathMounted: () => {},
      onStopPlaying: () => {},
    });

    const p1 = ctrl.switchViewMode('layers', makeCtx());
    pending.get('Metadata/plate_1.gcode')!.resolve(makeData(10));
    expect((await p1).ok).toBe(true);

    const p2 = ctrl.selectPlate(2, makeCtx());
    expect(loading).toBe(true);
    const req2 = pending.get('Metadata/plate_2.gcode')!;
    const p3 = ctrl.selectPlate(3, makeCtx());
    expect(req2.signal.aborted).toBe(true);
    const req3 = pending.get('Metadata/plate_3.gcode')!;

    req3.resolve(makeData(30));
    expect((await p3).ok).toBe(true);
    req2.resolve(makeData(20));
    const res2 = await p2;
    expect(res2.ok).toBe(false);
    expect(commits).toEqual([3]);
    expect(ctrl.getMounted()?.plateId).toBe(3);
    expect(loading).toBe(false);
  });

  it('ignores plugin-like headers inside TOML multiline strings and arrays and handles floats', () => {
    const trickyToml = [
      'model = "gpt-5"',
      'temperature = 0.7',
      'developer_instructions = """',
      'Example config:',
      '[plugins."caliper@caliper-local"]',
      'enabled = true',
      '"""',
      'literal_note = \'\'\'',
      '[plugins."caliper@caliper-local"]',
      'enabled = false',
      '\'\'\'',
      'notes = [',
      '  "[plugins.\\"caliper@caliper-local\\"]",',
      '  1.25,',
      ']',
    ].join('\n');
    expect(readTomlPluginEnabled(trickyToml, 'caliper@caliper-local')).toBeNull();
    const updated = upsertTomlPluginEnabled(trickyToml, 'caliper@caliper-local');
    expect(updated.startsWith(trickyToml)).toBe(true);
    expect(readTomlPluginEnabled(updated, 'caliper@caliper-local')).toBe(true);

    const assertValidTomllib = (tomlText: string) => {
      const py = spawnSync(
        'python3',
        ['-c', 'import sys, tomllib; d = tomllib.loads(sys.stdin.read()); assert d["plugins"]["caliper@caliper-local"]["enabled"] is True'],
        { input: tomlText, encoding: 'utf8' },
      );
      expect(py.status, py.stderr || py.stdout).toBe(0);
    };

    const layouts = [
      trickyToml,
      'plugins = {}\n',
      'plugins = { other = { enabled = false } }\n',
      '[plugins]\n"caliper@caliper-local".foo = 1\n',
      'plugins."caliper@caliper-local".foo = 1\n[other]\nx = 1\n',
      'plugins.other.enabled = false\n[other]\nx = 1\n',
      '[plugins]\n"caliper@caliper-local" = { foo = 1 }\n',
      'plugins = { "caliper@caliper-local".foo = 1 }\n',
    ];
    for (const layout of layouts) {
      const out = upsertTomlPluginEnabled(layout, 'caliper@caliper-local');
      expect(readTomlPluginEnabled(out, 'caliper@caliper-local')).toBe(true);
      assertValidTomllib(out);
    }
    expect(() => upsertTomlPluginEnabled('plugins = "invalid"\n', 'caliper@caliper-local')).toThrow();
    expect(() => upsertTomlPluginEnabled('[[plugins]]\nname = "x"\n', 'caliper@caliper-local')).toThrow();
  });

  it('sanitizes unrecognized absolute roots, path suffixes after spaces, and unapproved errors', () => {
    const cases: Array<[string, string[]]> = [
      ['open /mnt/secret client/part.step: no such file or directory', ['/mnt/', 'secret', 'part.step']],
      ['Failed loading /Users/alice/My Secret Project/cad model.stl', ['/Users/', 'alice', 'Secret Project', 'cad model']],
      ['Cannot open C:\\Client Data\\Private Folder\\model.3mf', ['Client Data', 'Private Folder', 'model.3mf']],
      ['THREE.GLTFLoader: Failed to load secret_dir/data.bin', ['secret_dir', 'data.bin']],
    ];
    for (const [raw, forbidden] of cases) {
      const out = sanitizePublicError(raw);
      for (const bad of forbidden) {
        expect(out).not.toContain(bad);
      }
    }
    expect(sanitizePublicError('Blocked unauthorized glTF buffer reference.')).toBe('Blocked unauthorized glTF buffer reference.');
    expect(sanitizePublicError('No sliced G-code available for plate 2.')).toBe('No sliced G-code available for plate 2.');
  });

  it('does not advance bridge knownDocsVersion before reconciliation acknowledges it', async () => {
    const bridge = new CaliperBridge();
    const sentKnown: Array<number | undefined> = [];
    (bridge as unknown as { session: { sessionId: string; token: string; presentationId: string } }).session = {
      sessionId: 's1', token: 't1', presentationId: 'p1',
    };
    (bridge as unknown as { exchange: (p: Record<string, unknown>) => Promise<Record<string, unknown>> }).exchange = async (p) => {
      sentKnown.push(p.knownDocsVersion as number | undefined);
      return { docsVersion: 5, documents: [] };
    };
    const first = await bridge.sendState({ ready: true });
    expect(first.documents).toEqual([]);
    expect(first.docsVersion).toBe(5);
    await bridge.sendState({ ready: true });
    expect(sentKnown).toEqual([undefined, undefined]);
    bridge.acknowledgeDocsVersion(first.docsVersion);
    await bridge.sendState({ ready: true });
    expect(sentKnown).toEqual([undefined, undefined, 5]);
    expect(bridge.canApplyDocsVersion(4, false)).toBe(false);
    expect(bridge.canApplyDocsVersion(5, false)).toBe(false);
    expect(bridge.canApplyDocsVersion(5, true)).toBe(true);
    expect(bridge.canApplyDocsVersion(6, false)).toBe(true);
  });

  it('continues tracking implicit layers past the extrusion segment cap', () => {
    const lines: string[] = ['G90', 'M83', 'G1 Z0.2'];
    for (let i = 0; i < 1_500_000; i++) {
      lines.push(i % 2 === 0 ? 'G1 X10 Y10 E0.01' : 'G1 X20 Y10 E0.01');
    }
    lines.push('G1 Z0.4', 'G1 X10 Y10 E0.01', 'G1 Z0.6', 'G1 X20 Y10 E0.01', 'G1 Z0.8', 'G1 X10 Y10 E0.01');
    const parsed = parseGcodeToolpath(new TextEncoder().encode(lines.join('\n')));
    expect(parsed.truncated).toBe(true);
    expect(parsed.truncatedExtrude).toBe(true);
    expect(parsed.layers.length).toBe(1);
    expect(parsed.print.parsedLayerCount).toBe(1);
    expect(parsed.print.layerCount).toBe(4);
  });
});

