import preact from '@preact/preset-vite';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';

/**
 * Build principal: páginas (popup, painel lateral, opções) e o service worker,
 * todos como módulos ES. Os scripts injetados na página (content/ e page/) são
 * IIFE e saem de vite.scripts.config.ts, porque não podem importar módulos.
 */
const buildId = `${Date.now()}-${randomUUID()}`;

/**
 * Mapas de código: o pacote publicado vai sem os .map (tools/atualizar-extensao.sh não os copia), então o build normal
 * usa 'hidden': o mapa é gerado em dist, mas o .js não leva o comentário sourceMappingURL apontando para um arquivo
 * que não existe no pacote. No desenvolvimento (`npm run dev`, que roda com --watch, ou TRAIL_MAPS=1) o comentário
 * entra e o DevTools carrega o mapa sozinho.
 */
const linkedMaps = process.argv.includes('--watch') || process.argv.includes('-w') || process.env.TRAIL_MAPS === '1';

export default defineConfig({
  plugins: [preact(), {
    name: 'trail-build-id',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'build.txt', source: `${buildId}\n` });
    },
  }],
  define: { __TRAIL_BUILD_ID__: JSON.stringify(buildId) },
  publicDir: 'public',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: linkedMaps ? true : 'hidden',
    target: 'chrome120',
    modulePreload: false,
    rollupOptions: {
      input: {
        popup: resolve(__dirname, 'src/popup/index.html'),
        sidepanel: resolve(__dirname, 'src/sidepanel/index.html'),
        options: resolve(__dirname, 'src/options/index.html'),
        diff: resolve(__dirname, 'src/diff/index.html'),
        report: resolve(__dirname, 'src/report/index.html'),
        background: resolve(__dirname, 'src/background/index.ts'),
      },
      output: {
        entryFileNames: (chunk) => (chunk.name === 'background' ? 'background.js' : 'assets/[name].js'),
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
});
