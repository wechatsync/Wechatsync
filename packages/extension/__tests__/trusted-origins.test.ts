import { describe, expect, it } from 'vitest'
import { isBuiltInTrustedOrigin, normalizeWebOrigin } from '../src/lib/trusted-origins'

describe('trusted web origins', () => {
  it('trusts the official sites and local http origins', () => {
    expect(isBuiltInTrustedOrigin('https://www.wechatsync.com')).toBe(true)
    expect(isBuiltInTrustedOrigin('https://developer.wechatsync.com')).toBe(true)
    expect(isBuiltInTrustedOrigin('http://localhost:8080')).toBe(true)
    expect(isBuiltInTrustedOrigin('http://127.0.0.1:9528')).toBe(true)
  })

  it('rejects arbitrary websites and non-http local origins', () => {
    expect(isBuiltInTrustedOrigin('https://example.com')).toBe(false)
    expect(isBuiltInTrustedOrigin('https://evil.wechatsync.com.example')).toBe(false)
    expect(isBuiltInTrustedOrigin('https://localhost')).toBe(false)
    expect(isBuiltInTrustedOrigin('not a url')).toBe(false)
  })

  it('normalizes a site input to its origin', () => {
    expect(normalizeWebOrigin('https://blog.example.com/path?q=1')).toBe('https://blog.example.com')
    expect(normalizeWebOrigin('editor.example.com')).toBe('https://editor.example.com')
    expect(normalizeWebOrigin('javascript:alert(1)')).toBe(null)
    expect(normalizeWebOrigin('')).toBe(null)
  })
})
