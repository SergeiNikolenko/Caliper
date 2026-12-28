import * as THREE from 'three';
import type { ThreeMFMetadata } from '../types';
import { parse3MFData, type Parsed3MFData } from './threeMfParser';

export interface Parsed3MFResult {
  root: THREE.Group;
  partObjects: Map<string, THREE.Object3D>;
  metadata: ThreeMFMetadata;
  preserveBedCoordinates: boolean;
}

function parseHexColor(raw: string | undefined): THREE.Color | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^#/, '');
  if (/^[0-9a-f]{6}$/i.test(cleaned)) {
    return new THREE.Color(`#${cleaned}`);
  }
  if (/^[0-9a-f]{8}$/i.test(cleaned)) {
    return new THREE.Color(`#${cleaned.slice(0, 6)}`);
  }
  return null;
}

export function assemble3MF(data: Parsed3MFData): Parsed3MFResult {
  const root = new THREE.Group();
  const partObjects = new Map<string, THREE.Object3D>();

  for (const part of data.parts) {
    const partGroup = new THREE.Group();
    for (const chunk of part.meshes) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(chunk.positions, 3));
      geo.computeVertexNormals();
      const color = parseHexColor(chunk.color || part.color) ?? new THREE.Color(0x9ea8b8);
      const mat = new THREE.MeshStandardMaterial({
        color,
        roughness: 0.56,
        metalness: 0.08,
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.userData.sourceColor = `#${color.getHexString()}`;
      partGroup.add(mesh);
    }
    partGroup.name = part.name;
    partGroup.userData.partId = part.id;
    partGroup.userData.partName = part.name;
    partGroup.userData.objectId = part.objectId;
    partGroup.userData.extruder = part.extruder;
    partGroup.userData.plateId = part.plateId;
    partGroup.userData.color = part.color;
    root.add(partGroup);
    partObjects.set(part.id, partGroup);
  }

  return {
    root,
    partObjects,
    metadata: data.metadata,
    preserveBedCoordinates: data.preserveBedCoordinates,
  };
}

export function parse3MF(bytes: Uint8Array): Parsed3MFResult {
  return assemble3MF(parse3MFData(bytes));
}
