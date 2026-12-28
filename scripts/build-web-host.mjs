import { build } from 'vite'
import { readFile } from 'node:fs/promises'
const { version } = JSON.parse(await readFile('package.json', 'utf8'))
await build({
  configFile: false,
  publicDir: false,
  envDir: false,
  define: { __TESKRA_APP_VERSION__: JSON.stringify(version) },
  ssr: { noExternal: ['@teskra/contracts', '@teskra/shared'] },
  build: {
    ssr: 'apps/desktop/src/main/web/host.ts',
    outDir: 'apps/desktop/out/server',
    target: 'node22',
    rollupOptions: { output: { entryFileNames: 'host.mjs' } },
  },
})
