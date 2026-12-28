import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { buildFurnitureFromCSV, evaluateBazisScript, exportFurnitureCutlistCSV, parseFurnitureCSVText } from './bazisLoader';
import { parseDXFToGroup } from './dxfLoader';
import { extractGcodeFrom3MF, parseGcodeToolpath } from './gcodeParser';
import { parse3MFData } from './threeMfParser';

describe('G-code and sliced 3MF layers', () => {
  it('parses G1 linear and G2/G3 arc moves, features, layers, and Bambu mm3 quirk', () => {
    const gc = [
      '; BambuStudio 02.09',
      '; total estimated time: 45m 10s',
      '; printer_model = Bambu Lab A1 mini',
      '; curr_bed_type = Textured PEI Plate',
      '; printable_area = 0x0,180x0,180x180,0x180',
      '; printable_height = 180',
      '; filament_type = PETG',
      '; filament_colour = #22262C',
      '; total filament length [mm] : 2500',
      '; total filament volume [cm^3] : 6013.2',
      '; total filament weight [g] : 7.65',
      'G90', 'M83', 'M104 S240', 'M140 S70',
      '; CHANGE_LAYER', '; Z_HEIGHT: 0.2', '; FEATURE: Outer wall',
      'G0 X20 Y20 Z0.2', 'G1 X60 Y20 E1.2', 'G2 X60 Y40 I0 J10 E0.9',
      '; CHANGE_LAYER', '; Z_HEIGHT: 0.4', '; FEATURE: Sparse infill',
      'G0 X25 Y25 Z0.4', 'G1 X55 Y35 E0.8',
    ].join('\n');
    const parsed = parseGcodeToolpath(new TextEncoder().encode(gc));
    expect(parsed.layers.length).toBe(2);
    expect(parsed.layers[0].zMm).toBeCloseTo(0.2, 2);
    expect(parsed.layers[1].zMm).toBeCloseTo(0.4, 2);
    expect(parsed.extrudePositions.length).toBeGreaterThan(24);
    expect(parsed.print.bedType).toBe('Textured PEI Plate');
    expect(parsed.print.bedSizeMm).toEqual([180, 180, 180]);
    expect(parsed.print.estimatedWeightG).toBe(7.65);
    expect(parsed.print.totalFilamentCm3).toBeLessThan(10);
    expect(parsed.print.features?.some((f) => f.name === 'Outer wall')).toBe(true);
  });

  it('extracts rich metadata and embedded plate_1.gcode from sliced Bambu 3MF', () => {
    const bytes = zipSync({
      '3D/3dmodel.model': strToU8(`<?xml version="1.0" encoding="UTF-8"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="20" y="0" z="0"/><vertex x="0" y="20" z="0"/><vertex x="0" y="0" z="10"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/><triangle v1="0" v2="1" v3="3"/></triangles></mesh></object></resources><build><item objectid="1"/></build></model>`),
      'Metadata/slice_info.config': strToU8(`<config><plate><metadata key="index" value="1"/><metadata key="prediction" value="2400"/><metadata key="weight" value="20.3"/><filament id="1" type="PETG" color="#22262C" used_m="6.59" used_g="20.3"/></plate></config>`),
      'Metadata/project_settings.config': strToU8(JSON.stringify({
        printer_model: 'Bambu Lab A1 mini',
        curr_bed_type: 'Textured PEI Plate',
        printable_area: ['0x0', '180x0', '180x180', '0x180'],
        printable_height: '180',
        nozzle_temperature: ['240'],
        textured_plate_temp: ['70'],
        layer_height: '0.2',
      })),
      'Metadata/plate_1.gcode': strToU8([
        '; total layer number: 2',
        '; total filament length [mm] : 6590',
        '; total filament volume [cm^3] : 15800',
        '; total filament weight [g] : 20.3',
        'G90', 'M83',
        '; CHANGE_LAYER', '; Z_HEIGHT: 0.2', '; FEATURE: Outer wall',
        'G0 X10 Y10 Z0.2', 'G1 X50 Y10 E1.2', 'G1 X50 Y50 E1.2',
        '; CHANGE_LAYER', '; Z_HEIGHT: 0.4', '; FEATURE: Sparse infill',
        'G0 X12 Y12 Z0.4', 'G1 X48 Y48 E0.9',
      ].join('\n')),
    });
    const mf = parse3MFData(bytes);
    expect(mf.metadata.bedType).toContain('Textured PEI');
    expect(mf.metadata.bedSizeMm).toEqual([180, 180, 180]);
    expect(mf.metadata.nozzleTempC).toBe(240);
    expect(mf.metadata.bedTempC).toBe(70);
    expect(mf.metadata.hasGcode).toBe(true);
    expect(mf.metadata.gcodeEntries?.[0]).toBe('Metadata/plate_1.gcode');
    const gcBytes = extractGcodeFrom3MF(bytes, mf.metadata.gcodeEntries![0]);
    const toolpath = parseGcodeToolpath(gcBytes, mf.metadata.filaments);
    expect(toolpath.layers.length).toBe(2);
    expect(toolpath.extrudePositions.length).toBeGreaterThan(12);
  });
});

