import { resolve } from 'node:path';
import { defineConfig } from 'vite';

/** Mesmo critério de vite.config.ts: mapa ligado ao .js só no desenvolvimento; no build normal, 'hidden'. */
const linkedMaps = process.argv.includes('--watch') || process.argv.includes('-w') || process.env.TRAIL_MAPS === '1';

/** Scripts injetados: um IIFE por entrada, sem imports em tempo de execução. `--mode content` ou `--mode page`. */
export default defineConfig(({ mode }) => {
  const entry = mode === 'page' ? 'src/page/main.ts' : 'src/content/main.ts';
  return {
    publicDir: false,
    build: {
      outDir: 'dist',
      emptyOutDir: false,
      sourcemap: linkedMaps ? true : 'hidden',
      target: 'chrome120',
      lib: {
        entry: resolve(__dirname, entry),
        formats: ['iife'],
        name: mode === 'page' ? 'TrailPage' : 'TrailContent',
        fileName: () => `${mode}.js`,
      },
      rollupOptions: { output: { extend: true } },
    },
  };
});
