import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { preprocessForPlatform } from '../src/lib/content-processor'
import { withSohuImageCaptions } from '../../core/src/adapters/platforms/sohu'

vi.unmock('@wechatsync/core')
vi.mock('../src/lib/logger', () => ({
  createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
}))

const requireCore = createRequire(resolve(__dirname, '../../core/package.json'))
const workerEntry = resolve(requireCore.resolve('linkedom/package.json'), '../worker.js')
const { parseHTML } = await import(pathToFileURL(workerEntry).href)

describe('Sohu caption preprocessing', () => {
  beforeEach(() => {
    const { document } = parseHTML('<html><head><title>测试</title></head><body></body></html>')
    vi.stubGlobal('document', document)
    vi.stubGlobal('window', { location: { href: 'https://example.test/article' } })
    vi.stubGlobal('NodeFilter', { SHOW_COMMENT: 128 })
  })

  it('keeps every data-caption through preprocessing and writes every img-desc', () => {
    const raw = [1, 2, 3]
      .map(index => `<p><img src="https://example.com/${index}.jpg" data-caption="caption-${index}"></p>`)
      .join('')
    const result = preprocessForPlatform(raw, { outputFormat: 'html', removeDataAttributes: false })
    const final = withSohuImageCaptions(result.html)

    expect(final.match(/class="ql-align-center"/g)).toHaveLength(3)
    expect(final.match(/class="img-desc"/g)).toHaveLength(3)
    expect(final).toContain('caption-1')
    expect(final).toContain('caption-2')
    expect(final).toContain('caption-3')
  })
})
