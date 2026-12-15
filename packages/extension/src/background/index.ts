import {
  initAdapters,
  checkAllPlatformsAuth,
  checkPlatformAuth,
  getAllPlatformMetas,
  cancelSync,
  getAdapter,
  getPlatformPreprocessConfigs,
} from '../adapters'
import * as wordpressAdapter from '../adapters/cms/wordpress'
import * as metaweblogAdapter from '../adapters/cms/metaweblog'
import { startMcpClient, stopMcpClient, getMcpStatus, mcpClient } from '../mcp/client'
import { createLogger } from '../lib/logger'
import {
  trackInstall,
  trackCmsSync,
  trackFeatureUse,
  trackArticleExtract,
  trackMcpUsage,
  trackCmsManagement,
  recordInstallTimestamp,
  inferErrorType,
  trackMilestone,
  trackGrowthMetrics,
} from '../lib/analytics'
import { checkSyncFrequency, recordSync } from '../lib/rate-limit'
import { checkForUpdates, isUpdateDismissed } from '../lib/version-check'
import { fetchRemoteConfig, fetchConfigIfNeeded } from '../lib/remote-config'
import {
  performSync,
  generateSyncId,
  saveSyncState,
  clearSyncState,
  SYNC_STATE_KEY,
  BADGE_COLORS,
  type ActiveSyncState,
} from './sync-service'
import {
  isTrustedWebOrigin,
  TRUSTED_WEB_ORIGINS_KEY,
  PENDING_ORIGIN_REQUESTS_KEY,
  DISMISSED_ORIGIN_REQUESTS_KEY,
  type PendingOriginRequest,
} from '../lib/trusted-origins'
import { isSafeExternalHttpUrl } from '../lib/sanitize'

const logger = createLogger('Background')
const EXTENSION_URL_PREFIX = chrome.runtime.getURL('')
const ALLOWED_MAGIC_CALL_METHODS = new Set(['checkAuth', 'uploadImage'])

// 独立授权小窗状态（全局严格单窗口互斥锁，支持并发请求共享同一授权结果）
let activeAuthWindowId: number | null = null
let activeAuthWindowOrigin: string | null = null
let authWindowOpeningPromise: Promise<boolean> | null = null
const pendingAuthWaiters = new Map<string, Array<(allowed: boolean) => void>>()

function settleOriginAuthWaiters(origin: string, allowed: boolean) {
  const waiters = pendingAuthWaiters.get(origin)
  if (!waiters) return
  pendingAuthWaiters.delete(origin)
  for (const resolve of waiters) {
    resolve(allowed)
  }
}

chrome.windows.onRemoved.addListener((windowId) => {
  if (activeAuthWindowId !== null && windowId === activeAuthWindowId) {
    const origin = activeAuthWindowOrigin
    activeAuthWindowId = null
    activeAuthWindowOrigin = null
    if (origin && pendingAuthWaiters.has(origin)) {
      settleOriginAuthWaiters(origin, false)
    }
  }
})

function enqueueOriginAuthWaiter(origin: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      const list = pendingAuthWaiters.get(origin)
      if (list) {
        const idx = list.indexOf(onDone)
        if (idx >= 0) list.splice(idx, 1)
        if (list.length === 0) pendingAuthWaiters.delete(origin)
      }
      resolve(false)
    }, 60000)

    const onDone = (allowed: boolean) => {
      clearTimeout(timer)
      resolve(allowed)
    }

    const list = pendingAuthWaiters.get(origin) || []
    list.push(onDone)
    pendingAuthWaiters.set(origin, list)
  })
}

async function openOriginAuthWindow(origin: string): Promise<boolean> {
  // 1. 若已有同源授权窗（已打开或正在创建中），直接复用等待队列，保证绝不重复弹窗
  if (activeAuthWindowOrigin === origin) {
    if (activeAuthWindowId !== null) {
      chrome.windows.update(activeAuthWindowId, { focused: true }).catch(() => {})
    }
    return enqueueOriginAuthWaiter(origin)
  }

  // 2. 若其他站点正在打开或已打开授权窗，严格不叠弹第 2 个窗口
  if (activeAuthWindowId !== null || authWindowOpeningPromise !== null) {
    return false
  }

  // 3. 同步占位（在任何 await 之前锁定），彻底杜绝并发创建多个窗口
  activeAuthWindowOrigin = origin
  const waiterPromise = enqueueOriginAuthWaiter(origin)

  authWindowOpeningPromise = (async () => {
    try {
      const width = 380
      const height = 380
      let left: number | undefined
      let top: number | undefined
      try {
        const currentWindow = await chrome.windows.getCurrent()
        if (currentWindow.left !== undefined && currentWindow.width !== undefined) {
          left = Math.round(currentWindow.left + (currentWindow.width - width) / 2)
        }
        if (currentWindow.top !== undefined && currentWindow.height !== undefined) {
          top = Math.round(currentWindow.top + (currentWindow.height - height) / 2)
        }
      } catch {
        // ignore
      }

      const win = await chrome.windows.create({
        url: chrome.runtime.getURL('src/popup/index.html') + '#/authorize?origin=' + encodeURIComponent(origin),
        type: 'popup',
        width,
        height,
        left,
        top,
        focused: true,
      })
      activeAuthWindowId = win.id ?? null
      return true
    } catch {
      activeAuthWindowId = null
      activeAuthWindowOrigin = null
      settleOriginAuthWaiters(origin, false)
      return false
    } finally {
      authWindowOpeningPromise = null
    }
  })()

  const opened = await authWindowOpeningPromise
  if (!opened) return false
  return waiterPromise
}

