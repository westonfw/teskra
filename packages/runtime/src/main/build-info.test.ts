import { createRequire } from 'node:module'

import { describe, expect, it } from 'vitest'

import { APP_VERSION } from './build-info'

const nodeRequire = createRequire(import.meta.url)

describe('APP_VERSION (P2-16)', () => {
  it('is injected from the root package.json', () => {
    const rootPackage = nodeRequire('../../../../package.json') as { version: string }
    expect(APP_VERSION).toBe(rootPackage.version)
    expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+([-.+][0-9A-Za-z.-]+)?$/)
  })
})
