import { createRequire } from 'node:module'

import { defineConfig } from 'vitest/config'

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
      'apps/server/src/**/*.test.ts',
      'apps/client/src/connection.test.ts',
      'apps/web/src/**/*.test.{ts,tsx}',
      'scripts/web.test.mjs',
      'scripts/check-task-docs.test.mjs',
    ],
    // Git/DB integration tests chain many real subprocesses; each git spawn
    // costs ~0.5–1s on the Windows CI runner, breaching the 5s default. The
    // budget only bounds hanging tests — it does not slow passing suites down.
    testTimeout: 30_000,
  },
})
