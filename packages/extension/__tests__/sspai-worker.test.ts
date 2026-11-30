import { describe, expect, it } from 'vitest'
import { build, loadConfigFromFile } from 'vite'
import { resolve } from 'node:path'

describe('SspaiAdapter Service Worker compatibility', () => {
  it('浏览器构建产物在无 DOM 的 Service Worker 中处理图片并创建草稿', async () => {
    const config = await loadConfigFromFile(
      { command: 'build', mode: 'production' },
      resolve(__dirname, '../vite.config.ts')
    )
    if (!config) throw new Error('Vite config not found')
    const result = await build({
      configFile: false,
      logLevel: 'silent',
      resolve: config.config.resolve,
      plugins: config.config.plugins?.filter(plugin => plugin && 'name' in plugin && plugin.name === 'worker-markdown-entities'),
      define: config.config.define,
      build: {
        write: false,
        minify: false,
        lib: {
          entry: resolve(__dirname, '../../core/src/adapters/platforms/sspai.ts'),
          name: 'SspaiWorkerTest',
          formats: ['es'],
        },
      },
    })
    const output = Array.isArray(result) ? result[0] : result
    if (!('output' in output)) throw new Error('Unexpected build output')
    const chunk = output.output.find(item => item.type === 'chunk')
    if (!chunk || chunk.type !== 'chunk') throw new Error('Worker bundle not found')
    expect(typeof document).toBe('undefined')
    expect(typeof window).toBe('undefined')
    const bundleUrl = `data:text/javascript;base64,${Buffer.from(chunk.code).toString('base64')}`
    const { SspaiAdapter } = await import(/* @vite-ignore */ bundleUrl).catch((error) => {
      throw new Error(`浏览器构建产物加载失败：${error.message}`)
    })
    const adapter = new SspaiAdapter()
    let savedBody = ''
    await adapter.init({
      type: 'extension',
      cookies: { get: async () => [{ name: 'sspai_jwt_token', value: 'test.token', domain: 'sspai.com' }] },
      fetch: async (url: string, options?: RequestInit) => {
        if (url.endsWith('/user/info/get')) return Response.json({ error: 0, data: { id: 1 } })
        if (url === 'https://example.com/image.png') return new Response('image', { headers: { 'Content-Type': 'image/png' } })
        if (url.includes('/attachment/upload/token/get')) return Response.json({ error: 0, data: { token: 'upload', key: 'test.png' } })
        if (url === 'https://upload.qiniup.com/') return Response.json({ key: 'test.png' })
        if (url.endsWith('/article/add')) {
          savedBody = JSON.parse(options?.body as string).body
          return Response.json({ error: 0, data: { id: 123 } })
        }
        throw new Error('Unexpected request')
      },
    })
    const resultValue = await adapter.publish({ title: '标题', markdown: '# 内容\n\n![图片](https://example.com/image.png)' })
    expect(resultValue).toMatchObject({ success: true, draftOnly: true, postId: '123' })
    expect(savedBody).toContain('<h1>内容</h1>')
    expect(savedBody).toContain('https://cdnfile.sspai.com/test.png')
  }, 30000)
})
