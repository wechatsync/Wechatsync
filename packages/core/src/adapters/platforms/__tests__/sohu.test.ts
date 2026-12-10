import { describe, expect, it } from 'vitest'
import { withSohuImageCaptions } from '../sohu'

describe('Sohu image captions', () => {
  it('writes data-caption into the native img-desc span', () => {
    const html = '<p><img src="https://example.com/a.jpg" alt="现场" data-caption="图片说明"></p>'

    expect(withSohuImageCaptions(html)).toBe(
      '<p><img src="https://example.com/a.jpg" alt="现场">'
      + '<span class="img-desc" style="font-size: 16px;">图片说明</span></img></p>'
    )
  })

  it('falls back to alt and truncates to 60 characters', () => {
    const alt = '说'.repeat(70)
    const out = withSohuImageCaptions(`<img src="https://example.com/a.jpg" alt="${alt}">`)

    expect(out).toContain(`<span class="img-desc" style="font-size: 16px;">${'说'.repeat(60)}</span>`)
  })

  it('leaves images without a caption unchanged', () => {
    expect(withSohuImageCaptions('<img src="https://example.com/a.jpg">'))
      .toBe('<img src="https://example.com/a.jpg">')
  })
})
