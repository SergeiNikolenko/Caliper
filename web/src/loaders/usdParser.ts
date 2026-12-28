import * as THREE from 'three';
import { attachNamedPart, isZipBytes, normalizeRelativePath, unzipBounded } from './archiveUtils';

const MAX_USD_TRIANGLES = 2_000_000;
const MAX_USD_VERTICES = 2_000_000;
const MAX_USD_PRIMS = 16_384;
const DEG2RAD = Math.PI / 180;

interface UsdPrim {
  kind: string;
  name: string;
  path: string;
  props: Map<string, string>;
  children: UsdPrim[];
}

function skipWsAndComments(src: string, pos: number): number {
  const n = src.length;
  while (pos < n) {
    const ch = src.charCodeAt(pos);
    if (ch <= 32) {
      pos++;
    } else if (ch === 35) {
      while (pos < n && src.charCodeAt(pos) !== 10) pos++;
    } else if (ch === 47 && pos + 1 < n && src.charCodeAt(pos + 1) === 47) {
      pos += 2;
      while (pos < n && src.charCodeAt(pos) !== 10) pos++;
    } else if (ch === 47 && pos + 1 < n && src.charCodeAt(pos + 1) === 42) {
      pos += 2;
      while (pos + 1 < n && !(src.charCodeAt(pos) === 42 && src.charCodeAt(pos + 1) === 47)) pos++;
      pos = Math.min(n, pos + 2);
    } else {
      break;
    }
  }
  return pos;
}

function skipBalanced(src: string, pos: number, openCh: number, closeCh: number): number {
  const n = src.length;
  let depth = 0;
  let quote = 0;
  while (pos < n) {
    const ch = src.charCodeAt(pos);
    if (quote) {
      if (ch === 92) {
        pos += 2;
        continue;
      }
      if (ch === quote) quote = 0;
      pos++;
      continue;
    }
    if (ch === 34 || ch === 39 || ch === 64) {
      quote = ch;
      pos++;
      continue;
    }
    if (ch === 35) {
      while (pos < n && src.charCodeAt(pos) !== 10) pos++;
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return pos + 1;
    }
    pos++;
  }
  return n;
}

function readQuotedString(src: string, pos: number): { value: string; next: number } | null {
  if (src.charCodeAt(pos) !== 34) return null;
  let i = pos + 1;
  let out = '';
  while (i < src.length) {
    const ch = src.charCodeAt(i);
    if (ch === 92 && i + 1 < src.length) {
      out += src[i + 1];
      i += 2;
      continue;
    }
    if (ch === 34) return { value: out, next: i + 1 };
    out += src[i++];
  }
  return { value: out, next: i };
}

function parseValue(src: string, pos: number): { value: string; next: number } {
  pos = skipWsAndComments(src, pos);
  const start = pos;
  const n = src.length;
  const ch = src.charCodeAt(pos);
  if (ch === 91) {
    const end = skipBalanced(src, pos, 91, 93);
    return { value: src.slice(start, end).trim(), next: end };
  }
  if (ch === 40) {
    const end = skipBalanced(src, pos, 40, 41);
    return { value: src.slice(start, end).trim(), next: end };
  }
  if (ch === 123) {
    const end = skipBalanced(src, pos, 123, 125);
    return { value: src.slice(start, end).trim(), next: end };
  }
  if (ch === 34) {
    const q = readQuotedString(src, pos);
    return q ? { value: '"' + q.value + '"', next: q.next } : { value: '', next: n };
  }
  if (ch === 64 || ch === 60) {
    const closeCode = ch === 64 ? 64 : 62;
    let i = pos + 1;
    while (i < n && src.charCodeAt(i) !== closeCode) i++;
    return { value: src.slice(start, Math.min(n, i + 1)), next: Math.min(n, i + 1) };
  }
  while (pos < n) {
    const c = src.charCodeAt(pos);
    if (c === 10 || c === 13 || c === 59 || c === 125 || c === 41 || c === 35) break;
    pos++;
  }
  return { value: src.slice(start, pos).trim(), next: pos };
}