function isExtensionPage(sender?: chrome.runtime.MessageSender): boolean {
  if (!sender || sender.id !== chrome.runtime.id) return false
  return typeof sender.url === 'string' && sender.url.startsWith(EXTENSION_URL_PREFIX)
}

function requireExtensionPage(sender?: chrome.runtime.MessageSender): void {
  if (!isExtensionPage(sender)) {
    throw new Error('Unauthorized message sender')
  }
}

async function requireExtensionOrTrustedSender(sender?: chrome.runtime.MessageSender, allowWeixin = false): Promise<void> {
  if (isExtensionPage(sender)) return
  if (sender?.id === chrome.runtime.id && typeof sender.url === 'string') {
    try {
      const parsed = new URL(sender.url)
      if (allowWeixin && parsed.origin === 'https://mp.weixin.qq.com') return
      if (await isTrustedWebOrigin(parsed.origin)) return
    } catch {
      // fall through
    }
  }
  throw new Error('Unauthorized message sender')
}

function validateWebSocketUrl(url: string): string {
  const trimmed = (url || '').trim()
  if (!trimmed) return ''
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Invalid MCP server URL')
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error('MCP server URL must use ws:// or wss://')
  }
  return trimmed
}

type CMSType = 'wordpress' | 'typecho' | 'metaweblog'

// 消息类型
type MessageAction =
  | { type: 'GET_PLATFORMS' }
  | { type: 'CHECK_ALL_AUTH'; payload?: { forceRefresh?: boolean } }
  | { type: 'CHECK_AUTH'; payload: { platformId: string } }
  | { type: 'SYNC_ARTICLE'; payload: { article: any; platforms: string[]; allSelectedPlatforms?: string[]; skipHistory?: boolean; source?: string; syncId?: string } }
  | { type: 'OPEN_SYNC_PAGE'; path?: string }
  | { type: 'TEST_CMS_CONNECTION'; payload: { type: CMSType; url: string; username: string; password: string } }
  | { type: 'SYNC_TO_CMS'; payload: { accountId: string; article: any } }
  | { type: 'MCP_ENABLE' }
  | { type: 'MCP_DISABLE' }
  | { type: 'MCP_STATUS' }
  | { type: 'MCP_PAIR'; payload: { port: number; nonce: string } }
  | { type: 'MCP_SET_SERVER_URL'; payload: { url: string } }
  | { type: 'MCP_WATCH_START' }
  | { type: 'MCP_WATCH_STOP' }
  | { type: 'TRACK_ARTICLE_EXTRACT'; payload: { source: string; success: boolean; hasTitle?: boolean; hasContent?: boolean; hasCover?: boolean; contentLength?: number } }
  | { type: 'GET_SYNC_STATE' }
  | { type: 'CLEAR_SYNC_STATE' }
  | { type: 'UPDATE_SYNC_STATUS'; payload: { status: 'syncing' | 'completed' } }
  | { type: 'CANCEL_SYNC' }
  | { type: 'START_SYNC_FROM_EDITOR'; article: any; platforms: string[]; syncId?: string }
  | { type: 'UPLOAD_IMAGE'; payload: { src: string; platform?: string } }
  | { type: 'MAGIC_CALL'; payload: { methodName: string; data: any } }
  | { type: 'CLEAR_UPDATE_BADGE' }
  | { type: 'GET_PREPROCESS_CONFIGS'; platforms: string[] }
  | { type: 'TRIGGER_OPEN_EDITOR' }
  | { type: 'REQUEST_ORIGIN_AUTH'; payload?: { userGesture?: boolean } }
  | { type: 'GET_PENDING_ORIGIN_REQUEST'; payload?: { origin?: string } }
  | { type: 'RESOLVE_ORIGIN_AUTH'; payload: { origin: string; allow: boolean } }

/**
 * 消息处理
 */
chrome.runtime.onMessage.addListener((message: MessageAction, sender, sendResponse) => {
  handleMessage(message, sender)
    .then(sendResponse)
    .catch(error => sendResponse({ error: error.message }))

  return true // 异步响应
})

