import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SspaiAdapter } from '../sspai'
import type { RuntimeInterface } from '../../../runtime/interface'
import type { Article, HeaderRule } from '../../../types'

const origin = 'https://sspai.com'
const api = `${origin}/api/v1`
const token = 'session.test.signature'
const imageUrl = 'https://example.com/photo.png'
const imageKey = '2026/test-image.png'
const article: Article = { title: '测试标题', markdown: '# 正文\n\n**加粗**和 `代码`。' }
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status })

function makeRuntime() {
  let nextId = 100
  const fetch = vi.fn(async (url: string, options?: RequestInit): Promise<Response> => {
    if (url === `${api}/user/info/get`) {
      return json({ error: 0, data: { id: 10, nickname: '测试作者', avatar: 'https://example.com/avatar.png' } })
    }
    if (url.startsWith(`${api}/matrix/editor/attachment/upload/token/get?`)) {
      return json({ error: 0, data: { token: 'upload-token', key: imageKey } })
    }
    if (url === 'https://upload.qiniup.com/') return json({ key: imageKey })
    if (url === `${api}/matrix/editor/article/add`) return json({ error: 0, data: { id: nextId++ } })
    if (url === imageUrl || url.startsWith('data:image/')) {
      return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'Content-Type': 'image/png' } })
    }
    throw new Error(`Unexpected request: ${url} ${options?.method || 'GET'}`)
  })
  let nextRule = 0
  const headerRules = {
    add: vi.fn(async (_rule: HeaderRule) => `rule-${++nextRule}`),
    remove: vi.fn(async (_id: string) => {}),
    clear: vi.fn(async () => {}),
  }
  const cookies = {
    get: vi.fn(async () => [{ name: 'sspai_jwt_token', value: token, domain: '.sspai.com' }]),
    set: vi.fn(),
    remove: vi.fn(),
  }
  return { fetch, headerRules, cookies, runtime: { type: 'extension', fetch, cookies, headerRules } as unknown as RuntimeInterface }
}

