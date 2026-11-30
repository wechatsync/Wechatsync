/** 少数派网页编辑器适配器：同步到草稿箱。 */
import { CodeAdapter } from '../code-adapter'
import { uploadMarkdownImages } from '../../lib/markdown-image-upload'
import { markdownToHtml } from '../../lib/turndown'
import type { PublishOptions } from '../types'
import type { Article, AuthResult, PlatformMeta, SyncResult } from '../../types'

const ORIGIN = 'https://sspai.com'
const API = `${ORIGIN}/api/v1`
const DRAFTS_URL = `${ORIGIN}/my/post/draft`
const UPLOAD_URL = 'https://upload.qiniup.com/'
const IMAGE_HOST = 'https://cdnfile.sspai.com/'
const MAX_IMAGE_SIZE = 5 * 1024 * 1024
const UNKNOWN_DRAFT_RESULT = '少数派草稿创建结果无法确认，请先在草稿箱检查后再重试，以免重复创建'

interface ApiResponse<T> {
  error?: number
  data?: T
}

interface UserInfo {
  id?: number | string
  nickname?: string
  avatar?: string
}

interface UploadCredential {
  token?: string
  key?: string
}

export class SspaiAdapter extends CodeAdapter {
  readonly meta: PlatformMeta = {
    id: 'sspai',
    name: '少数派',
    icon: 'https://cdn-static.sspai.com/favicon/sspai.ico',
    homepage: ORIGIN,
    capabilities: ['article', 'draft', 'image_upload'],
  }

  readonly preprocessConfig = { outputFormat: 'markdown' as const }

  private async withSspaiHeaders<T>(fn: () => Promise<T>): Promise<T> {
    const rules = this.runtime.headerRules
    const id = rules && await rules.add({
      urlFilter: '*://sspai.com/api/v1/*',
      headers: { Origin: ORIGIN, Referer: `${ORIGIN}/write` },
      resourceTypes: ['xmlhttprequest'],
    })
    try {
      return await fn()
    } finally {
      if (rules && id) await rules.remove(id)
    }
  }

  private async getToken(): Promise<string> {
    const cookies = await this.runtime.cookies.get('sspai.com')
    const cookie = cookies.find(item =>
      item.name === 'sspai_jwt_token' && item.domain.replace(/^\./, '').toLowerCase() === 'sspai.com'
    )
    let token = cookie?.value || ''
    try {
      token = decodeURIComponent(token)
    } catch {
      throw new Error('少数派登录凭据无效，请重新登录')
    }
    if (!token || !/^[a-zA-Z0-9._~-]+$/.test(token)) {
      throw new Error('请先登录少数派')
    }
    return token
  }

