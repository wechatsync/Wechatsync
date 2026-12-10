/**
 * 头条号适配器
 *
 * 上游 v2 把头条等 10 个适配器移入私有子模块（gitlink），公开仓库里没有源码。
 * 本文件按官方发布版扩展（Chrome Web Store 2.0.10）中头条适配器的行为重写，
 * 并在包装图片时把 data-caption / alt 写入编辑器原生的图片描述节点，
 * 保证图注既进入「图片描述」字段，也能在图下正常显示。
 */
import { CodeAdapter, type ImageUploadResult } from '../../code-adapter'
import type { Article, AuthResult, SyncResult, PlatformMeta } from '../../../types'
import type { PublishOptions } from '../../types'
import { createLogger } from '../../../lib/logger'

const logger = createLogger('Toutiao')

interface ToutiaoMediaInfo {
  data?: {
    user?: {
      id?: string | number
      screen_name?: string
      https_avatar_url?: string
    }
  }
}

interface ToutiaoUploadResponse {
  code: number
  message?: string
  data?: {
    image_url?: string
    image_uri?: string
    image_width?: number
    image_height?: number
  }
}

interface ToutiaoPublishResponse {
  err_no?: number
  message?: string
  data?: {
    pgc_id?: string | number
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/**
 * 头条编辑器要求图片包在 .pgc-img 容器里，图注写在 .pgc-img-caption。
 * 官方版本会输出一个空的 caption 节点；这里把 data-caption / alt 填进去，
 * 编辑器会自动识别为「图片描述」。
 */
export function withToutiaoImageCaptions(html: string): string {
  return html.replace(/<img\s+([^>]+)>/gi, (_match, rawAttrs: string) => {
    const attrs = rawAttrs
    const caption = (
      attrs.match(/\sdata-caption="([^"]*)"/i)?.[1] ??
      attrs.match(/\salt="([^"]*)"/i)?.[1] ??
      ''
    ).trim()
    const cleanAttrs = attrs.replace(/\sdata-caption="[^"]*"/i, '')
    return `<div class="pgc-img"><img ${cleanAttrs}><p class="pgc-img-caption">${escapeHtml(caption)}</p></div>`
  })
}

export class ToutiaoAdapter extends CodeAdapter {
  readonly meta: PlatformMeta = {
    id: 'toutiao',
    name: '今日头条',
    icon: 'https://sf1-ttcdn-tos.pstatp.com/obj/ttfe/pgcfe/sz/mp_logo.png',
    homepage: 'https://mp.toutiao.com/profile_v4/graphic/publish',
    capabilities: ['article', 'draft', 'image_upload', 'cover'],
  }

  /** 图注来自 data-caption，不能提前删掉 data-* */
  readonly preprocessConfig = {
    outputFormat: 'html' as const,
    removeLinks: true,
    removeEmptyImages: true,
    removeDataAttributes: false,
    flattenNestedBold: true,
    unwrapSingleChildSpans: true,
  }

  private readonly HEADER_RULES = [
    {
      urlFilter: '*://mp.toutiao.com/*',
      headers: {
        'Origin': 'https://mp.toutiao.com',
        'Referer': 'https://mp.toutiao.com/profile_v4/graphic/publish',
      },
      resourceTypes: ['xmlhttprequest'],
    },
  ]

  async checkAuth(): Promise<AuthResult> {
    try {
      const res = await this.get<ToutiaoMediaInfo>(
        'https://mp.toutiao.com/mp/agw/media/get_media_info'
      )
      logger.debug('checkAuth response:', res)
      const user = res.data?.user
      if (!user?.id) {
        return { isAuthenticated: false }
      }
      return {
        isAuthenticated: true,
        userId: String(user.id),
        username: user.screen_name,
        avatar: user.https_avatar_url,
      }
    } catch (error) {
      logger.debug('checkAuth: not logged in -', error)
      return { isAuthenticated: false, error: (error as Error).message }
    }
  }

  private async getCsrfToken(): Promise<string> {
    const response = await this.runtime.fetch('https://mp.toutiao.com/ttwid/check/', {
      method: 'HEAD',
      credentials: 'include',
      headers: {
        'x-secsdk-csrf-request': '1',
        'x-secsdk-csrf-version': '1.2.22',
      },
    })
    const token = response.headers.get('x-ware-csrf-token') || ''
    if (!token) {
      logger.error('csrf token missing', { status: response.status })
      throw new Error(`获取头条 csrf token 失败 (status=${response.status})，请重新登录头条`)
    }
    return token
  }

