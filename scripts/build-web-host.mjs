import { build } from 'vite'
import { readFile } from 'node:fs/promises'
const { version } = JSON.parse(await readFile('package.json', 'utf8'))
await build({
  configFile: false,
  publicDir: false,
  envDir: false,
  define: { __TESKRA_APP_VERSION__: JSON.stringify(version) },
  ssr: { noExternal: ['@teskra/contracts', '@teskra/shared', '@teskra/runtime'] },
  build: {
    ssr: true,
    outDir: 'apps/server/out/server',
    target: 'node22',
    rollupOptions: {
      input: {
        host: 'apps/server/src/main/web/host.ts',
        companion: 'apps/server/src/companion.ts',
      },
      output: { entryFileNames: '[name].mjs', chunkFileNames: 'chunks/[name]-[hash].mjs' },
    },
  },
})