async function handleMessage(message: MessageAction, sender?: chrome.runtime.MessageSender) {
  switch (message.type) {
    case 'GET_PLATFORMS': {
      await initAdapters()
      const platforms = getAllPlatformMetas()
      return { platforms }
    }

    case 'CHECK_ALL_AUTH': {
      await requireExtensionOrTrustedSender(sender, true)
      const forceRefresh = message.payload?.forceRefresh ?? false
      const dslPlatforms = await checkAllPlatformsAuth(forceRefresh)

      // 为 DSL 平台添加 sourceType
      const dslWithType = dslPlatforms.map((p: any) => ({
        ...p,
        sourceType: 'dsl' as const,
      }))

      // 同时加载 CMS 账户
      const cmsStorage = await chrome.storage.local.get('cmsAccounts')
      const cmsAccounts = cmsStorage.cmsAccounts || []
      const cmsPlatforms = cmsAccounts
        .filter((a: any) => a.isConnected)
        .map((a: any) => ({
          id: a.id,
          name: a.name,
          icon: getCmsIcon(a.type),
          homepage: a.url,
          isAuthenticated: true,
          username: a.username,
          sourceType: 'cms' as const,
          cmsType: a.type,
        }))

      const allPlatforms = [...dslWithType, ...cmsPlatforms]
      // 缓存完整平台列表，供 popup 启动时立即渲染
      chrome.storage.local.set({ platformListCache: allPlatforms }).catch(() => {})
      return { platforms: allPlatforms }
    }

    case 'CHECK_AUTH': {
      await requireExtensionOrTrustedSender(sender, true)
      const { platformId } = message.payload
      const auth = await checkPlatformAuth(platformId)
      return { auth }
    }

    case 'SYNC_ARTICLE': {
      await requireExtensionOrTrustedSender(sender, true)
      const { article, platforms, allSelectedPlatforms, skipHistory, source = 'popup', syncId: passedSyncId } = message.payload
      const senderTabId = sender?.tab?.id

      const rateLimitWarning = await checkSyncFrequency(platforms)

      const syncId = passedSyncId || generateSyncId()

      const sendProgress = (msg: Record<string, unknown>) => {
        const msgWithSyncId = { ...msg, syncId }
        chrome.runtime.sendMessage(msgWithSyncId).catch(() => {})
        if (senderTabId) {
          chrome.tabs.sendMessage(senderTabId, msgWithSyncId).catch(() => {})
        }
      }

      const { results: allResults } = await performSync(
        article,
        platforms,
        {
          skipHistory,
          source,
          syncId,
          allSelectedPlatforms,
          // 预处理统一走 performSync 内部的 sendPreprocessMessage
          // （活动标签页 → 全部标签页 → 临时标签页三级 fallback）
        },
        {
          onResult: (result) => {
            sendProgress({ type: 'SYNC_PROGRESS', payload: { result } })
          },
          onImageProgress: (platform, current, total) => {
            sendProgress({ type: 'IMAGE_PROGRESS', payload: { platform, current, total } })
          },
          onDetailProgress: (progress) => {
            sendProgress({ type: 'SYNC_DETAIL_PROGRESS', payload: progress })
          },
        }
      )

      const successfulPlatforms = allResults
        .filter(r => r.success)
        .map(r => r.platform)
      if (successfulPlatforms.length > 0) {
        recordSync(successfulPlatforms).catch(() => {})
      }

      return { results: allResults, rateLimitWarning, syncId }
    }

    case 'OPEN_SYNC_PAGE': {
      requireExtensionPage(sender)
      // 获取扩展的 popup 页面 URL (支持 hash 路由)
      const path = message.path || ''
      const popupUrl = chrome.runtime.getURL('src/popup/index.html') + (path ? `#${path}` : '')

      // 窗口尺寸
      const width = 396
      const height = 560

      // 获取当前窗口信息以计算居中位置
      const currentWindow = await chrome.windows.getCurrent()
      const left = currentWindow.left !== undefined && currentWindow.width !== undefined
        ? Math.round(currentWindow.left + (currentWindow.width - width) / 2)
        : undefined
      const top = currentWindow.top !== undefined && currentWindow.height !== undefined
        ? Math.round(currentWindow.top + (currentWindow.height - height) / 2)
        : undefined

      // 在新窗口中打开同步页面（居中显示）
      await chrome.windows.create({
        url: popupUrl,
        type: 'popup',
        width,
        height,
        left,
        top,
        focused: true,
      })
      return { success: true }
    }

    case 'TEST_CMS_CONNECTION': {
      requireExtensionPage(sender)
      const { type, url, username, password } = message.payload
      const credentials = { url, username, password }

      try {
        let result
        switch (type) {
          case 'wordpress':
            result = await wordpressAdapter.testConnection(credentials)
            break
          case 'typecho':
            result = await metaweblogAdapter.testTypechoConnection(credentials)
            break
          case 'metaweblog':
            result = await metaweblogAdapter.testConnection(credentials)
            break
          default:
            return { success: false, error: '不支持的 CMS 类型' }
        }
        // 追踪 CMS 测试连接
        trackCmsManagement('test', type, result.success).catch(() => {})
        return result
      } catch (error) {
        trackCmsManagement('test', type, false).catch(() => {})
        return { success: false, error: (error as Error).message }
      }
    }

    case 'SYNC_TO_CMS': {
      requireExtensionPage(sender)
      const { accountId, article } = message.payload

      try {
        // 获取账户信息
        const storage = await chrome.storage.local.get(['cmsAccounts', `cms_pwd_${accountId}`])
        const accounts = storage.cmsAccounts || []
        const account = accounts.find((a: any) => a.id === accountId)

        if (!account) {
          return { success: false, error: '账户不存在' }
        }

        const password = storage[`cms_pwd_${accountId}`]
        if (!password) {
          return { success: false, error: '密码未找到，请重新添加账户' }
        }

        const credentials = {
          url: account.url,
          username: account.username,
          password,
        }

        let result
        switch (account.type) {
          case 'wordpress':
            result = await wordpressAdapter.publish(credentials, article, { draftOnly: true })
            break
          case 'typecho':
            result = await metaweblogAdapter.publishToTypecho(credentials, article, { draftOnly: true })
            break
          case 'metaweblog':
            result = await metaweblogAdapter.publish(credentials, article, { draftOnly: true })
            break
          default:
            return { success: false, error: '不支持的 CMS 类型' }
        }

        // 追踪 CMS 同步结果（含错误类型）
        trackCmsSync('popup', account.type, result.success).catch(() => {})
        if (result.success) {
          // 追踪 CMS 用户里程碑
          trackMilestone('cms_user').catch(() => {})
        } else if (result.error) {
          // 额外追踪错误类型用于问题分析
          trackFeatureUse('cms_sync_error', {
            cms_type: account.type,
            error_type: inferErrorType(result.error),
          }).catch(() => {})
        }

        // 更新同步状态（用于 popup 恢复）
        const currentState = await chrome.storage.local.get(SYNC_STATE_KEY)
        const syncState = currentState[SYNC_STATE_KEY] as ActiveSyncState | undefined
        if (syncState) {
          const cmsResult = {
            platform: accountId,
            platformName: account.name,
            success: result.success,
            postUrl: result.postUrl,
            draftOnly: true,
            error: result.error,
          }
          syncState.results.push(cmsResult)
          await saveSyncState(syncState)
        }

        // 记录同步频率
        if (result.success) {
          recordSync([accountId]).catch(() => {})
        }

        return {
          platform: account.name,
          success: result.success,
          postUrl: result.postUrl,
          postId: result.postId,
          error: result.error,
          draftOnly: true,
          timestamp: Date.now(),
        }
      } catch (error) {
        // 更新同步状态（记录失败）
        const currentState = await chrome.storage.local.get(SYNC_STATE_KEY)
        const syncState = currentState[SYNC_STATE_KEY] as ActiveSyncState | undefined
        if (syncState) {
          const cmsResult = {
            platform: accountId,
            platformName: accountId,
            success: false,
            error: (error as Error).message,
          }
          syncState.results.push(cmsResult)
          await saveSyncState(syncState)
        }
        return { success: false, error: (error as Error).message }
      }
    }

    case 'MCP_ENABLE': {
      requireExtensionPage(sender)
      // 检查是否已有 token，没有才生成新的
      const storage = await chrome.storage.local.get(['mcpToken', 'mcpServerUrl'])
      const token = storage.mcpToken || crypto.randomUUID()
      await chrome.storage.local.set({ mcpEnabled: true, mcpToken: token })
      // 设置 token、服务器地址并启动客户端
      mcpClient.setToken(token)
      if (storage.mcpServerUrl) {
        mcpClient.setServerUrl(storage.mcpServerUrl)
      }
      startMcpClient()
      logger.info(' MCP enabled')
      trackMcpUsage('enable').catch(() => {})
      // 追踪 MCP 用户里程碑
      trackMilestone('mcp_user').catch(() => {})
      return { success: true, token }
    }

    case 'MCP_DISABLE': {
      requireExtensionPage(sender)
      // 只关闭连接，保留 token（下次启用时复用）
      await chrome.storage.local.set({ mcpEnabled: false })
      mcpClient.clearToken()
      stopMcpClient()
      logger.info(' MCP disabled')
      trackMcpUsage('disable').catch(() => {})
      return { success: true }
    }

    case 'MCP_SET_SERVER_URL': {
      requireExtensionPage(sender)
      const url = validateWebSocketUrl(message.payload.url)
      await chrome.storage.local.set({ mcpServerUrl: url })
      mcpClient.setServerUrl(url)
      // 地址变更后，断开重连
      if (mcpClient.isConnected()) {
        mcpClient.disconnect()
        mcpClient.resetReconnect()
      } else {
        mcpClient.resetReconnect()
      }
      return { success: true }
    }

    case 'MCP_WATCH_START': {
      requireExtensionPage(sender)
      mcpClient.setActivelyWatched(true)
      return { success: true }
    }

    case 'MCP_WATCH_STOP': {
      requireExtensionPage(sender)
      mcpClient.setActivelyWatched(false)
      return { success: true }
    }

    case 'MCP_STATUS': {
      requireExtensionPage(sender)
      const storage = await chrome.storage.local.get(['mcpEnabled', 'mcpToken', 'mcpServerUrl', 'mcpPairedAt'])
      const mcpStatus = getMcpStatus()
      return {
        enabled: storage.mcpEnabled ?? false,
        connected: mcpStatus.connected,
        token: storage.mcpToken,  // 返回 token 供 MCP Server 使用
        serverUrl: storage.mcpServerUrl || '',
        pairedAt: storage.mcpPairedAt || null,
      }
    }

    case 'MCP_PAIR': {
      // 仅接受来自本机 127.0.0.1 /pair 配对页的握手请求
      const senderUrl = sender?.url || sender?.tab?.url || ''
      let parsedUrl: URL
      try {
        parsedUrl = new URL(senderUrl)
      } catch {
        throw new Error('Invalid sender URL')
      }
      if (parsedUrl.protocol !== 'http:' || parsedUrl.hostname !== '127.0.0.1' || parsedUrl.pathname !== '/pair') {
        throw new Error('Unauthorized pairing origin')
      }

      const { port, nonce } = message.payload || {}
      if (!Number.isInteger(port) || port < 1024 || port > 65535 || Number(parsedUrl.port) !== port) {
        throw new Error('Invalid pairing port')
      }
      if (typeof nonce !== 'string' || !/^[a-zA-Z0-9_-]{16,128}$/.test(nonce)) {
        throw new Error('Invalid pairing nonce')
      }

      const storage = await chrome.storage.local.get(['mcpToken', 'mcpServerUrl'])
      const token = storage.mcpToken || crypto.randomUUID()
      const pairedAt = Date.now()
      await chrome.storage.local.set({ mcpEnabled: true, mcpToken: token, mcpPairedAt: pairedAt })
      mcpClient.setToken(token)
      if (storage.mcpServerUrl) {
        mcpClient.setServerUrl(storage.mcpServerUrl)
      }
      startMcpClient()

      const confirmRes = await fetch(`http://127.0.0.1:${port}/pair/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          nonce,
          token,
          version: chrome.runtime.getManifest().version,
        }),
      })
      if (!confirmRes.ok) {
        throw new Error(`Pairing callback failed (${confirmRes.status})`)
      }

      trackMcpUsage('enable').catch(() => {})
      trackMilestone('mcp_user').catch(() => {})
      return { success: true }
    }

    case 'TRACK_ARTICLE_EXTRACT': {
      const { source, success, hasTitle, hasContent, hasCover, contentLength } = message.payload
      trackArticleExtract(source, success, { hasTitle, hasContent, hasCover, contentLength }).catch(() => {})
      return { success: true }
    }

    case 'GET_SYNC_STATE': {
      const storage = await chrome.storage.local.get(SYNC_STATE_KEY)
      return { syncState: storage[SYNC_STATE_KEY] || null }
    }

    case 'CLEAR_SYNC_STATE': {
      requireExtensionPage(sender)
      await clearSyncState()
      return { success: true }
    }

    case 'UPDATE_SYNC_STATUS': {
      requireExtensionPage(sender)
      const { status } = message.payload
      const currentState = await chrome.storage.local.get(SYNC_STATE_KEY)
      const syncState = currentState[SYNC_STATE_KEY] as ActiveSyncState | undefined
      if (syncState) {
        syncState.status = status
        await saveSyncState(syncState)
      }
      return { success: true }
    }

    case 'CANCEL_SYNC': {
      requireExtensionPage(sender)
      const cancelled = cancelSync()
      logger.info('Sync cancelled:', cancelled)
      return { success: cancelled }
    }

    case 'START_SYNC_FROM_EDITOR': {
      const { article, platforms, syncId: passedSyncId } = message
      const tabId = sender?.tab?.id

      if (!tabId) {
        return { error: 'No tab ID found' }
      }

      const syncId = passedSyncId || generateSyncId()

      const sendToTab = (msg: Record<string, unknown>) => {
        chrome.tabs.sendMessage(tabId, { ...msg, syncId }).catch(() => {})
      }

      const rateLimitWarning = await checkSyncFrequency(platforms)

      const { results: allResults } = await performSync(
        article,
        platforms,
        { source: 'editor', syncId },
        {
          onResult: (result) => {
            sendToTab({ type: 'SYNC_PROGRESS', result })
          },
          onImageProgress: (platform, current, total) => {
            sendToTab({ type: 'IMAGE_PROGRESS', platform, current, total })
          },
          onDetailProgress: (progress) => {
            sendToTab({ type: 'SYNC_DETAIL_PROGRESS', ...progress })
          },
        }
      )

      sendToTab({ type: 'SYNC_COMPLETE', rateLimitWarning })

      const successfulPlatforms = allResults
        .filter((r: any) => r.success)
        .map((r: any) => r.platform)
      if (successfulPlatforms.length > 0) {
        recordSync(successfulPlatforms).catch(() => {})
      }

      return { results: allResults, rateLimitWarning, syncId }
    }

    case 'UPLOAD_IMAGE': {
      await requireExtensionOrTrustedSender(sender)
      const { src, platform = 'weibo' } = message.payload

      try {
        // 获取适配器
        const adapter = await getAdapter(platform)
        if (!adapter) {
          return { error: `Platform not found: ${platform}` }
        }

        // 检查适配器是否支持图片上传
        if (typeof adapter.uploadImage !== 'function') {
          return { error: `Platform ${platform} does not support image upload` }
        }

        // 处理 base64 或 URL
        let blob: Blob

        if (typeof src !== 'string' || !src) {
          return { error: 'Invalid image source' }
        }

        if (src.startsWith('data:')) {
          // data URI 格式: data:image/png;base64,xxxxx
          const matches = src.match(/^data:(image\/(?:png|jpeg|jpg|gif|webp|bmp|avif));base64,(.+)$/i)
          if (!matches) {
            return { error: 'Invalid or unsupported data URI format' }
          }
          const mimeType = matches[1]
          const base64Data = matches[2]
          const binaryStr = atob(base64Data)
          const bytes = new Uint8Array(binaryStr.length)
          for (let i = 0; i < binaryStr.length; i++) {
            bytes[i] = binaryStr.charCodeAt(i)
          }
          blob = new Blob([bytes], { type: mimeType })
        } else {
          if (!isSafeExternalHttpUrl(src)) {
            return { error: 'Image URL is not allowed' }
          }
          // URL 格式，需要先获取图片（不携带跨站 Cookie）
          const response = await fetch(src, { credentials: 'omit' })
          if (!response.ok) {
            return { error: `Failed to fetch image (HTTP ${response.status})` }
          }
          blob = await response.blob()
        }

        // 调用适配器上传
        const url = await adapter.uploadImage(blob)
        return { result: { url, platform } }
      } catch (error) {
        logger.error('Upload image failed:', error)
        return { error: (error as Error).message }
      }
    }

    case 'MAGIC_CALL': {
      await requireExtensionOrTrustedSender(sender)
      const { methodName, data } = message.payload

      try {
        if (typeof methodName !== 'string' || !ALLOWED_MAGIC_CALL_METHODS.has(methodName)) {
          return { error: `Method not allowed: ${String(methodName)}` }
        }

        // 获取平台适配器
        const platform = data?.account?.type || data?.platform || 'weibo'
        const adapter = await getAdapter(platform)

        if (!adapter) {
          return { error: `Platform not found: ${platform}` }
        }

        // 检查方法是否存在
        if (typeof (adapter as any)[methodName] !== 'function') {
          return { error: `Method ${methodName} not found on platform ${platform}` }
        }

        // 调用方法
        const result = await (adapter as any)[methodName](data)
        return { result }
      } catch (error) {
        logger.error(`Magic call ${methodName} failed:`, error)
        return { error: (error as Error).message }
      }
    }

    case 'CLEAR_UPDATE_BADGE': {
      requireExtensionPage(sender)
      // 清除版本更新 badge
      await chrome.action.setBadgeText({ text: '' })
      logger.info('Update badge cleared')
      return { success: true }
    }

    case 'GET_PREPROCESS_CONFIGS': {
      // 获取平台预处理配置（供 content script 使用）
      await initAdapters()
      const configs = getPlatformPreprocessConfigs(message.platforms)
      // 用户的深度格式清理设置在此注入，编辑器路径预计算 platformContents 时才能生效
      const { deepCleanEnabled = false } = await chrome.storage.local.get('deepCleanEnabled')
      for (const key of Object.keys(configs)) {
        configs[key] = { ...configs[key], normalizeViaMarkdown: deepCleanEnabled }
      }
      return { configs }
    }

    case 'TRIGGER_OPEN_EDITOR': {
      // 悬浮按钮触发，与右键菜单逻辑相同
      const tabId = sender?.tab?.id
      if (!tabId) return { success: false }

      const dslPlatforms = await checkAllPlatformsAuth(false)
      const dslWithType = dslPlatforms.map((p: any) => ({
        ...p,
        sourceType: 'dsl' as const,
      }))

      const cmsStorage = await chrome.storage.local.get('cmsAccounts')
      const cmsAccounts = cmsStorage.cmsAccounts || []
      const cmsPlatforms = cmsAccounts
        .filter((a: any) => a.isConnected)
        .map((a: any) => ({
          id: a.id,
          name: a.name,
          icon: getCmsIcon(a.type),
          homepage: a.url,
          isAuthenticated: true,
          username: a.username,
          sourceType: 'cms' as const,
          cmsType: a.type,
        }))

      const { hiddenPlatforms: hidden = [] } = await chrome.storage.local.get('hiddenPlatforms')
      chrome.tabs.sendMessage(tabId, {
        type: 'OPEN_EDITOR',
        platforms: [...dslWithType, ...cmsPlatforms].filter(p => !hidden.includes(p.id)),
        selectedPlatforms: [],
      })
      return { success: true }
    }

    case 'REQUEST_ORIGIN_AUTH': {
      // 仅允许顶层网页触发授权请求，拦截所有第三方 iframe 骚扰
      if (!sender || sender.id !== chrome.runtime.id || sender.frameId !== 0 || !sender.url) {
        return { status: 'ignored' }
      }
      let origin: string
      try {
        const parsed = new URL(sender.url)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return { status: 'ignored' }
        }
        origin = parsed.origin
      } catch {
        return { status: 'ignored' }
      }

      if (await isTrustedWebOrigin(origin)) {
        return { status: 'trusted' }
      }

      const sessionData = await chrome.storage.session.get([
        PENDING_ORIGIN_REQUESTS_KEY,
        DISMISSED_ORIGIN_REQUESTS_KEY,
      ])
      const dismissed: string[] = Array.isArray(sessionData[DISMISSED_ORIGIN_REQUESTS_KEY])
        ? sessionData[DISMISSED_ORIGIN_REQUESTS_KEY]
        : []
      if (dismissed.includes(origin)) {
        return { status: 'dismissed' }
      }

      const pending: Record<string, PendingOriginRequest> =
        (sessionData[PENDING_ORIGIN_REQUESTS_KEY] as Record<string, PendingOriginRequest>) || {}
      pending[origin] = {
        origin,
        title: sender.tab?.title || '',
        requestedAt: Date.now(),
      }
      // 限制缓存上限，防止异常刷屏
      const entries = Object.values(pending)
        .sort((a, b) => b.requestedAt - a.requestedAt)
        .slice(0, 10)
      const trimmed: Record<string, PendingOriginRequest> = {}
      for (const item of entries) trimmed[item.origin] = item

      await chrome.storage.session.set({ [PENDING_ORIGIN_REQUESTS_KEY]: trimmed })

      if (sender.tab?.id) {
        chrome.action.setBadgeText({ text: '?', tabId: sender.tab.id }).catch(() => {})
        chrome.action.setBadgeBackgroundColor({ color: BADGE_COLORS.partial, tabId: sender.tab.id }).catch(() => {})
      }

      // 仅当用户在网页上有过交互手势时弹出独立授权小窗（防页面静默加载时乱弹窗）
      if (message.payload?.userGesture) {
        const allowed = await openOriginAuthWindow(origin)
        return { status: allowed ? 'trusted' : 'denied', origin }
      }

      return { status: 'pending', origin }
    }

    case 'GET_PENDING_ORIGIN_REQUEST': {
      requireExtensionPage(sender)
      const sessionData = await chrome.storage.session.get(PENDING_ORIGIN_REQUESTS_KEY)
      const pending = (sessionData[PENDING_ORIGIN_REQUESTS_KEY] as Record<string, PendingOriginRequest>) || {}

      // 若调用方指定了 origin（例如独立授权窗 #/authorize?origin=...），精确返回该 origin
      const requestedOrigin = message.payload?.origin
      if (requestedOrigin && pending[requestedOrigin] && !(await isTrustedWebOrigin(requestedOrigin))) {
        return { request: pending[requestedOrigin] }
      }

      // 否则优先返回当前活动标签页的待授权请求
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true })
      let activeOrigin: string | null = null
      if (activeTab?.url) {
        try {
          const parsed = new URL(activeTab.url)
          if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            activeOrigin = parsed.origin
          }
        } catch {
          // ignore
        }
      }

      if (activeOrigin && pending[activeOrigin] && !(await isTrustedWebOrigin(activeOrigin))) {
        return { request: pending[activeOrigin] }
      }

      // 回退：返回最近一条尚未授权的请求
      const sorted = Object.values(pending).sort((a, b) => b.requestedAt - a.requestedAt)
      for (const item of sorted) {
        if (!(await isTrustedWebOrigin(item.origin))) {
          return { request: item }
        }
      }

      return { request: null }
    }

    case 'RESOLVE_ORIGIN_AUTH': {
      requireExtensionPage(sender)
      const { origin, allow } = message.payload || {}
      if (typeof origin !== 'string' || !origin) {
        return { success: false, error: 'Invalid origin' }
      }

      const sessionData = await chrome.storage.session.get([
        PENDING_ORIGIN_REQUESTS_KEY,
        DISMISSED_ORIGIN_REQUESTS_KEY,
      ])
      const pending = { ...((sessionData[PENDING_ORIGIN_REQUESTS_KEY] as Record<string, PendingOriginRequest>) || {}) }
      delete pending[origin]

      if (allow) {
        const localData = await chrome.storage.local.get(TRUSTED_WEB_ORIGINS_KEY)
        const current: string[] = Array.isArray(localData[TRUSTED_WEB_ORIGINS_KEY])
          ? localData[TRUSTED_WEB_ORIGINS_KEY]
          : []
        if (!current.includes(origin)) {
          await chrome.storage.local.set({ [TRUSTED_WEB_ORIGINS_KEY]: [...current, origin] })
        }
        await chrome.storage.session.set({ [PENDING_ORIGIN_REQUESTS_KEY]: pending })
      } else {
        const dismissed: string[] = Array.isArray(sessionData[DISMISSED_ORIGIN_REQUESTS_KEY])
          ? sessionData[DISMISSED_ORIGIN_REQUESTS_KEY]
          : []
        const nextDismissed = dismissed.includes(origin) ? dismissed : [...dismissed, origin]
        await chrome.storage.session.set({
          [PENDING_ORIGIN_REQUESTS_KEY]: pending,
          [DISMISSED_ORIGIN_REQUESTS_KEY]: nextDismissed,
        })
      }

      // 清理匹配该 origin 的标签页角标
      const tabs = await chrome.tabs.query({})
      for (const tab of tabs) {
        if (!tab.id || !tab.url) continue
        try {
          if (new URL(tab.url).origin === origin) {
            chrome.action.setBadgeText({ text: '', tabId: tab.id }).catch(() => {})
          }
        } catch {
          // ignore
        }
      }

      settleOriginAuthWaiters(origin, Boolean(allow))
      if (activeAuthWindowOrigin === origin) {
        const winId = activeAuthWindowId
        activeAuthWindowId = null
        activeAuthWindowOrigin = null
        // 若从 Popup 卡片等其他入口完成授权，顺手关闭已打开的独立授权窗避免残留
        if (winId !== null && sender?.tab?.windowId !== winId) {
          chrome.windows.remove(winId).catch(() => {})
        }
      }

      return { success: true }
    }

    default:
      return { error: 'Unknown message type' }
  }
}

/**
 * 创建右键菜单
 */
function createContextMenu() {
  chrome.contextMenus.create({
    id: 'wechatsync-open-editor',
    title: '同步助手 - 提取并编辑文章',
    contexts: ['page', 'selection'],
  })
}

// CMS 图标
function getCmsIcon(type: string): string {
  switch (type) {
    case 'wordpress':
      return 'https://s.w.org/style/images/about/WordPress-logotype-simplified.png'
    case 'typecho':
      return chrome.runtime.getURL('assets/typecho.ico')
    case 'metaweblog':
      return 'https://www.cnblogs.com/favicon.ico'
    default:
      return chrome.runtime.getURL('assets/icon-48.png')
  }
}

/**
 * 处理右键菜单点击
 */
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'wechatsync-open-editor' && tab?.id) {
    try {
      // 获取 DSL 平台
      const dslPlatforms = await checkAllPlatformsAuth(false)

      // 为 DSL 平台添加 sourceType
      const dslWithType = dslPlatforms.map((p: any) => ({
        ...p,
        sourceType: 'dsl' as const,
      }))

      // 获取 CMS 账户
      const cmsStorage = await chrome.storage.local.get('cmsAccounts')
      const cmsAccounts = cmsStorage.cmsAccounts || []
      const cmsPlatforms = cmsAccounts
        .filter((a: any) => a.isConnected)
        .map((a: any) => ({
          id: a.id,
          name: a.name,
          icon: getCmsIcon(a.type),
          homepage: a.url,
          isAuthenticated: true,
          username: a.username,
          sourceType: 'cms' as const,
          cmsType: a.type,
        }))

      // 合并所有平台，过滤用户隐藏的平台
      const { hiddenPlatforms: hidden = [] } = await chrome.storage.local.get('hiddenPlatforms')
      const allPlatforms = [...dslWithType, ...cmsPlatforms].filter(p => !hidden.includes(p.id))

      // 发送消息到 content script 打开编辑器
      chrome.tabs.sendMessage(tab.id, {
        type: 'OPEN_EDITOR',
        platforms: allPlatforms,
        selectedPlatforms: [], // 右键打开时默认选中所有已登录平台
      })
    } catch (error) {
      logger.error(' Failed to open editor from context menu:', error)
    }
  }
})

/**
 * 扩展安装/更新
 */
chrome.runtime.onInstalled.addListener(async details => {
  logger.info(' Installed:', details.reason, details.previousVersion)

  // 创建右键菜单
  createContextMenu()

  // 预加载适配器
  await initAdapters()

  // 追踪安装/更新
  trackInstall(details.reason, details.previousVersion).catch(() => {})

  // 拉取远程配置
  fetchRemoteConfig().catch(() => {})

  // 记录安装时间（用于首次同步追踪）
  if (details.reason === 'install') {
    recordInstallTimestamp().catch(() => {})
  }

  // 升级时打开 changelog 页面（仅在重要版本列表中触发，v2.0.11 不弹出）
  if (details.reason === 'update') {
    const previousVersion = details.previousVersion || '0.0.0'
    const currentVersion = chrome.runtime.getManifest().version

    // 重要版本升级时显示更新日志
    const showChangelogVersions = ['2.0.8', '2.0.9', '2.0.10']
    if (
      showChangelogVersions.includes(currentVersion) ||
      (previousVersion.startsWith('1.') && currentVersion.startsWith('2.'))
    ) {
      chrome.tabs.create({
        url: 'https://www.wechatsync.com/changelog?from=' + previousVersion + '&to=' + currentVersion,
        active: true,
      })
    }
  }

  // 首次安装时打开欢迎页
  if (details.reason === 'install') {
    chrome.tabs.create({
      url: 'https://www.wechatsync.com/?utm_source=extension&utm_medium=install',
      active: true,
    })
  }
})

/**
 * 启动时初始化 MCP（如果已启用）
 */
async function initMcpIfEnabled() {
  const storage = await chrome.storage.local.get(['mcpEnabled', 'mcpToken', 'mcpServerUrl'])
  if (storage.mcpEnabled) {
    if (storage.mcpToken) {
      mcpClient.setToken(storage.mcpToken)
      logger.info(' Starting MCP client with existing token...')
    } else {
      // 没有 token，生成新的
      const token = crypto.randomUUID()
      await chrome.storage.local.set({ mcpToken: token })
      mcpClient.setToken(token)
      logger.info(' Starting MCP client with new token...')
    }
    // 加载自定义服务器地址（支持远程桥接）
    if (storage.mcpServerUrl) {
      mcpClient.setServerUrl(storage.mcpServerUrl)
    }
    startMcpClient()
  }
}

// 启动 MCP 客户端（如果已启用）
initMcpIfEnabled()

/**
 * 预检查平台认证状态（后台静默执行）
 * 在扩展启动/安装时预热缓存，提升 popup 打开速度
 */
async function preCheckPlatformsAuth() {
  logger.info(' Pre-checking platform auth...')
  try {
    await checkAllPlatformsAuth(false) // 使用缓存，不强制刷新
    logger.info(' Pre-check completed')
  } catch (error) {
    logger.error(' Pre-check failed:', error)
  }
}

// 浏览器启动时预检查
chrome.runtime.onStartup.addListener(() => {
  logger.info(' Browser started, pre-checking auth...')
  preCheckPlatformsAuth()
})

// Service Worker 激活时也预检查（首次加载或唤醒）
preCheckPlatformsAuth()

// 设置每日增长指标追踪
chrome.alarms.create('daily_growth_metrics', { periodInMinutes: 24 * 60 })
// 设置远程配置定期拉取（每 6 小时）
chrome.alarms.create('remote_config_fetch', { periodInMinutes: 6 * 60 })
// 设置 MCP 后台唤醒保活（每 30 秒检查一次，防止 MV3 Service Worker 休眠断连）
chrome.alarms.create('mcp_keepalive', { periodInMinutes: 0.5 })
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'daily_growth_metrics') {
    trackGrowthMetrics().catch(() => {})
  }
  if (alarm.name === 'remote_config_fetch') {
    fetchRemoteConfig().catch(() => {})
  }
  if (alarm.name === 'mcp_keepalive') {
    initMcpIfEnabled().catch(() => {})
  }
})

// 首次启动时也追踪一次增长指标
trackGrowthMetrics().catch(() => {})

// 首次启动时拉取远程配置（带缓存检查）
fetchConfigIfNeeded().catch(() => {})

// 检查版本更新（用于 ZIP 安装用户）
// 如有新版本，在扩展图标上显示 badge 提醒
checkForUpdates().then(async (result) => {
  if (result.hasUpdate && result.info) {
    // 检查用户是否已忽略此版本
    const isDismissed = await isUpdateDismissed(result.info.version)
    if (!isDismissed) {
      // 显示更新 badge
      await chrome.action.setBadgeText({ text: 'NEW' })
      await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLORS.update })
      logger.info('Update badge shown for version:', result.info.version)
    }
  }
}).catch(() => {})

/**
 * 清理遗留的动态规则（防止扩展崩溃后规则残留影响其他网站）
 */
async function clearOrphanedRules() {
  try {
    const rules = await chrome.declarativeNetRequest.getDynamicRules()
    if (rules.length > 0) {
      logger.info(`Clearing ${rules.length} orphaned dynamic rules...`)
      await chrome.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: rules.map(r => r.id),
      })
      logger.info('Orphaned rules cleared')
    }
  } catch (error) {
    logger.error('Failed to clear orphaned rules:', error)
  }
}

// 启动时清理遗留规则
clearOrphanedRules()

logger.info('Service Worker started')
