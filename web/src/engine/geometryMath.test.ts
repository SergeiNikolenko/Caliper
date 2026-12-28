import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  analyzeObjectGeometry,
  angleBetween3Points,
  buildOverhangGeometry,
  distance3D,
  fitCircle3Points,
  isManifoldSolidCapEligible,
} from './geometryMath';
import {
  computeFitDistance,
  computeTurntableOrbit,
  mapClientToViewport,
} from './viewportMath';

describe('geometryMath and viewportMath', () => {
  it('analyzes a watertight 10 mm cube accurately', () => {
    const geo = new THREE.BoxGeometry(10, 10, 10);
    const mesh = new THREE.Mesh(geo);
    const stats = analyzeObjectGeometry(mesh);
    expect(stats.dimensionsMm).toEqual([10, 10, 10]);
    expect(stats.volumeCm3).toBeCloseTo(1.0, 2);
    expect(stats.surfaceAreaCm2).toBeCloseTo(6.0, 1);
    expect(stats.manifold.status).toBe('watertight');
    expect(stats.manifold.checked).toBe(true);
    expect(stats.manifold.watertight).toBe(true);
    expect(stats.manifold.openEdges).toBe(0);
    expect(stats.manifold.invertedWinding).toBe(false);
    expect(isManifoldSolidCapEligible(stats.manifold, false)).toBe(true);
    geo.dispose();
  });

  it('marks >250k open flat plane as unchecked and omits volume instead of false watertight', () => {
    const triCount = 250_500;
    const positions = new Float32Array(triCount * 9);
    for (let i = 0; i < triCount; i++) {
      const x = i % 500;
      const y = Math.floor(i / 500);
      const o = i * 9;
      positions[o] = x; positions[o + 1] = y; positions[o + 2] = 0;
      positions[o + 3] = x + 1; positions[o + 4] = y; positions[o + 5] = 0;
      positions[o + 6] = x; positions[o + 7] = y + 1; positions[o + 8] = 0;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const mesh = new THREE.Mesh(geo);
    const stats = analyzeObjectGeometry(mesh);
    expect(stats.manifold.checked).toBe(false);
    expect(stats.manifold.status).toBe('unchecked');
    expect(stats.manifold.watertight).toBeNull();
    expect(stats.volumeCm3).toBeNull();
    expect(isManifoldSolidCapEligible(stats.manifold, false)).toBe(false);
    geo.dispose();
  });

  it('omits volume for open surfaces, inverted winding solids, and point clouds', () => {
    // Open plane
    const planeGeo = new THREE.PlaneGeometry(20, 20);
    const planeStats = analyzeObjectGeometry(new THREE.Mesh(planeGeo));
    expect(planeStats.manifold.status).toBe('open');
    expect(planeStats.manifold.watertight).toBe(false);
    expect(planeStats.volumeCm3).toBeNull();
    planeGeo.dispose();

    // Inverted winding cube
    const boxGeo = new THREE.BoxGeometry(10, 10, 10);
    const idx = boxGeo.getIndex()!;
    for (let i = 0; i < idx.count; i += 3) {
      const b = idx.getX(i + 1);
      const c = idx.getX(i + 2);
      idx.setX(i + 1, c);
      idx.setX(i + 2, b);
    }
    const invStats = analyzeObjectGeometry(new THREE.Mesh(boxGeo));
    expect(invStats.manifold.watertight).toBe(true);
    expect(invStats.manifold.invertedWinding).toBe(true);
    expect(invStats.volumeCm3).toBeNull();
    expect(isManifoldSolidCapEligible(invStats.manifold, false)).toBe(false);
    boxGeo.dispose();

    // Point cloud
    const ptGeo = new THREE.BufferGeometry();
    ptGeo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 10, 0, 0, 0, 10, 5], 3));
    const ptStats = analyzeObjectGeometry(new THREE.Points(ptGeo));
    expect(ptStats.manifold.status).toBe('inapplicable');
    expect(ptStats.volumeCm3).toBeNull();
    expect(ptStats.surfaceAreaCm2).toBeNull();
    ptGeo.dispose();
  });

  it('detects downward-facing overhang triangles above the build plate', () => {
    const geo = new THREE.BufferGeometry();
    // Horizontal roof underside at z=18 with downward (-Z) normal.
    geo.setAttribute('position', new THREE.Float32BufferAttribute([
      0, 0, 18,
      0, 10, 18,
      10, 0, 18,
    ], 3));
    const mesh = new THREE.Mesh(geo);
    const ov = buildOverhangGeometry(mesh, 45, 'z', 0);
    expect(ov).not.toBeNull();
    expect(ov!.getAttribute('position').count).toBe(3);
    ov!.dispose();
    geo.dispose();
  });

  it('computes distance, angle, and 3-point circle diameter accurately', () => {
    expect(distance3D([0, 0, 0], [3, 4, 0])).toBeCloseTo(5, 5);
    expect(angleBetween3Points([1, 0, 0], [0, 0, 0], [0, 1, 0])).toBeCloseTo(90, 5);
    const fit = fitCircle3Points([10, 0, 0], [0, 10, 0], [-10, 0, 0]);
    expect(fit?.diameter).toBeCloseTo(20, 4);
  });

  it('orbits smoothly from exact top and bottom poles without locking', () => {
    const cam = new THREE.PerspectiveCamera(38, 1, 0.1, 1000);
    cam.position.set(0, 0, 60);
    cam.up.set(0, 1, 0);
    cam.lookAt(0, 0, 0);
    const next = computeTurntableOrbit(
      cam.position.clone(),
      cam.quaternion,
      new THREE.Vector3(0, 0, 1),
      40,
      -60,
    );
    expect(Math.hypot(next.offset.x, next.offset.y)).toBeGreaterThan(5);
    expect(next.offset.length()).toBeCloseTo(60, 3);
  });

  it('accounts for narrow horizontal aspect ratio in fitView and isolates split halves', () => {
    const wide = computeFitDistance(50, 38, 1.5);
    const narrow = computeFitDistance(50, 38, 0.5);
    expect(narrow.dist).toBeGreaterThan(wide.dist * 1.85);
    expect(narrow.orthoHalfHeight).toBeGreaterThan(wide.orthoHalfHeight * 1.5);

    const rect = { left: 0, top: 0, width: 800, height: 600 };
    const leftHit = mapClientToViewport(200, 300, rect, true);
    const rightHit = mapClientToViewport(600, 300, rect, true);
    expect(leftHit.side).toBe('primary');
    expect(leftHit.viewWidth).toBe(400);
    expect(leftHit.ndc.x).toBeCloseTo(0, 4);
    expect(rightHit.side).toBe('compare');
    expect(rightHit.viewLeft).toBe(400);
    expect(rightHit.ndc.x).toBeCloseTo(0, 4);
  });
});