function parseUsdaStage(text: string): { metersPerUnit: number; upAxis: 'Y' | 'Z'; children: UsdPrim[] } {
  let metersPerUnit = 0.01;
  let upAxis: 'Y' | 'Z' = 'Y';
  let pos = skipWsAndComments(text, 0);
  if (text.charCodeAt(pos) === 40) {
    const end = skipBalanced(text, pos, 40, 41);
    const meta = text.slice(pos + 1, end - 1);
    const mpuMatch = /metersPerUnit\s*=\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(meta);
    if (mpuMatch) {
      const v = Number(mpuMatch[1]);
      if (Number.isFinite(v) && v > 0) metersPerUnit = v;
    }
    const axisMatch = /upAxis\s*=\s*"([YZyz])"/.exec(meta);
    if (axisMatch) {
      upAxis = axisMatch[1].toUpperCase() === 'Z' ? 'Z' : 'Y';
    }
    pos = end;
  }

  let primCount = 0;

  const parseBlockBody = (startPos: number, endPos: number, parentPath: string, props: Map<string, string>, children: UsdPrim[]) => {
    let i = startPos;
    while (i < endPos) {
      i = skipWsAndComments(text, i);
      if (i >= endPos) break;
      const ch = text.charCodeAt(i);
      if (ch === 125) break;

      const primMatch = /^(def|over|class)\b/.exec(text.slice(i, Math.min(endPos, i + 16)));
      if (primMatch) {
        const kw = primMatch[1];
        i = skipWsAndComments(text, i + kw.length);
        let kind = '';
        if (text.charCodeAt(i) !== 34) {
          const kStart = i;
          while (i < endPos && /[A-Za-z0-9_:]/.test(text[i])) i++;
          kind = text.slice(kStart, i);
          i = skipWsAndComments(text, i);
        }
        const nameRes = readQuotedString(text, i);
        if (!nameRes) {
          i++;
          continue;
        }
        const name = nameRes.value;
        i = skipWsAndComments(text, nameRes.next);
        if (i < endPos && text.charCodeAt(i) === 40) {
          i = skipBalanced(text, i, 40, 41);
          i = skipWsAndComments(text, i);
        }
        if (i < endPos && text.charCodeAt(i) === 123) {
          const bodyEnd = skipBalanced(text, i, 123, 125);
          if (kw === 'def') {
            primCount++;
            if (primCount > MAX_USD_PRIMS) {
              throw new Error('Input exceeds safety limits.');
            }
            const primPath = parentPath + '/' + name;
            const prim: UsdPrim = { kind, name, path: primPath, props: new Map(), children: [] };
            parseBlockBody(i + 1, bodyEnd - 1, primPath, prim.props, prim.children);
            children.push(prim);
          }
          i = bodyEnd;
          continue;
        }
        continue;
      }

      const stmtStart = i;
      while (i < endPos) {
        const c = text.charCodeAt(i);
        if (c === 61 || c === 10 || c === 13 || c === 123 || c === 125 || c === 40) break;
        i++;
      }
      const lhsRaw = text.slice(stmtStart, i).trim();
      if (i >= endPos) break;
      const delim = text.charCodeAt(i);
      if (delim === 61) {
        const val = parseValue(text, i + 1);
        i = skipWsAndComments(text, val.next);
        if (i < endPos && text.charCodeAt(i) === 40) {
          i = skipBalanced(text, i, 40, 41);
        }
        const tokens = lhsRaw.split(/\s+/);
        const propName = tokens[tokens.length - 1] || '';
        if (propName) {
          props.set(propName, val.value);
        }
      } else if (delim === 40) {
        i = skipBalanced(text, i, 40, 41);
      } else if (delim === 123) {
        i = skipBalanced(text, i, 123, 125);
      } else {
        i++;
      }
    }
  };

  const rootProps = new Map<string, string>();
  const children: UsdPrim[] = [];
  parseBlockBody(pos, text.length, '', rootProps, children);
  return { metersPerUnit, upAxis, children };
}

function extractNumbers(raw: string | undefined): number[] {
  if (!raw) return [];
  const matches = raw.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g);
  if (!matches) return [];
  const out = new Array<number>(matches.length);
  for (let i = 0; i < matches.length; i++) {
    const v = Number(matches[i]);
    if (!Number.isFinite(v)) throw new Error('Model contains non-finite vertex coordinates.');
    out[i] = v;
  }
  return out;
}

function extractQuotedList(raw: string | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  const re = /"([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) out.push(m[1]);
  return out;
}

