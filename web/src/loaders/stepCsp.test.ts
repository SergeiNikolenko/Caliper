import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { rewriteEmbindForCsp } from '../../../scripts/copy-wasm-assets.mjs';

describe('OpenCASCADE WASM strict CSP compliance', () => {
  it('rewrites Embind without dynamic code generation and tessellates sample-block.step with codeGeneration.strings=false', async () => {
    const root = path.resolve(process.cwd(), '..');
    const rawJs = readFileSync(path.join(root, 'web', 'node_modules', 'occt-import-js', 'dist', 'occt-import-js.js'), 'utf8');
    const safeJs = rewriteEmbindForCsp(rawJs);
    expect(safeJs).not.toMatch(/\bnew\s+Function\b|\bFunction\s*\(|\beval\s*\(|newFunc\s*\(\s*Function/u);
    expect(() => rewriteEmbindForCsp(rawJs + ';new Function("return 1")')).toThrow();

    const wasmBytes = readFileSync(path.join(root, 'web', 'node_modules', 'occt-import-js', 'dist', 'occt-import-js.wasm'));
    const stepBytes = new Uint8Array(readFileSync(path.join(root, 'testdata', 'sample-block.step')));

    const sandbox: Record<string, unknown> = {
      console,
      TextDecoder,
      TextEncoder,
      WebAssembly,
      setTimeout,
      clearTimeout,
      Uint8Array,
      Int32Array,
      Uint32Array,
      Float32Array,
      Float64Array,
      ArrayBuffer,
      DataView,
      Math,
      Date,
      performance,
    };
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;

    const ctx = createContext(sandbox, { codeGeneration: { strings: false, wasm: true } });
    const init = runInContext(safeJs + ';occtimportjs;', ctx) as (opts: { wasmBinary: Uint8Array }) => Promise<{
      ReadStepFile: (buf: Uint8Array, params: unknown) => {
        success: boolean;
        meshes: Array<{ attributes: { position: { array: number[] } } }>;
      };
    }>;

    const occt = await init({ wasmBinary: new Uint8Array(wasmBytes) });
    const res = occt.ReadStepFile(stepBytes, { linearUnit: 'millimeter', linearDeflection: 0.12, angularDeflection: 0.35 });
    expect(res.success).toBe(true);
    expect(res.meshes.length).toBeGreaterThan(0);
    expect(res.meshes[0].attributes.position.array.length).toBeGreaterThanOrEqual(9);
  }, 30_000);
});
