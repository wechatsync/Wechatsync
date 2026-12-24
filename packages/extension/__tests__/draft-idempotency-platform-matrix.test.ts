import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
vi.unmock('@wechatsync/core')
import {
  adapterRegistry, ZhihuAdapter, WeixinAdapter, CSDNAdapter, JuejinAdapter,
  setLoggerConfig, type Article, type RuntimeInterface,
} from '@wechatsync/core'
import { syncToPlatform } from '../src/adapters/index.ts'

const article: Article = { title: 'Synthetic platform matrix', markdown: 'body', html: '<p>body</p>' }
const cases = [
  { platform: 'zhihu', Adapter: ZhihuAdapter, idBase: 110000 },
  { platform: 'weixin', Adapter: WeixinAdapter, idBase: 220000 },
  { platform: 'csdn', Adapter: CSDNAdapter, idBase: 330000 },
  { platform: 'juejin', Adapter: JuejinAdapter, idBase: 440000 },
] as const

describe('actual platform adapters / mocked HTTP transport', () => {
  beforeEach(() => setLoggerConfig({ enabled: false }))
  afterEach(() => { setLoggerConfig({ enabled: true }); vi.restoreAllMocks() })

  it.each(cases)('$platform: repeated requests create exactly one draft', async ({ platform, Adapter, idBase }) => {
    let creates = 0
    let updates = 0
    let reads = 0
    const calls: Array<{ method: string; path: string }> = []
    const newId = () => String(idBase + ++creates)
    // Any accidental non-mocked network call fails before the request can be sent.
    const external = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('NETWORK_DISABLED_IN_TEST'))
    const transport: RuntimeInterface['fetch'] = async (url, options) => {
      const { pathname, searchParams } = new URL(url)
      const method = options?.method || 'GET'
      calls.push({ method, path: pathname })
      if (platform === 'zhihu') {
        if (pathname === '/api/v4/me' && method === 'GET') { reads++; return Response.json({ id: 'mock-user-zhihu' }) }
        if (pathname === '/api/articles/drafts' && method === 'POST') return Response.json({ id: newId() })
        if (/^\/api\/articles\/\d+\/draft$/.test(pathname) && method === 'PATCH') { updates++; return new Response(null, { status: 204 }) }
      }
      if (platform === 'weixin') {
        if (pathname === '/' && method === 'GET') { reads++; return new Response("data: { t: 'synthetic-only', user_name: 'mock-user-weixin', nick_name: 'mock' }") }
        if (pathname === '/cgi-bin/operate_appmsg' && method === 'POST' && searchParams.get('sub') === 'create') {
          expect(new URLSearchParams(String(options?.body)).get('AppMsgId')).toBe('')
          return Response.json({ appMsgId: Number(newId()) })
        }
      }
      if (platform === 'csdn') {
        if (pathname === '/blog-console-api/v3/editor/getBaseInfo' && method === 'GET') { reads++; return Response.json({ code: 200, data: { name: 'mock-user-csdn' } }) }
        if (pathname === '/blog-console-api/v3/mdeditor/saveArticle' && method === 'POST') {
          const b = JSON.parse(String(options?.body))
          expect(b).toMatchObject({ status: 2, pubStatus: 'draft', is_new: 1 })
          return Response.json({ code: 200, data: { id: newId() } })
        }
      }
      if (platform === 'juejin') {
        if (pathname === '/user_api/v1/user/get' && method === 'GET') { reads++; return Response.json({ data: { user_id: 'mock-user-juejin' } }) }
        if (pathname === '/user_api/v1/sys/token' && method === 'HEAD') return new Response(null, { headers: { 'x-ware-csrf-token': '0,synthetic,86370000,success,mock' } })
        if (pathname === '/content_api/v1/article_draft/create' && method === 'POST') return Response.json({ data: { id: newId() } })
      }
      throw Error('UNEXPECTED_MOCK_TRANSPORT_REQUEST: ' + method + ' ' + pathname)
    }
    const adapter = new Adapter()
    await adapter.init({ type: 'extension', fetch: transport } as RuntimeInterface)
    vi.spyOn(adapterRegistry, 'get').mockResolvedValue(adapter)
    const first = await syncToPlatform(platform, article)
    const firstCreates = creates
    const second = await syncToPlatform(platform, article)
    const secondCreates = creates
    // Safe, concrete empirical result; no cookies, URL queries, content or response bodies.
    console.log('MATRIX_EVIDENCE ' + JSON.stringify({ platform, firstId: first.postId, secondId: second.postId,
      firstSuccess: first.success, secondSuccess: second.success, firstCreates, secondCreates, updates, reads,
      skipped: Boolean(second.message?.includes('DRAFT_SKIPPED')), actualNetworkCalls: external.mock.calls.length, calls }))
    expect(first).toMatchObject({ success: true, draftOnly: true, postId: String(idBase + 1) })
    expect(second).toMatchObject({ success: true, draftOnly: true, postId: first.postId, message: expect.stringContaining('DRAFT_SKIPPED') })
    expect(creates).toBe(1)
    expect(external).not.toHaveBeenCalled()
    if (platform === 'weixin') expect(JSON.stringify(first)).not.toContain('synthetic-only')
  })
})