function applyXformOps(obj: THREE.Object3D, props: Map<string, string>): void {
  const order = extractQuotedList(props.get('xformOpOrder'));
  const ops = order.length > 0
    ? order
    : Array.from(props.keys()).filter((k) => k.startsWith('xformOp:'));
  if (ops.length === 0) return;

  const combined = new THREE.Matrix4();
  const tmp = new THREE.Matrix4();

  for (const op of ops) {
    const raw = props.get(op);
    if (!raw) continue;
    const nums = extractNumbers(raw);
    tmp.identity();

    if (op === 'xformOp:transform' || op.startsWith('xformOp:transform:')) {
      if (nums.length >= 16) {
        tmp.set(
          nums[0], nums[4], nums[8], nums[12],
          nums[1], nums[5], nums[9], nums[13],
          nums[2], nums[6], nums[10], nums[14],
          nums[3], nums[7], nums[11], nums[15],
        );
        combined.multiply(tmp);
      }
    } else if (op === 'xformOp:translate' || op.startsWith('xformOp:translate:')) {
      if (nums.length >= 3) {
        tmp.makeTranslation(nums[0], nums[1], nums[2]);
        combined.multiply(tmp);
      }
    } else if (op === 'xformOp:scale' || op.startsWith('xformOp:scale:')) {
      if (nums.length >= 3) {
        tmp.makeScale(nums[0], nums[1], nums[2]);
        combined.multiply(tmp);
      }
    } else if (op === 'xformOp:orient' || op.startsWith('xformOp:orient:')) {
      if (nums.length >= 4) {
        const q = new THREE.Quaternion(nums[1], nums[2], nums[3], nums[0]).normalize();
        tmp.makeRotationFromQuaternion(q);
        combined.multiply(tmp);
      }
    } else if (op.startsWith('xformOp:rotateX') && !op.startsWith('xformOp:rotateXY') && !op.startsWith('xformOp:rotateXZ')) {
      if (nums.length >= 1) {
        tmp.makeRotationX(nums[0] * DEG2RAD);
        combined.multiply(tmp);
      }
    } else if (op.startsWith('xformOp:rotateY') && !op.startsWith('xformOp:rotateYX') && !op.startsWith('xformOp:rotateYZ')) {
      if (nums.length >= 1) {
        tmp.makeRotationY(nums[0] * DEG2RAD);
        combined.multiply(tmp);
      }
    } else if (op.startsWith('xformOp:rotateZ') && !op.startsWith('xformOp:rotateZX') && !op.startsWith('xformOp:rotateZY')) {
      if (nums.length >= 1) {
        tmp.makeRotationZ(nums[0] * DEG2RAD);
        combined.multiply(tmp);
      }
    } else if (/^xformOp:rotate([XYZ]{3})(?::|$)/.test(op)) {
      const m = /^xformOp:rotate([XYZ]{3})/.exec(op)!;
      if (nums.length >= 3) {
        // USD rotateABC applies A then B then C (M = Mc * Mb * Ma), which equals Three.js Euler order CBA.
        const revOrder = (m[1][2] + m[1][1] + m[1][0]) as THREE.EulerOrder;
        const e = new THREE.Euler(nums[0] * DEG2RAD, nums[1] * DEG2RAD, nums[2] * DEG2RAD, revOrder);
        tmp.makeRotationFromEuler(e);
        combined.multiply(tmp);
      }
    }
  }

  combined.decompose(obj.position, obj.quaternion, obj.scale);
}