  private async request<T>(path: string, token: string, options: RequestInit = {}): Promise<T> {
    let response: Response
    try {
      response = await this.runtime.fetch(`${API}${path}`, {
        ...options,
        credentials: 'include',
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          Authorization: `Bearer ${token}`,
          ...options.headers,
        },
      })
    } catch {
      throw new Error('少数派请求失败：网络错误')
    }
    if (!response.ok) throw new Error(`少数派请求失败：HTTP ${response.status}`)
    let result: ApiResponse<T>
    try {
      result = await response.json() as ApiResponse<T>
    } catch {
      throw new Error('少数派请求失败：响应不是有效 JSON')
    }
    if (result?.error === 3004) throw new Error('少数派登录已失效，请重新登录')
    if (result?.error !== 0 || !result.data) {
      throw new Error('少数派请求失败：服务端未返回有效结果')
    }
    return result.data
  }

  private async getUser(token: string): Promise<UserInfo> {
    const user = await this.request<UserInfo>('/user/info/get', token)
    if (!user.id) throw new Error('少数派登录状态无效，请重新登录')
    return user
  }

  async checkAuth(): Promise<AuthResult> {
    try {
      return await this.withSspaiHeaders(async () => {
        const user = await this.getUser(await this.getToken())
        return { isAuthenticated: true, userId: String(user.id), username: user.nickname, avatar: user.avatar }
      })
    } catch (error) {
      return { isAuthenticated: false, error: (error as Error).message }
    }
  }

  async publish(article: Article, options?: PublishOptions): Promise<SyncResult> {
    return this.withSspaiHeaders(async () => {
      const token = await this.getToken()
      await this.getUser(token)
      const content = article.markdown || article.html || ''
      if (!article.title.trim() || !content.trim()) throw new Error('少数派草稿需要标题和正文')

      const markdown = await uploadMarkdownImages(
        content,
        src => this.uploadImageFromUrl(src, token, article.source?.url),
        options?.onImageProgress
      )
      const html = markdownToHtml(markdown)
      const id = await this.createDraft(token, article.title, html)
      return this.createResult(true, {
        postId: id,
        postUrl: `${ORIGIN}/write#${id}`,
        draftOnly: true,
      })
    })
  }

  async uploadImage(file: Blob, filename?: string): Promise<string> {
    return this.withSspaiHeaders(async () => this.uploadImageFile(file, await this.getToken(), filename))
  }

  private async uploadImageFromUrl(src: string, token: string, base?: string): Promise<string> {
    let url: URL
    try {
      url = new URL(src.startsWith('//') ? `https:${src}` : src, base)
      if (!['http:', 'https:', 'data:'].includes(url.protocol) || url.username || url.password) throw new Error()
    } catch {
      throw new Error('图片上传失败：无效的图片地址')
    }
    if (url.protocol === 'https:' && url.hostname === 'cdnfile.sspai.com') return url.href
    let response: Response
    try {
      response = await this.runtime.fetch(url.href, { credentials: 'include' })
    } catch {
      throw new Error('图片下载失败：网络错误')
    }
    if (!response.ok) throw new Error(`图片下载失败：HTTP ${response.status}`)
    return this.uploadImageFile(await response.blob(), token)
  }

  private async convertWebpToSupported(file: Blob): Promise<Blob> {
    if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') {
      throw new Error('图片上传失败：少数派不支持 WebP 格式，且当前环境无法自动转换')
    }
    const bitmap = await createImageBitmap(file)
    try {
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('图片上传失败：无法创建画布转换 WebP 图片')
      ctx.drawImage(bitmap, 0, 0)
      const png = await canvas.convertToBlob({ type: 'image/png' })
      if (png.size > 0 && png.size <= MAX_IMAGE_SIZE) return png
      const jpeg = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 })
      if (jpeg.size > 0 && jpeg.size <= MAX_IMAGE_SIZE) return jpeg
      throw new Error('图片上传失败：WebP 转换后仍超过 5 MB 限制')
    } finally {
      bitmap.close()
    }
  }

  private async uploadImageFile(file: Blob, token: string, filename?: string): Promise<string> {
    const extensions: Record<string, string> = {
      'image/jpeg': 'jpg',
      'image/png': 'png',
      'image/gif': 'gif',
    }
    let uploadBlob = file
    let mime = uploadBlob.type.toLowerCase().split(';')[0]
    let resolvedFilename = filename
    if (mime === 'image/webp') {
      uploadBlob = await this.convertWebpToSupported(uploadBlob)
      mime = uploadBlob.type.toLowerCase().split(';')[0]
      if (resolvedFilename && /\.webp$/i.test(resolvedFilename)) {
        resolvedFilename = resolvedFilename.replace(/\.webp$/i, `.${extensions[mime] || 'png'}`)
      }
    }
    const ext = extensions[mime]
    if (!ext || !uploadBlob.size || uploadBlob.size > MAX_IMAGE_SIZE) {
      throw new Error('图片上传失败：仅支持不超过 5 MB 的 JPEG、PNG、GIF 或 WebP 图片')
    }
    const safeName = resolvedFilename?.split(/[\\/]/).pop()?.replace(/[^a-zA-Z0-9._-]/g, '_')
    const name = safeName || `wechatsync-${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`
    const query = new URLSearchParams({ cname: name })
    const credential = await this.request<UploadCredential>(`/matrix/editor/attachment/upload/token/get?${query}`, token)
    if (!credential.token || !credential.key || !/^[a-zA-Z0-9._/-]+$/.test(credential.key)) {
      throw new Error('图片上传失败：少数派未返回有效上传凭据')
    }
    const form = new FormData()
    form.append('file', uploadBlob, name)
    form.append('token', credential.token)
    form.append('key', credential.key)
    let response: Response
    try {
      response = await this.runtime.fetch(UPLOAD_URL, { method: 'POST', body: form, redirect: 'error' })
    } catch {
      throw new Error('图片上传失败：网络错误')
    }
    if (!response.ok) throw new Error(`图片上传失败：HTTP ${response.status}`)
    let uploaded: { key?: string }
    try {
      uploaded = await response.json() as { key?: string }
    } catch {
      throw new Error('图片上传失败：响应不是有效 JSON')
    }
    if (uploaded?.key !== credential.key) throw new Error('图片上传失败：响应与上传凭据不一致')
    const result = new URL(credential.key, IMAGE_HOST)
    if (result.origin !== new URL(IMAGE_HOST).origin) throw new Error('图片上传失败：无效的图片地址')
    return result.href
  }

  private async createDraft(token: string, title: string, body: string): Promise<string> {
    let response: Response
    try {
      response = await this.runtime.fetch(`${API}/matrix/editor/article/add`, {
        method: 'POST',
        credentials: 'include',
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          type: 4, banner: '', banner_id: 0, title, title_last: title,
          body, body_last: body, allow_comment: true, tags: [], custom_tags: [], delete_status: false,
        }),
      })
    } catch {
      throw new Error(`${UNKNOWN_DRAFT_RESULT}：${DRAFTS_URL}`)
    }
    if (!response.ok) {
      if (response.status >= 400 && response.status < 500 && response.status !== 408) {
        throw new Error(`创建少数派草稿失败：HTTP ${response.status}`)
      }
      throw new Error(`${UNKNOWN_DRAFT_RESULT}：${DRAFTS_URL}`)
    }
    let result: ApiResponse<{ id?: number | string }>
    try {
      result = await response.json() as ApiResponse<{ id?: number | string }>
    } catch {
      throw new Error(`${UNKNOWN_DRAFT_RESULT}：${DRAFTS_URL}`)
    }
    if (typeof result?.error === 'number' && result.error !== 0) {
      throw new Error(result.error === 3004 ? '少数派登录已失效，请重新登录' : `创建少数派草稿失败：错误码 ${result.error}`)
    }
    const id = String(result?.data?.id ?? '')
    if (result?.error !== 0 || !/^[1-9]\d*$/.test(id)) {
      throw new Error(`${UNKNOWN_DRAFT_RESULT}：${DRAFTS_URL}`)
    }
    return id
  }
}
