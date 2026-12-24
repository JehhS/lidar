import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { defineConfig, type Plugin } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

/** Expone el .wasm de manifold-3d como texto base64, para que viaje dentro del único HTML. */
const embeddedManifold = (): Plugin => ({
  name: 'embedded-manifold',
  resolveId: (id) => (id === 'virtual:manifold-wasm' ? `\0${id}` : undefined),
  async load(id) {
    if (id !== '\0virtual:manifold-wasm') return;
    const path = createRequire(import.meta.url).resolve('manifold-3d/manifold.wasm');
    return `export default ${JSON.stringify(await readFile(path, 'base64'))}`;
  },
});

// Todo queda en un único index.html que funciona con doble clic, sin servidor.
export default defineConfig({
  plugins: [viteSingleFile(), embeddedManifold()],
  worker: { format: 'iife', plugins: () => [embeddedManifold()] },
});