describe('Bazis-Mebelshchik & DXF loaders', () => {
  it('evaluates Bazis script with companion CSV cutlist without eval', () => {
    const script = [
      'ActiveMaterial.Make("ЛДСП Белая P3", 16);',
      'BeginBlock("Тумба");',
      'BeginBlock("Корпус");',
      'var p1 = AddVertPanel(0, 0, 500, 720, 0); p1.Name = "Боковина левая";',
      'var p2 = AddVertPanel(0, 0, 500, 720, 584); p2.Name = "Боковина правая";',
      'var p3 = AddHorizPanel(16, 0, 584, 500, 0); p3.Name = "Дно";',
      'EndBlock();',
      'BeginBlock("Фасады");',
      'ActiveMaterial.Make("ЛДСП Дуб Галифакс", 18);',
      'var f1 = AddFrontPanel(2, 2, 598, 718, 502); f1.Name = "Ф1 Верх";',
      'EndBlock();',
      'EndBlock();',
    ].join('\n');
    const csvText = [
      'Деталь;А мм;Б мм;Количество;Толщина мм;Декор;Кромление;Примечание',
      'Боковина левая;720;500;1;16;Белая P3;ABS 1 мм по 4 сторонам;Корпус',
      'Боковина правая;720;500;1;16;Белая P3;ABS 1 мм по 4 сторонам;Корпус',
      'Дно;568;500;1;16;Белая P3;ABS 1 мм по 2 сторонам;Корпус',
      'Ф1 Верх;716;596;1;18;Дуб Галифакс;ABS 2 мм по 4 сторонам;Фасад',
    ].join('\n');
    const rows = parseFurnitureCSVText(csvText);
    const { furniture, materials } = evaluateBazisScript(script, rows, 'vanity.csv');
    expect(furniture.panelCount).toBe(4);
    expect(furniture.totalAreaM2).toBeGreaterThan(1.0);
    expect(furniture.totalEdgeBandingM).toBeGreaterThan(7.0);
    expect(materials.some((m) => m.name.includes('Дуб') && m.textured)).toBe(true);
    const exported = exportFurnitureCutlistCSV(furniture);
    expect(exported).toContain('Ф1 Верх');
    const standalone = buildFurnitureFromCSV(csvText, 'vanity.csv');
    expect(standalone.furniture.panelCount).toBe(4);
  });

  it('parses DXF layers and unit scaling', () => {
    const dxf = ['0','SECTION','2','HEADER','9','$INSUNITS','70','4','0','ENDSEC','0','SECTION','2','ENTITIES','0','LINE','8','Walls','10','0','20','0','30','0','11','500','21','200','31','0','0','CIRCLE','8','Holes','10','100','20','100','30','0','40','25','0','ENDSEC','0','EOF'].join('\n');
    const parsed = parseDXFToGroup(new TextEncoder().encode(dxf));
    expect(parsed.partObjects.size).toBe(2);
  });
});
