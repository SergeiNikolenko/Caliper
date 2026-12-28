import * as THREE from 'three';
import type { GcodeColorMode, GcodeToolpathData } from '../types';

function buildJoins(positions: Float32Array): Float32Array {
  const joins = new Float32Array(positions.length / 3);
  for (let i = 6; i < positions.length; i += 6) {
    if (positions[i - 3] !== positions[i] || positions[i - 2] !== positions[i + 1] || positions[i - 1] !== positions[i + 2]) continue;
    const ax = positions[i] - positions[i - 6], ay = positions[i + 1] - positions[i - 5];
    const bx = positions[i + 3] - positions[i], by = positions[i + 4] - positions[i + 1];
    const denom = Math.sqrt((ax * ax + ay * ay) * (bx * bx + by * by)) + ax * bx + ay * by;
    if (denom <= 1e-8) continue;
    const turn = Math.max(-1, Math.min(1, (ax * by - ay * bx) / denom));
    joins[i / 3 - 1] = -turn;
    joins[i / 3] = turn;
  }
  return joins;
}

function profileGeometry(): THREE.InstancedBufferGeometry {
  const geometry = new THREE.InstancedBufferGeometry();
  const vertices: number[] = [], indices: number[] = [];
  const profile = [[1, 0], [0.76, 0.8], [0, 1], [-0.76, 0.8], [-1, 0], [-0.76, -0.8], [0, -1], [0.76, -0.8]];
  const n = profile.length;
  for (const end of [0, 1]) {
    for (const [x, y] of profile) vertices.push(x, y, end);
  }
  for (let i = 0; i < n; i++) {
    const next = (i + 1) % n;
    indices.push(i, next, i + n, next, next + n, i + n);
    if (i > 0 && i < n - 1) indices.push(0, next, i, n, i + n, next + n);
  }
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  geometry.setIndex(indices);
  return geometry;
}

const vertexShader = `
  #include <clipping_planes_pars_vertex>
  attribute vec3 pathStart, pathEnd, featureColor, filamentColor;
  attribute vec2 pathSize, joins;
  uniform bool filament;
  varying vec3 surfaceNormal, plasticColor;
  void main() {
    vec2 delta = pathEnd.xy - pathStart.xy;
    float len = length(delta);
    vec2 tangent = delta / max(len, 0.000001);
    vec2 side = vec2(-tangent.y, tangent.x);
    float crossOffset = 0.5 * pathSize.x * position.x;
    float along = mix(joins.x, joins.y, position.z) * crossOffset;
    vec3 p = mix(pathStart, pathEnd, position.z);
    p.xy += side * crossOffset + tangent * clamp(along, -0.48 * len, 0.48 * len);
    p.z += (position.y - 1.0) * pathSize.y * 0.5;
    surfaceNormal = normalMatrix * vec3(side * position.x, position.y);
    plasticColor = filament ? filamentColor : featureColor;
    vec4 mvPosition = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mvPosition;
    #include <clipping_planes_vertex>
  }
`;

const fragmentShader = `
  #include <clipping_planes_pars_fragment>
  varying vec3 surfaceNormal, plasticColor;
  void main() {
    #include <clipping_planes_fragment>
    vec3 n = normalize(surfaceNormal);
    vec3 light = normalize(vec3(-0.35, 0.58, 0.8));
    float diffuse = 0.48 + 0.62 * max(dot(n, light), 0.0);
    float shine = 0.09 * pow(max(dot(n, normalize(light + vec3(0.,0.,1.))), 0.0), 18.0);
    gl_FragColor = vec4(plasticColor * diffuse + vec3(shine), 1.0);
    #include <colorspace_fragment>
  }
`;

export class ExtrusionMesh extends THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial> {
  private readonly streams: Record<string, THREE.InstancedInterleavedBuffer>;
  private first = -1;

  constructor(data: GcodeToolpathData, mode: GcodeColorMode, planes: THREE.Plane[]) {
    super(profileGeometry(), new THREE.ShaderMaterial({
      clipping: true, clippingPlanes: planes, vertexShader, fragmentShader,
      uniforms: { filament: { value: mode === 'filament' } },
    }));
    this.frustumCulled = false;
    this.streams = {
      pathStart: new THREE.InstancedInterleavedBuffer(data.extrudePositions, 6),
      pathSize: new THREE.InstancedInterleavedBuffer(data.extrusionSizes, 2),
      joins: new THREE.InstancedInterleavedBuffer(buildJoins(data.extrudePositions), 2),
      featureColor: new THREE.InstancedInterleavedBuffer(data.extrudeFeatureColors, 6),
      filamentColor: new THREE.InstancedInterleavedBuffer(data.extrudeFilamentColors, 6),
    };
    this.setVertexRange(0, data.extrudePositions.length / 3);
  }

  setVertexRange(start: number, count: number): void {
    this.geometry.instanceCount = count / 2;
    const first = start / 2;
    if (this.first === first) return;
    this.first = first;
    for (const [name, stream] of Object.entries(this.streams)) {
      const offset = first * stream.stride;
      this.geometry.setAttribute(name, new THREE.InterleavedBufferAttribute(stream, Math.min(stream.stride, 3), offset));
      if (name === 'pathStart') this.geometry.setAttribute('pathEnd', new THREE.InterleavedBufferAttribute(stream, 3, offset + 3));
    }
  }
}
