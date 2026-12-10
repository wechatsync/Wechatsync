import { describe, expect, it, vi } from 'vitest'
import { SohuAdapter } from '../sohu'
import type { RuntimeInterface } from '../../../runtime/interface'

describe('SohuAdapter publish content', () => {
  it('writes every data-caption into img-desc', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([1]), {
      status: 200,
      headers: { 'content-type': 'image/jpeg' },
    })))

    const draftBodies: Array<Record<string, unknown>> = []
    let uploaded = 0
    const runtime = {
      type: 'extension',
      fetch: vi.fn(async (url: string, options?: RequestInit) => {
        if (url.includes('outerUpload/image')) {
          uploaded += 1
          return Response.json({ url: `https://res.mp.sohu.com/${uploaded}` })
        }
        if (url.includes('/news/draft/v2')) {
          draftBodies.push(JSON.parse(String(options?.body)))
          return Response.json({ success: true, data: 123 })
        }
        throw new Error(`Unexpected request: ${url}`)
      }),
    } as unknown as RuntimeInterface

    const adapter = new SohuAdapter()
    await adapter.init(runtime)
    ;(adapter as unknown as { accountInfo: unknown }).accountInfo = { id: '1', nickName: 'n', avatar: '' }
    ;(adapter as unknown as { spCm: string }).spCm = 'x'

    const html = [1, 2, 3]
      .map(index => `<p><img src="https://example.com/${index}.jpg" data-caption="caption-${index}"></p>`)
      .join('')
    const result = await adapter.publish({ title: 't', html }, { draftOnly: true })

    expect(result.success).toBe(true)
    const content = String(draftBodies[0]!.content)
    expect(content.match(/class="img-desc"/g)).toHaveLength(3)
    expect(content).toContain('caption-1')
    expect(content).toContain('caption-2')
    expect(content).toContain('caption-3')
  })
})
