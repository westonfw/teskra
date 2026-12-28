// TASK-155: the browser is a separate client. Never bundle desktop preload or lab entrypoints.
import { fileURLToPath, URL } from 'node:url'
import react from '@vitejs/plugin-react'
import { build } from 'vite'

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url))
const renderer = '../apps/desktop/src/renderer/'
await build({
  root: path(renderer),
  configFile: false,
  publicDir: false,
  envDir: false,
  base: '/',
  plugins: [react()],
  build: {
    outDir: path('../apps/desktop/out/web/'),
    emptyOutDir: true,
    rollupOptions: { input: path(renderer + 'web.html') },
  },
})