describe('SspaiAdapter', () => {
  let adapter: SspaiAdapter
  let port: ReturnType<typeof makeRuntime>

  beforeEach(async () => {
    port = makeRuntime()
    adapter = new SspaiAdapter()
    await adapter.init(port.runtime)
  })

  it('用当前登录 Cookie 校验并返回账号信息', async () => {
    await expect(adapter.checkAuth()).resolves.toMatchObject({
      isAuthenticated: true, userId: '10', username: '测试作者',
    })
    expect(port.fetch).toHaveBeenCalledWith(`${api}/user/info/get`, expect.objectContaining({
      headers: expect.objectContaining({ Authorization: `Bearer ${token}` }),
      redirect: 'error',
    }))
    expect(port.headerRules.remove).toHaveBeenCalledWith('rule-1')
  })

  it('缺少登录 Cookie 或会话过期时不会创建草稿', async () => {
    port.cookies.get.mockResolvedValueOnce([])
    expect((await adapter.checkAuth()).isAuthenticated).toBe(false)
    port.fetch.mockResolvedValueOnce(json({ error: 3004, msg: '请登录', data: null }))
    await expect(adapter.publish(article)).rejects.toThrow('登录')
    expect(port.fetch.mock.calls.some(([url]) => url.endsWith('/article/add'))).toBe(false)
    expect(port.headerRules.remove).toHaveBeenCalledTimes(2)
  })

  it('每次同步创建独立草稿，提交渲染后的正文和草稿状态', async () => {
    const first = await adapter.publish(article, { draftOnly: false })
    const second = await adapter.publish(article)
    expect(first).toMatchObject({ success: true, draftOnly: true, postId: '100', postUrl: `${origin}/write#100` })
    expect(second.postId).toBe('101')
    const saves = port.fetch.mock.calls.filter(([url]) => url === `${api}/matrix/editor/article/add`)
    expect(saves).toHaveLength(2)
    const payload = JSON.parse(saves[0][1]!.body as string)
    expect(payload).toMatchObject({
      type: 4, title: article.title, title_last: article.title, banner: '', banner_id: 0,
      allow_comment: true, tags: [], custom_tags: [], delete_status: false,
    })
    expect(payload.body).toContain('<h1>正文</h1>')
    expect(payload.body).toContain('<strong>加粗</strong>')
    expect(payload.body).toContain('<code>代码</code>')
    expect(payload.body_last).toBe(payload.body)
    expect(port.headerRules.remove).toHaveBeenCalledTimes(2)
  })

  it('迁移正文中的重复图片，仅上传一次且不向七牛发送登录令牌', async () => {
    const progress = vi.fn()
    await adapter.publish({
      ...article,
      markdown: `![一](${imageUrl})\n\n![二](${imageUrl})\n\n<img src="${imageUrl}" alt="三">`,
    }, { onImageProgress: progress })
    const calls = port.fetch.mock.calls
    expect(calls.filter(([url]) => url === imageUrl)).toHaveLength(1)
    const upload = calls.find(([url]) => url === 'https://upload.qiniup.com/')!
    expect(upload[1]?.headers).toBeUndefined()
    expect(upload[1]?.body).toBeInstanceOf(FormData)
    const form = upload[1]!.body as FormData
    expect(form.get('token')).toBe('upload-token')
    expect(form.get('key')).toBe(imageKey)
    expect(form.get('file')).toBeInstanceOf(Blob)
    const save = calls.find(([url]) => url.endsWith('/article/add'))!
    const payload = JSON.parse(save[1]!.body as string)
    expect(payload.body.match(/https:\/\/cdnfile\.sspai\.com\/2026\/test-image\.png/g)).toHaveLength(3)
    expect(payload.body).not.toContain(imageUrl)
    expect(progress).toHaveBeenLastCalledWith(3, 3)
    expect(calls.findIndex(([url]) => url === 'https://upload.qiniup.com/'))
      .toBeLessThan(calls.findIndex(([url]) => url.endsWith('/article/add')))
  })

  it('处理相对地址、内嵌图片与已在少数派 CDN 的图片', async () => {
    await adapter.publish({
      ...article,
      source: { url: 'https://example.com/posts/1', platform: 'web' },
      markdown: `![相对](/photo.png)\n\n![内嵌](data:image/png;base64,iVBORw==)\n\n![已有](https://cdnfile.sspai.com/already.png)`,
    })
    expect(port.fetch.mock.calls.filter(([url]) => url === imageUrl)).toHaveLength(1)
    expect(port.fetch.mock.calls.filter(([url]) => url.startsWith('data:image/png'))).toHaveLength(1)
    expect(port.fetch.mock.calls.filter(([url]) => url === 'https://upload.qiniup.com/')).toHaveLength(2)
    const payload = JSON.parse(port.fetch.mock.calls.find(([url]) => url.endsWith('/article/add'))![1]!.body as string)
    expect(payload.body).toContain('https://cdnfile.sspai.com/already.png')
  })

  it('代码中的图片语法不会触发上传', async () => {
    await adapter.publish({ ...article, markdown: `\`![code](${imageUrl})\`\n\n\`\`\`md\n![code](${imageUrl})\n\`\`\`` })
    expect(port.fetch.mock.calls.some(([url]) => url === imageUrl)).toBe(false)
  })

  it.each(['download', 'credential', 'upload', 'mismatched key'])(
    '图片%s失败时不创建草稿', async failure => {
      const original = port.fetch.getMockImplementation()!
      port.fetch.mockImplementation(async (url, options) => {
        if (failure === 'download' && url === imageUrl) return new Response(null, { status: 404 })
        if (failure === 'credential' && url.includes('/attachment/upload/token/get')) return json({ error: 1 })
        if (failure === 'upload' && url === 'https://upload.qiniup.com/') return new Response(null, { status: 403 })
        if (failure === 'mismatched key' && url === 'https://upload.qiniup.com/') return json({ key: 'wrong.png' })
        return original(url, options)
      })
      await expect(adapter.publish({ ...article, markdown: `![图](${imageUrl})` })).rejects.toThrow()
      expect(port.fetch.mock.calls.some(([url]) => url.endsWith('/article/add'))).toBe(false)
      expect(port.headerRules.remove).toHaveBeenCalledWith('rule-1')
    }
  )

  it('拒绝无效、超大图片和不安全的图片 URL', async () => {
    await expect(adapter.uploadImage(new Blob(['x'], { type: 'text/html' }))).rejects.toThrow('图片上传失败')
    await expect(adapter.uploadImage(new Blob([new Uint8Array(5 * 1024 * 1024 + 1)], { type: 'image/png' })))
      .rejects.toThrow('图片上传失败')
    await expect(adapter.publish({ ...article, markdown: '![图](file:///secret.png)' })).rejects.toThrow('图片地址')
    expect(port.fetch.mock.calls.some(([url]) => url.endsWith('/article/add'))).toBe(false)
  })

  it.each(['network', 'server', 'invalid json', 'missing id'])(
    '创建草稿结果不明（%s）时不重试并提示检查草稿箱', async failure => {
      const original = port.fetch.getMockImplementation()!
      port.fetch.mockImplementation(async (url, options) => {
        if (url.endsWith('/article/add')) {
          if (failure === 'network') throw new Error('network secret')
          if (failure === 'server') return new Response(null, { status: 500 })
          if (failure === 'invalid json') return new Response('invalid')
          return json({ error: 0, data: {} })
        }
        return original(url, options)
      })
      await expect(adapter.publish(article)).rejects.toThrow('先在草稿箱检查')
      expect(port.fetch.mock.calls.filter(([url]) => url.endsWith('/article/add'))).toHaveLength(1)
    }
  )

  it('创建接口明确拒绝时返回失败而非成功', async () => {
    const original = port.fetch.getMockImplementation()!
    port.fetch.mockImplementation(async (url, options) => url.endsWith('/article/add')
      ? json({ error: 123, msg: '拒绝', data: null })
      : original(url, options))
    await expect(adapter.publish(article)).rejects.toThrow('错误码 123')
  })

  it('并发请求分别清除自己添加的请求头规则', async () => {
    const [first, second] = await Promise.all([adapter.publish(article), adapter.publish(article)])
    expect(first.success && second.success).toBe(true)
    expect(port.headerRules.remove.mock.calls.map(([id]) => id).sort()).toEqual(['rule-1', 'rule-2'])
  })
})