function collectMaterials(
  prims: UsdPrim[],
  textureUrls: Map<string, string>,
): { byPath: Map<string, THREE.MeshStandardMaterial>; byName: Map<string, THREE.MeshStandardMaterial> } {
  const byPath = new Map<string, THREE.MeshStandardMaterial>();
  const byName = new Map<string, THREE.MeshStandardMaterial>();
  const texLoader = new THREE.TextureLoader();

  const visit = (prim: UsdPrim) => {
    if (prim.kind === 'Material') {
      const mat = new THREE.MeshStandardMaterial({
        name: prim.name,
        color: 0xb8bec8,
        roughness: 0.52,
        metalness: 0.08,
        side: THREE.DoubleSide,
      });
      const shaders = prim.children.filter((c) => c.kind === 'Shader');
      const surface = shaders.find((s) => (s.props.get('info:id') || '').includes('UsdPreviewSurface')) || shaders[0];
      if (surface) {
        const dcConn = surface.props.get('inputs:diffuseColor.connect');
        if (dcConn) {
          const texShaderName = /\/([^/.>]+)\.outputs:/.exec(dcConn)?.[1];
          const texShader = shaders.find((s) => s.name === texShaderName);
          const rawFile = texShader?.props.get('inputs:file')?.replace(/^@|@$/g, '').trim() || '';
          const norm = normalizeRelativePath('', rawFile);
          if (norm && textureUrls.has(norm)) {
            const tex = texLoader.load(textureUrls.get(norm)!);
            tex.colorSpace = THREE.SRGBColorSpace;
            mat.map = tex;
            mat.color.setHex(0xffffff);
          }
        } else {
          const dc = extractNumbers(surface.props.get('inputs:diffuseColor'));
          if (dc.length >= 3) {
            mat.color.setRGB(
              Math.min(1, Math.max(0, dc[0])),
              Math.min(1, Math.max(0, dc[1])),
              Math.min(1, Math.max(0, dc[2])),
            );
          }
        }
        const met = extractNumbers(surface.props.get('inputs:metallic'));
        if (met.length >= 1) mat.metalness = Math.min(1, Math.max(0, met[0]));
        const rough = extractNumbers(surface.props.get('inputs:roughness'));
        if (rough.length >= 1) mat.roughness = Math.min(1, Math.max(0.04, rough[0]));
        const op = extractNumbers(surface.props.get('inputs:opacity'));
        if (op.length >= 1 && op[0] < 0.999) {
          mat.transparent = true;
          mat.opacity = Math.min(1, Math.max(0.05, op[0]));
        }
      }
      byPath.set(prim.path, mat);
      if (!byName.has(prim.name)) byName.set(prim.name, mat);
    }
    for (const child of prim.children) visit(child);
  };

  for (const p of prims) visit(p);
  return { byPath, byName };
}

function buildUsdMeshGeometry(prim: UsdPrim, budget: { verts: number; tris: number }): THREE.BufferGeometry | null {
  const pts = extractNumbers(prim.props.get('points'));
  const counts = extractNumbers(prim.props.get('faceVertexCounts'));
  const rawIdx = extractNumbers(prim.props.get('faceVertexIndices'));
  if (pts.length < 9 || counts.length === 0 || rawIdx.length < 3) return null;

  const vertCount = Math.floor(pts.length / 3);
  if (vertCount > MAX_USD_VERTICES || budget.verts + vertCount > MAX_USD_VERTICES) {
    throw new Error('Input exceeds safety limits.');
  }
  budget.verts += vertCount;

  const triIndices: number[] = [];
  let offset = 0;
  for (let i = 0; i < counts.length; i++) {
    const c = Math.trunc(counts[i]);
    if (c < 0 || offset + c > rawIdx.length) break;
    if (c >= 3) {
      const i0 = Math.trunc(rawIdx[offset]);
      if (i0 >= 0 && i0 < vertCount) {
        for (let k = 1; k + 1 < c; k++) {
          const ia = Math.trunc(rawIdx[offset + k]);
          const ib = Math.trunc(rawIdx[offset + k + 1]);
          if (ia >= 0 && ia < vertCount && ib >= 0 && ib < vertCount) {
            budget.tris++;
            if (budget.tris > MAX_USD_TRIANGLES) {
              throw new Error('Input exceeds safety limits.');
            }
            triIndices.push(i0, ia, ib);
          }
        }
      }
    }
    offset += c;
  }
  if (triIndices.length < 3) return null;

  const posArr = new Float32Array(vertCount * 3);
  for (let i = 0; i < vertCount * 3; i++) posArr[i] = pts[i];
  const indexed = new THREE.BufferGeometry();
  indexed.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
  indexed.setIndex(triIndices);
  const flatGeo = indexed.toNonIndexed();
  indexed.dispose();
  flatGeo.computeVertexNormals();
  return flatGeo;
}

