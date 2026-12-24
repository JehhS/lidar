import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

// Todo queda en un único index.html que funciona con doble clic, sin servidor.
export default defineConfig({
  plugins: [viteSingleFile()],
  worker: { format: 'iife' },
});
