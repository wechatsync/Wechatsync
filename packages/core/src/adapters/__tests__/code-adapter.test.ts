import { describe, expect, it } from 'vitest'
import { CodeAdapter, type ImageUploadResult } from '../code-adapter'
import type { Article, AuthResult, PlatformMeta, SyncResult } from '../../types'

class TestAdapter extends CodeAdapter {
  readonly meta: PlatformMeta = {
    id: 'test',
    name: 'Test',
    icon: '',
    homepage: '',
    capabilities: [],
  }

  async checkAuth(): Promise<AuthResult> {
    return { isAuthenticated: true }
  }

  async publish(_article: Article): Promise<SyncResult> {
    throw new Error('unused')
  }

  async process(content: string) {
    return this.processImages(
      content,
      async (src): Promise<ImageUploadResult> => ({ url: `https://cdn.example.com/${src.split('/').pop()}` })
    )
  }
}

describe('CodeAdapter.processImages', () => {
  it('keeps alt and data-caption after replacing an HTML image', async () => {
    const adapter = new TestAdapter()
    const html = '<p><img src="https://example.com/a.jpg" alt="现场" data-caption="图注"></p>'

    expect(await adapter.process(html))
      .toBe('<p><img src="https://cdn.example.com/a.jpg" alt="现场" data-caption="图注" /></p>')
  })

  it('keeps single-quoted alt and data-caption', async () => {
    const adapter = new TestAdapter()
    const html = "<img src='https://example.com/a.jpg' alt='现场' data-caption='图注'>"

    expect(await adapter.process(html))
      .toBe('<img src="https://cdn.example.com/a.jpg" alt="现场" data-caption="图注" />')
  })
})