export function parseUSDArchiveOrText(
  bytes: Uint8Array,
  blobUrls: string[],
): { root: THREE.Group; partObjects: Map<string, THREE.Object3D> } {
  const head = new TextDecoder('ascii', { fatal: false }).decode(bytes.subarray(0, 16));
  if (head.startsWith('PXR-USDC')) {
    throw new Error('binary USD (.usdc/.usdz) requires CALIPER_ALLOW_BLENDER_CLI=1 with local Blender or ASCII .usda/.glb export.');
  }

  let usdaText = '';
  const textureUrls = new Map<string, string>();
  if (isZipBytes(bytes)) {
    const zip = unzipBounded(bytes, 'USDZ');
    let rootEntry: [string, Uint8Array] | null = null;
    for (const [rawName, data] of Object.entries(zip)) {
      if (rawName.endsWith('/') || data.byteLength === 0) continue;
      const norm = normalizeRelativePath('', rawName);
      if (!norm) continue;
      const low = norm.toLowerCase();
      if (low.endsWith('.usdc')) {
        throw new Error('binary USD (.usdc/.usdz) requires CALIPER_ALLOW_BLENDER_CLI=1 with local Blender or ASCII .usda/.glb export.');
      }
      if (low.endsWith('.usd') || low.endsWith('.usda')) {
        const magic = new TextDecoder('ascii', { fatal: false }).decode(data.subarray(0, 8));
        if (magic === 'PXR-USDC') {
          throw new Error('binary USD (.usdc/.usdz) requires CALIPER_ALLOW_BLENDER_CLI=1 with local Blender or ASCII .usda/.glb export.');
        }
        if (!rootEntry) rootEntry = [norm, data];
      } else if (low.endsWith('.png') || low.endsWith('.jpg') || low.endsWith('.jpeg') || low.endsWith('.webp')) {
        const mime = low.endsWith('.png') ? 'image/png' : low.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
        const copy = new Uint8Array(data.byteLength);
        copy.set(data);
        const url = URL.createObjectURL(new Blob([copy as BlobPart], { type: mime }));
        blobUrls.push(url);
        textureUrls.set(norm, url);
      }
    }
    if (!rootEntry) {
      throw new Error('USDZ archive contains no USD scene.');
    }
    usdaText = new TextDecoder('utf-8', { fatal: false }).decode(rootEntry[1]);
  } else {
    if (!head.includes('#usda')) {
      throw new Error('Invalid USDA file header.');
    }
    usdaText = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }

  const stage = parseUsdaStage(usdaText);
  const { byPath, byName } = collectMaterials(stage.children, textureUrls);
  const root = new THREE.Group();
  const unitGroup = new THREE.Group();
  unitGroup.name = 'usd-stage-scale';
  const mmScale = stage.metersPerUnit * 1000;
  unitGroup.scale.setScalar(mmScale);
  if (stage.upAxis === 'Y') {
    unitGroup.rotation.x = Math.PI / 2;
  }
  root.add(unitGroup);

  const partObjects = new Map<string, THREE.Object3D>();
  const budget = { verts: 0, tris: 0 };
  let meshIdx = 0;

  const buildTree = (prim: UsdPrim, parentObj: THREE.Object3D, parentXformName: string) => {
    if (prim.kind === 'Material' || prim.kind === 'Shader') return;
    if (prim.kind === 'Mesh') {
      const geo = buildUsdMeshGeometry(prim, budget);
      if (!geo) return;
      const binding = prim.props.get('material:binding')?.replace(/^<|>$/g, '').trim() || '';
      const leafMat = binding ? binding.split('/').pop() || '' : '';
      const mat = (binding && byPath.get(binding)) || (leafMat && byName.get(leafMat)) || new THREE.MeshStandardMaterial({
        color: 0x9ea8b8,
        roughness: 0.54,
        metalness: 0.08,
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(geo, mat);
      applyXformOps(mesh, prim.props);
      const displayName = parentXformName && parentXformName !== 'root' ? parentXformName : (prim.name || `USD Mesh ${meshIdx + 1}`);
      const partId = `usd-${meshIdx++}`;
      attachNamedPart(parentObj, partObjects, mesh, partId, displayName);
      return;
    }

    const group = new THREE.Group();
    group.name = prim.name;
    applyXformOps(group, prim.props);
    parentObj.add(group);
    const directMeshes = prim.children.filter((c) => c.kind === 'Mesh');
    const passName = prim.kind === 'Xform' && directMeshes.length === 1 ? prim.name : '';
    for (const child of prim.children) {
      buildTree(child, group, passName);
    }
  };

  for (const child of stage.children) {
    buildTree(child, unitGroup, '');
  }
  if (partObjects.size === 0) {
    throw new Error('Could not parse 3D file.');
  }
  root.updateMatrixWorld(true);
  return { root, partObjects };
}

