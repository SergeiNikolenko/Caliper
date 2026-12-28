import * as THREE from 'three';
import type { BaselineMaterialEntry, LoadedModel } from '../types';

export interface ViewportHitRegion {
  ndc: THREE.Vector2;
  side: 'primary' | 'compare';
  viewLeft: number;
  viewWidth: number;
}

export function mapClientToViewport(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  isSplit: boolean,
): ViewportHitRegion {
  const localX = clientX - rect.left;
  const localY = clientY - rect.top;
  let side: 'primary' | 'compare' = 'primary';
  let viewLeft = 0;
  let viewWidth = Math.max(rect.width, 1);

  if (isSplit && rect.width > 1) {
    const half = Math.floor(rect.width / 2);
    if (localX >= half) {
      side = 'compare';
      viewLeft = half;
      viewWidth = Math.max(rect.width - half, 1);
    } else {
      side = 'primary';
      viewLeft = 0;
      viewWidth = Math.max(half, 1);
    }
  }

  const nx = ((localX - viewLeft) / viewWidth) * 2 - 1;
  const ny = -(localY / Math.max(rect.height, 1)) * 2 + 1;
  return {
    ndc: new THREE.Vector2(nx, ny),
    side,
    viewLeft,
    viewWidth,
  };
}

export function computeFitDistance(
  radius: number,
  perspFovDeg: number,
  aspect: number,
  margin = 1.18,
): { dist: number; orthoHalfHeight: number } {
  const safeRadius = Math.max(radius, 1);
  const safeAspect = Math.max(aspect, 0.1);
  const vFov = THREE.MathUtils.degToRad(perspFovDeg);
  const hFov = 2 * Math.atan(Math.tan(vFov * 0.5) * safeAspect);
  const limitingFov = Math.min(vFov, hFov);
  const dist = (safeRadius / Math.sin(limitingFov * 0.5)) * margin;
  const orthoHalfHeight = Math.max(safeRadius * margin, (safeRadius * margin) / safeAspect);
  return { dist, orthoHalfHeight };
}

export function computeTurntableOrbit(
  offset: THREE.Vector3,
  cameraQuaternion: THREE.Quaternion,
  worldUp: THREE.Vector3,
  dx: number,
  dy: number,
  rotSpeed = 0.0065,
): { offset: THREE.Vector3; up: THREE.Vector3 } {
  const next = offset.clone();
  const up = worldUp.clone().normalize();
  const len = next.length();
  if (len < 1e-6) {
    return { offset: next, up };
  }

  // Determine a non-degenerate horizontal pitch axis even when at the exact poles.
  let right = new THREE.Vector3().crossVectors(up, next);
  if (right.lengthSq() < 1e-8) {
    const camRight = new THREE.Vector3(1, 0, 0).applyQuaternion(cameraQuaternion);
    camRight.addScaledVector(up, -camRight.dot(up));
    if (camRight.lengthSq() >= 1e-8) {
      right.copy(camRight).normalize();
    } else {
      const fallback = Math.abs(up.x) < 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
      right.crossVectors(up, fallback).normalize();
    }
  } else {
    right.normalize();
  }

  const curAngle = next.angleTo(up);
  const nextAngle = THREE.MathUtils.clamp(curAngle - dy * rotSpeed, 0.015, Math.PI - 0.015);
  const deltaPitch = nextAngle - curAngle;
  if (Math.abs(deltaPitch) > 1e-8) {
    next.applyAxisAngle(right, deltaPitch);
  }
  if (Math.abs(dx) > 1e-8) {
    next.applyAxisAngle(up, -dx * rotSpeed);
  }
  next.setLength(len);
  return { offset: next, up };
}

export function applyBaselineMaterial(
  entry: BaselineMaterialEntry,
  clippingPlanes: THREE.Plane[],
  clipShadows: boolean,
): void {
  const mats = Array.isArray(entry.material) ? entry.material : [entry.material];
  mats.forEach((m, idx) => {
    m.clippingPlanes = clippingPlanes;
    m.clipShadows = clipShadows;
    if (
      m instanceof THREE.MeshStandardMaterial ||
      m instanceof THREE.MeshPhysicalMaterial ||
      m instanceof THREE.MeshPhongMaterial
    ) {
      m.emissive.setHex(entry.emissiveHex[idx] ?? 0);
      m.emissiveIntensity = entry.emissiveIntensity[idx] ?? 0;
    }
  });
}

export function restoreLoadedModelBaseline(model: LoadedModel): void {
  model.root.position.copy(model.baselineRootPosition);
  model.root.rotation.set(0, 0, 0);
  model.root.scale.set(1, 1, 1);

  for (const [id, obj] of model.partObjects.entries()) {
    obj.visible = true;
    const base = model.baselinePartTransforms.get(id);
    if (base) {
      obj.position.copy(base.position);
      obj.quaternion.copy(base.quaternion);
      obj.scale.copy(base.scale);
    }
  }

  model.root.traverse((obj) => {
    obj.visible = true;
    if (!(obj instanceof THREE.Mesh)) return;
    const entry = model.baselineMaterials.get(obj);
    if (!entry) return;
    obj.material = entry.material;
    applyBaselineMaterial(entry, [], false);
  });
  model.root.updateMatrixWorld(true);
}
