// TASK-146: standalone local experiment, built independently of Electron.
// Bundle all scripts and styles inline so the file opens offline without a server.
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { URL, fileURLToPath } from 'node:url'
import { build } from 'vite'

const root = fileURLToPath(new URL('../apps/desktop/src/renderer/', import.meta.url))
const out = new URL('../dist/', import.meta.url)
const bundle = await build({
  root,
  configFile: false,
  publicDir: false,
  build: {
    write: false,
    cssCodeSplit: false,
    rollupOptions: {
      input: root + 'src/session-lab/main.tsx',
      output: { format: 'iife', inlineDynamicImports: true },
    },
  },
  esbuild: { jsx: 'automatic' },
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
})
const js = bundle.output.find((file) => file.type === 'chunk')
const css = bundle.output.find((file) => file.fileName.endsWith('.css'))
if (!js || !css || bundle.output.length !== 2) throw new Error('Unexpected session lab assets')
const template = await readFile(root + 'session-lab.html', 'utf8')
const tag = '<script type="module" src="/src/session-lab/main.tsx"></script>'
if (!template.includes(tag)) throw new Error('Missing lab entry point')
const script = js.code.replaceAll(/<\/script/gi, '<\\/script')
const hash = createHash('sha256').update(script).digest('base64')
const policy = `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`
const html = template
  .replace(
    '</head>',
    () =>
      `<meta http-equiv="Content-Security-Policy" content="${policy}"><style>${css.source}</style></head>`,
  )
  .replace(tag, () => '<script>' + script + '</script>')
await mkdir(out, { recursive: true })
await writeFile(new URL('session-lab.html', out), html)
console.log('Open dist/session-lab.html in a browser.')
