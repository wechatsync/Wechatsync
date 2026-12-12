import { describe, expect, it } from 'vitest'
import { withSohuImageCaptions } from '../sohu'

describe('Sohu image captions', () => {
  it('writes data-caption into the native img-desc span and centers the paragraph', () => {
    const html = '<p><img src="https://example.com/a.jpg" alt="现场" data-caption="图片说明"></p>'

    expect(withSohuImageCaptions(html)).toBe(
      '<p class="ql-align-center"><img src="https://example.com/a.jpg" alt="现场">'
      + '<span class="img-desc" style="font-size: 16px;">图片说明</span></img></p>'
    )
  })

  it('keeps an existing paragraph class', () => {
    const html = '<p class="foo"><img src="https://example.com/a.jpg" data-caption="图片说明"></p>'

    expect(withSohuImageCaptions(html)).toContain('<p class="foo ql-align-center">')
  })

  it('handles every image in an article', () => {
    const html = [1, 2, 3]
      .map(index => `<p><img src="https://example.com/${index}.jpg" data-caption="caption-${index}"></p>`)
      .join('')

    const out = withSohuImageCaptions(html)
    expect(out.match(/class="ql-align-center"/g)).toHaveLength(3)
    expect(out.match(/class="img-desc"/g)).toHaveLength(3)
    expect(out).toContain('caption-1')
    expect(out).toContain('caption-2')
    expect(out).toContain('caption-3')
  })

  it('falls back to alt and truncates to 60 characters', () => {
    const alt = '说'.repeat(70)
    const out = withSohuImageCaptions(`<p><img src="https://example.com/a.jpg" alt="${alt}"></p>`)

    expect(out).toContain(`<span class="img-desc" style="font-size: 16px;">${'说'.repeat(60)}</span>`)
  })

  it('leaves images without a caption unchanged', () => {
    expect(withSohuImageCaptions('<p><img src="https://example.com/a.jpg"></p>'))
      .toBe('<p><img src="https://example.com/a.jpg"></p>')
  })
})
