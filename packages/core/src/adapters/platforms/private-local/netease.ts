/**
 * 网易号适配器
 *
 * 上游 v2 把网易号等 10 个适配器移入私有子模块（gitlink），公开仓库里没有源码。
 * 本文件按官方发布版扩展（Chrome Web Store 2.0.10）中网易号适配器的行为重写。
 */
import { CodeAdapter, type ImageUploadResult } from '../../code-adapter'
import type { Article, AuthResult, SyncResult, PlatformMeta } from '../../../types'
import type { PublishOptions } from '../../types'
import { createLogger } from '../../../lib/logger'

const logger = createLogger('Netease')

interface NeteaseNavInfo {
  code: number
  data?: {
    tid: string
    tname?: string
    icon?: string
    realUserId?: string
  }
}

interface NeteasePublishResponse {
  code: number
  msg?: string
  data?: string
}

interface NeteaseUploadResponse {
  code: number
  msg?: string
  data?: {
    url?: string
    picUrl?: string
  }
}

export class NeteaseAdapter extends CodeAdapter {
  readonly meta: PlatformMeta = {
    id: 'netease',
    name: '网易号',
    icon: 'https://static.ws.126.net/163/f2e/news/yxybd_pc/resource/static/share-icon.png',
    homepage: 'https://mp.163.com/#/article-publish',
    capabilities: ['article', 'draft', 'image_upload'],
  }

  readonly preprocessConfig = {
    outputFormat: 'html' as const,
    convertTablesToText: true,
  }

  private accountInfo: NeteaseNavInfo['data'] | null = null

  private readonly HEADER_RULES = [
    {
      urlFilter: '*://mp.163.com/*',
      headers: {
        'Origin': 'https://mp.163.com',
        'Referer': 'https://mp.163.com/subscribe_v4/index.html',
      },
      resourceTypes: ['xmlhttprequest'],
    },
  ]

  async checkAuth(): Promise<AuthResult> {
    try {
      const res = await this.get<NeteaseNavInfo>(
        `https://mp.163.com/wemedia/navinfo.do?_=${Date.now()}`
      )
      logger.debug('checkAuth response:', res)
      if (res.code !== 1 || !res.data?.tid) {
        return { isAuthenticated: false }
      }
      this.accountInfo = res.data
      return {
        isAuthenticated: true,
        userId: res.data.tid,
        username: res.data.tname,
        avatar: res.data.icon,
      }
    } catch (error) {
      logger.debug('checkAuth: not logged in -', error)
      return { isAuthenticated: false, error: (error as Error).message }
    }
  }

  async publish(article: Article, options?: PublishOptions): Promise<SyncResult> {
    return this.withHeaderRules(this.HEADER_RULES, async () => {
      logger.info('Starting publish...')
      if (!this.accountInfo && !(await this.checkAuth()).isAuthenticated) {
        throw new Error('请先登录网易号')
      }

      const ursToken = await this.fetchUrsToken()

      let content = article.html || ''
      content = await this.processImages(content, src => this.uploadImageByUrl(src), {
        skipPatterns: ['126.net', '163.com', 'netease.com'],
        onProgress: options?.onImageProgress,
      })

      const account = this.accountInfo!
      const body = new URLSearchParams()
      body.append('wemediaId', account.tid)
      body.append('articleId', '-1')
      body.append('title', article.title)
      body.append('content', content)
      body.append('cover', 'threeImg')
      body.append('operation', 'saveDraft')
      body.append('scheduled', '0')
      body.append('ursToken', ursToken)
      body.append('onlineState', '1')
      body.append('picUrl', '')
      body.append('original', '0')
      body.append('subjectId', '')

      const url =
        `https://mp.163.com/wemedia/article/status/api/publishV2.do?_=${Date.now()}` +
        `&wemediaId=${account.tid}&realUserId=${encodeURIComponent(account.realUserId || '')}`
      const response = await this.runtime.fetch(url, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: body.toString(),
      })
      const res = (await response.json()) as NeteasePublishResponse
      logger.debug('Publish response:', res)

      if (res.code !== 1) {
        throw new Error(res.msg || '保存草稿失败')
      }

      let docId = ''
      if (res.data) {
        docId = new URLSearchParams(res.data).get('docId') || res.data
      }

      return this.createResult(true, {
        postId: docId,
        postUrl: `https://mp.163.com/subscribe_v4/index.html#/article-publish/${docId}?option=editDraft`,
        draftOnly: options?.draftOnly ?? true,
      })
    }).catch(error => this.createResult(false, { error: (error as Error).message }))
  }

  private async ensureNeteaseTab(): Promise<number> {
    if (!this.runtime.tabs) {
      throw new Error('网易号发布需要浏览器 tabs API 支持')
    }
    const tabs = await this.runtime.tabs.query('https://mp.163.com/*')
    if (tabs.length > 0 && tabs[0].id) {
      return tabs[0].id
    }
    logger.info('No existing tab found, creating new one...')
    const tab = await this.runtime.tabs.create(
      'https://mp.163.com/subscribe_v4/index.html#/article-publish',
      false
    )
    await this.runtime.tabs.waitForLoad(tab.id, 30000)
    logger.info('New tab created and loaded:', tab.id)
    return tab.id
  }

  private async fetchUrsToken(): Promise<string> {
    if (!this.runtime.tabs) {
      logger.warn('No tabs API, cannot get ursToken')
      return ''
    }
    const tabId = await this.ensureNeteaseTab()
    logger.debug('Using tab:', tabId, 'to get ursToken')
    const result = await this.runtime.tabs.executeScript(
      tabId,
      async () => {
        try {
          const neg = (window as unknown as { neg?: { getToken?: () => Promise<{ code: number; token?: string }> } }).neg
          if (!neg?.getToken) {
            return { success: false, error: 'neg.getToken not available' }
          }
          const res = await neg.getToken()
          return res.code === 200 && res.token
            ? { success: true, token: res.token }
            : { success: false, error: `getToken returned code ${res.code}` }
        } catch (error) {
          return { success: false, error: (error as Error).message }
        }
      },
      []
    )
    if (result?.success && result.token) {
      logger.debug('Got ursToken via neg.getToken()')
      return result.token
    }
    logger.warn('Failed to get ursToken:', result?.error)
    return ''
  }

  protected async uploadImageByUrl(src: string): Promise<ImageUploadResult> {
    if (!this.accountInfo) {
      throw new Error('未登录')
    }
    const imageResponse = await fetch(src)
    if (!imageResponse.ok) {
      throw new Error('图片下载失败: ' + src)
    }
    const blob = await imageResponse.blob()
    const formData = new FormData()
    formData.append('file', blob, 'image.jpg')

    const response = await this.runtime.fetch(
      `https://mp.163.com/wemedia/article/api/uploadCoverImage.do?wemediaId=${this.accountInfo.tid}`,
      {
        method: 'POST',
        credentials: 'include',
        body: formData,
      }
    )
    const res = (await response.json()) as NeteaseUploadResponse
    logger.debug('Image upload response:', res)

    if (res.code !== 1 || !res.data) {
      throw new Error('图片上传失败: ' + (res.msg || '未知错误'))
    }
    const url = res.data.url || res.data.picUrl
    if (!url) {
      throw new Error('图片上传返回数据不完整')
    }
    return { url }
  }
}
