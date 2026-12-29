import { describe, expect, it } from 'vitest'
import { validateAddress } from './connection'

describe('Workbench origins', () => {
  it('accepts loopback HTTP and secure remote origins', () => {
    expect(validateAddress('http://127.0.0.1:7331/')).toBe('http://127.0.0.1:7331')
    expect(validateAddress('https://Host.Example:443/')).toBe('https://host.example')
  })
  it.each([
    null,
    {},
    'about:blank',
    'file:///tmp/a',
    'http://192.168.1.2:7331',
    'http://localhost:7331',
    'https://user:pass@host',
    'https://host/other',
    'https://host?token=a',
    'https://host/#a',
    'https://host\\other',
    'https://host:0',
    'https://ho\nst',
    'https://host:99999',
  ])('refuses credentials, subpaths or unsafe addresses (%j)', (value) => {
    expect(validateAddress(value)).toBeUndefined()
  })
})
