import { createRequire } from 'node:module'

import { configDefaults, defineConfig } from 'vitest/config'

// Use the same version as the Web host. Desktop UI and Electron entry
// points are frozen, while the Runtime and shared terminal remain active.
const nodeRequire = createRequire(import.meta.url)
const rootPackage = nodeRequire('./package.json') as { version: string }

export default defineConfig({
  define: {
    __TESKRA_APP_VERSION__: JSON.stringify(rootPackage.version),
  },
  test: {
    include: [
      'packages/*/src/**/*.test.{ts,tsx}',
      'apps/desktop/src/main/**/*.test.ts',
      'apps/desktop/src/renderer/src/web/**/*.test.{ts,tsx}',
      'apps/desktop/src/renderer/src/terminal/renderers/**/*.test.ts',
      'scripts/web.test.mjs',
      'scripts/check-task-docs.test.mjs',
    ],
    exclude: [
      ...configDefaults.exclude,
      'apps/desktop/src/main/index.test.ts',
      'apps/desktop/src/main/ipc/**',
      'apps/desktop/src/main/events/renderer-event-bridge.test.ts',
      'apps/desktop/src/main/build-info.test.ts',
    ],
    // Git/DB integration tests chain many real subprocesses; each git spawn
    // costs ~0.5–1s on the Windows CI runner, breaching the 5s default. The
    // budget only bounds hanging tests — it does not slow passing suites down.
    testTimeout: 30_000,
  },
})