  async publish(article: Article, options?: PublishOptions): Promise<SyncResult> {
    return this.withHeaderRules(this.HEADER_RULES, async () => {
      logger.info('Starting publish...')

      let content = article.html || ''
      content = content.replace(/<figure[^>]*>\s*<\/figure>/gi, '')
      content = content.replace(/\n{3,}/g, '\n\n')
      content = await this.processImages(content, src => this.uploadImageByUrl(src), {
        skipPatterns: ['pstatp.com', 'toutiao.com', 'byteimg.com'],
        onProgress: options?.onImageProgress,
      })
      content = withToutiaoImageCaptions(content)

      const wordCount = content
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&[a-z]+;/gi, '')
        .replace(/\s+/g, '').length
      const extra = JSON.stringify({
        content_source: 100000000402,
        content_word_cnt: wordCount,
        is_multi_title: 0,
        sub_titles: [],
        gd_ext: {
          entrance: '',
          from_page: 'publisher_mp',
          enter_from: 'PC',
          device_platform: 'mp',
          is_message: 0,
        },
      })
      const titleId = `${Date.now()}_${Math.random().toString().slice(2, 18)}`

      const body = new URLSearchParams()
      body.append('pgc_id', '0')
      body.append('source', '29')
      body.append('extra', extra)
      body.append('content', content)
      body.append('title', article.title)
      body.append(
        'search_creation_info',
        JSON.stringify({ searchTopOne: 0, abstract: '', clue_id: '' })
      )
      body.append('title_id', titleId)
      body.append('mp_editor_stat', '{}')
      body.append('is_refute_rumor', '0')
      body.append('save', '0')
      body.append('timer_status', '0')
      body.append('timer_time', '')
      body.append('educluecard', '')
      body.append('draft_form_data', JSON.stringify({ coverType: 3 }))
      body.append('pgc_feed_covers', '[]')
      body.append('article_ad_type', '0')
      body.append('is_fans_article', '0')
      body.append('govern_forward', '0')
      body.append('praise', '0')
      body.append('disable_praise', '0')
      body.append('tree_plan_article', '0')
      body.append('activity_tag', '0')
      body.append('trends_writing_tag', '0')
      body.append('claim_exclusive', '0')

      const res = await this.publishViaContentScript(
        'https://mp.toutiao.com/mp/agw/article/publish?source=mp&type=article&aid=1231',
        body.toString()
      )
      logger.debug('publish response:', res)

      if (res.err_no !== 0 || !res.data?.pgc_id) {
        throw new Error(`发布失败 (err_no=${res.err_no ?? 'null'}): ${res.message || '无错误信息'}`)
      }

      const pgcId = res.data.pgc_id
      return this.createResult(true, {
        postId: String(pgcId),
        postUrl: `https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=${pgcId}`,
        draftOnly: options?.draftOnly ?? true,
      })
    }).catch(error => this.createResult(false, { error: (error as Error).message }))
  }

  private async ensureToutiaoTab(): Promise<number> {
    if (!this.runtime.tabs) {
      throw new Error('头条发布需要浏览器 tabs API 支持')
    }
    const tabs = await this.runtime.tabs.query('https://mp.toutiao.com/*')
    if (tabs.length > 0 && tabs[0].id) {
      return tabs[0].id
    }
    logger.info('No existing tab found, creating new one...')
    const tab = await this.runtime.tabs.create(
      'https://mp.toutiao.com/profile_v4/graphic/publish',
      false
    )
    await this.runtime.tabs.waitForLoad(tab.id, 30000)
    logger.info('New tab created and loaded:', tab.id)
    return tab.id
  }

  private async publishViaContentScript(
    url: string,
    body: string
  ): Promise<ToutiaoPublishResponse> {
    if (!this.runtime.tabs) {
      throw new Error('头条发布需要浏览器 tabs API 支持')
    }
    const tabId = await this.ensureToutiaoTab()
    logger.debug('Using tab:', tabId, 'to execute fetch in MAIN world')
    const result = await this.runtime.tabs.executeScript(
      tabId,
      async (fetchUrl: string, payload: string) => {
        try {
          const response = await fetch(fetchUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: payload,
            credentials: 'include',
          })
          return { success: true, data: await response.json() }
        } catch (error) {
          return { success: false, error: (error as Error).message }
        }
      },
      [url, body]
    )
    if (!result || !result.success) {
      throw new Error(result?.error || '发布请求失败')
    }
    return result.data as ToutiaoPublishResponse
  }

  protected async uploadImageByUrl(src: string): Promise<ImageUploadResult> {
    const imageResponse = await fetch(src)
    if (!imageResponse.ok) {
      throw new Error('图片下载失败: ' + src)
    }
    const blob = await imageResponse.blob()
    const csrfToken = await this.getCsrfToken()

    const formData = new FormData()
    formData.append('image', blob, 'image.jpg')

    const response = await this.runtime.fetch(
      'https://mp.toutiao.com/spice/image?upload_source=20020002&aid=1231&device_platform=web',
      {
        method: 'POST',
        credentials: 'include',
        headers: { 'x-secsdk-csrf-token': csrfToken },
        body: formData,
      }
    )

    const text = await response.text()
    let res: ToutiaoUploadResponse
    try {
      res = JSON.parse(text) as ToutiaoUploadResponse
    } catch {
      const preview = text.slice(0, 200).replace(/\s+/g, ' ').trim()
      logger.error('upload response not JSON', {
        status: response.status,
        contentType: response.headers.get('content-type') || '',
        preview,
      })
      throw new Error(
        `图片上传响应解析失败 (status=${response.status}, content-type=${response.headers.get('content-type') || ''}): ${preview}`
      )
    }

    logger.debug('Image upload response:', res)
    if (res.code !== 0 || !res.data) {
      throw new Error(res.message || '图片上传失败')
    }
    if (!res.data.image_url || !res.data.image_uri) {
      logger.error('Upload response missing URL:', res)
      throw new Error('图片上传返回数据不完整')
    }

    return {
      url: res.data.image_url,
      attrs: {
        class: '',
        'ic-uri': '',
        image_type: 'image/png',
        mime_type: '',
        web_uri: res.data.image_uri,
        img_width: String(res.data.image_width || 0),
        img_height: String(res.data.image_height || 0),
      },
    }
  }
}
