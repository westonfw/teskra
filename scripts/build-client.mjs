// Bundle only the launcher. The workbench always comes from the selected server.
import { copyFile } from 'node:fs/promises'
import { build } from 'vite'

const outDir = 'apps/client/out'
await build({
  configFile: false,
  publicDir: false,
  envDir: false,
  ssr: { noExternal: true, external: ['electron'] },
  build: {
    ssr: 'apps/client/src/main.ts',
    outDir,
    target: 'node22',
    rollupOptions: {
      external: ['electron'],
      output: { entryFileNames: 'main.mjs' },
    },
  },
})
for (const file of ['launcher.html', 'launcher.css', 'launcher.js', 'preload.cjs']) {
  await copyFile('apps/client/src/' + file, outDir + '/' + file)
}
