import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { viteSingleFile } from 'vite-plugin-singlefile';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

function collectBundledPackagesPlugin() {
  const packages = new Set<string>();
  return {
    name: 'collect-bundled-packages',
    generateBundle(_options: unknown, bundle: Record<string, { type: string; modules?: Record<string, unknown> }>) {
      for (const item of Object.values(bundle)) {
        if (item.type !== 'chunk' || !item.modules) continue;
        for (const id of Object.keys(item.modules)) {
          const norm = id.replace(/\\/g, '/');
          const idx = norm.lastIndexOf('/node_modules/');
          if (idx < 0) continue;
          const rest = norm.slice(idx + '/node_modules/'.length);
          const parts = rest.split('/');
          const pkgName = parts[0].startsWith('@') && parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
          if (pkgName && !pkgName.startsWith('.')) packages.add(pkgName);
        }
      }
      mkdirSync(path.resolve('dist'), { recursive: true });
      writeFileSync(
        path.resolve('dist/bundled-packages.json'),
        JSON.stringify(Array.from(packages).sort(), null, 2) + '\n',
      );
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), viteSingleFile(), collectBundledPackagesPlugin()],
  build: {
    target: 'es2022',
    outDir: 'dist',
    assetsInlineLimit: 100_000_000,
    cssCodeSplit: false,
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
  },
});
