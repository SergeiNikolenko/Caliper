import { strToU8 } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parseGcodeToolpath } from '../loaders/gcodeParser';
import { ExtrusionMesh } from './ExtrusionMesh';

function parse(...moves: string[]) {
  return parseGcodeToolpath(strToU8(['G90', 'M83', ...moves].join('\n')));
}

describe('Deposited filament', () => {
  it('uses slicer widths per extrusion, including subdivided arcs, without counting travels', () => {
    const data = parse(
      '; CHANGE_LAYER', '; Z_HEIGHT: 0.2', '; LAYER_HEIGHT: 0.2', '; LINE_WIDTH: 0.5',
      'G0 X10 Y10 Z0.2', 'G1 X20 E0.6', 'G0 X22', '; LINE_WIDTH: 0.41999', 'G1 X30 E0.25',
      '; CHANGE_LAYER', '; Z_HEIGHT: 0.36', '; LAYER_HEIGHT: 0.16', '; LINE_WIDTH: 0.44999',
      'G0 Z0.36', 'G2 X30 Y20 I0 J5 E0.8',
    );
    expect(data.extrusionSizes.length).toBe(data.extrudePositions.length / 3);
    expect(data.extrusionSizes.slice(0, 4)).toEqual(new Float32Array([0.5, 0.2, 0.41999, 0.2]));
    expect(data.layers[1].extrudeVertexStart).toBe(4);
    expect(data.layers[1].extrudeVertexCount).toBeGreaterThan(2);
    for (let i = 4; i < data.extrusionSizes.length; i += 2) {
      expect(data.extrusionSizes[i]).toBeCloseTo(0.44999, 5);
      expect(data.extrusionSizes[i + 1]).toBeCloseTo(0.16, 5);
    }
  });

  it('falls back to the print profile and layer spacing for missing or invalid sizes', () => {
    const data = parse(
      '; initial_layer_line_width = 0.55', '; line_width = 0.46',
      'G0 X10 Y10 Z0.24', 'G1 X20 E1', '; LINE_WIDTH: Infinity', '; HEIGHT: -5',
      'G0 Z0.42', 'G1 X25 E1', '; WIDTH: 0.38', '; HEIGHT: 0.16', 'G1 Y15 E1',
    );
    expect(data.extrusionSizes).toEqual(new Float32Array([0.55, 0.24, 0.46, 0.18, 0.38, 0.16]));
  });

  it('keeps vertex streams aligned when scrubbing one layer and then showing the whole print', () => {
    const data = parse(
      'G0 X10 Y10 Z0.2', 'G1 X20 E1', 'G1 Y20 E1',
      'G0 X30 Y15 Z0.4', '; WIDTH: 0.54', 'G1 X50 E1',
    );
    const mesh = new ExtrusionMesh(data, 'feature', []);
    const geometry = mesh.geometry;
    expect(geometry.instanceCount).toBe(3);
    expect(geometry.getAttribute('joins').getY(0)).toBe(-1);
    expect(geometry.getAttribute('joins').getX(1)).toBe(1);
    const layer = data.layers[1];
    mesh.setVertexRange(layer.extrudeVertexStart, layer.extrudeVertexCount);
    expect(geometry.instanceCount).toBe(1);
    expect(geometry.getAttribute('pathStart').getX(0)).toBe(30);
    expect(geometry.getAttribute('pathEnd').getX(0)).toBe(50);
    expect(geometry.getAttribute('pathSize').getX(0)).toBeCloseTo(0.54);
    expect(geometry.getAttribute('joins').getX(0)).toBe(0);
    mesh.setVertexRange(0, 6);
    expect(geometry.instanceCount).toBe(3);
    expect(geometry.getAttribute('pathStart').getX(0)).toBe(10);
    mesh.geometry.dispose();
    mesh.material.dispose();
  });
});
