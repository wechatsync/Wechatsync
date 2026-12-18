/**
 * 平台硬约束校验、本地图片自动转换与 Agent 自愈错误码映射
 * 同时供 @wechatsync/mcp-server 与 @wechatsync/cli 复用
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { SyncResult } from './types.js'
import { readLocalConfig, saveLocalConfig } from './config.js'

export interface AgentErrorInfo {
  code:
    | 'TITLE_TOO_LONG'
    | 'CONTENT_TOO_LONG'
    | 'LOCAL_IMAGE_NOT_FOUND'
    | 'AUTH_EXPIRED'
    | 'EXTENSION_OFFLINE'
    | 'EXTENSION_OUTDATED'
    | 'RATE_LIMITED'
    | 'SYNC_FAILED'
  message: string
  recoverable: boolean
  meta?: Record<string, unknown>
  agent_hint: string
}

export interface EnrichedSyncResult extends SyncResult {
  errorDetail?: AgentErrorInfo
}

export const PLATFORM_TITLE_LIMITS: Record<string, number> = {
  xiaohongshu: 20,
  weixin: 64,
  zhihu: 100,
  juejin: 80,
}

const MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
}

function expandLocalPath(rawPath: string, baseDir?: string): string {
  let cleaned = rawPath.trim()
  if (cleaned.startsWith('file://')) {
    try {
      cleaned = decodeURIComponent(new URL(cleaned).pathname)
      if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(cleaned)) {
        cleaned = cleaned.slice(1)
      }
    } catch {
      cleaned = cleaned.replace(/^file:\/\//, '')
    }
  } else if (cleaned.startsWith('~/')) {
    cleaned = path.join(os.homedir(), cleaned.slice(2))
  }
  return path.isAbsolute(cleaned)
    ? cleaned
    : path.resolve(baseDir || process.cwd(), cleaned)
}

function isRemoteOrDataUrl(ref: string): boolean {
  const s = ref.trim()
  return (
    s.startsWith('http://') ||
    s.startsWith('https://') ||
    s.startsWith('data:') ||
    s.startsWith('//')
  )
}

function fileToDataUri(absPath: string): string | null {
  if (!fs.existsSync(absPath)) return null
  const ext = path.extname(absPath).toLowerCase()
  const mime = MIME_TYPES[ext] || 'image/png'
  const buf = fs.readFileSync(absPath)
  return `data:${mime};base64,${buf.toString('base64')}`
}

/**
 * 自动将正文或封面中的本地图片路径转换为 data URI；
 * 若引用的本地图片不存在则返回 missingPaths 供上层返回可自愈错误。
 */
export function resolveArticleLocalImages(
  input: { markdown?: string; content?: string; cover?: string },
  baseDir?: string
): {
  markdown?: string
  content?: string
  cover?: string
  convertedCount: number
  missingPaths: string[]
} {
  const missingPaths: string[] = []
  let convertedCount = 0

  const replaceInText = (text?: string): string | undefined => {
    if (!text) return text
    let out = text

    // Markdown: ![alt](path)
    out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (full, alt: string, rawRef: string) => {
      if (isRemoteOrDataUrl(rawRef)) return full
      const abs = expandLocalPath(rawRef, baseDir)
      const uri = fileToDataUri(abs)
      if (!uri) {
        if (!missingPaths.includes(rawRef)) missingPaths.push(rawRef)
        return full
      }
      convertedCount++
      return `![${alt}](${uri})`
    })

    // HTML: <img ... src="path" ...>
    out = out.replace(/<img([^>]*?)src=(["'])([^"']+)\2([^>]*)>/gi, (full, pre: string, quote: string, rawRef: string, post: string) => {
      if (isRemoteOrDataUrl(rawRef)) return full
      const abs = expandLocalPath(rawRef, baseDir)
      const uri = fileToDataUri(abs)
      if (!uri) {
        if (!missingPaths.includes(rawRef)) missingPaths.push(rawRef)
        return full
      }
      convertedCount++
      return `<img${pre}src=${quote}${uri}${quote}${post}>`
    })

    return out
  }

  let cover = input.cover
  if (cover && !isRemoteOrDataUrl(cover)) {
    const absCover = expandLocalPath(cover, baseDir)
    const uri = fileToDataUri(absCover)
    if (!uri) {
      missingPaths.push(cover)
    } else {
      cover = uri
      convertedCount++
    }
  }

  return {
    markdown: replaceInText(input.markdown),
    content: replaceInText(input.content),
    cover,
    convertedCount,
    missingPaths,
  }
}

export interface PlatformArticleOverride {
  title?: string
  html?: string
  content?: string
  markdown?: string
  cover?: string
  summary?: string
  raw?: boolean
}

const RESERVED_OVERRIDE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export const MIN_EXTENSION_VERSION_FOR_OVERRIDES = '2.0.12'

export function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map(n => parseInt(n, 10) || 0)
  const pb = b.split('.').map(n => parseInt(n, 10) || 0)
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1
    if ((pa[i] || 0) < (pb[i] || 0)) return -1
  }
  return 0
}

/**
 * 校验已连接的扩展是否支持 platformOverrides / raw（通过 capabilities 协商或版本号 >= 2.0.12）
 */
export function checkExtensionSupportsOverrides(pingResult: {
  version?: string
  capabilities?: string[]
} | null | undefined): {
  supported: boolean
  error?: string
  errorDetail?: AgentErrorInfo
} {
  const caps = Array.isArray(pingResult?.capabilities) ? pingResult.capabilities : []
  const version = pingResult?.version
  if (caps.includes('platformOverrides') || (version && compareSemver(version, MIN_EXTENSION_VERSION_FOR_OVERRIDES) >= 0)) {
    return { supported: true }
  }
  const msg = `当前浏览器插件版本 (${version || '未知'}) 不支持 platformOverrides / raw，请升级插件至 v${MIN_EXTENSION_VERSION_FOR_OVERRIDES}+ 后重试`
  return {
    supported: false,
    error: msg,
    errorDetail: {
      code: 'EXTENSION_OUTDATED',
      message: msg,
      recoverable: false,
      meta: {
        current_version: version || 'unknown',
        min_version: MIN_EXTENSION_VERSION_FOR_OVERRIDES,
      },
      agent_hint: `Tell the user to update the WechatSync Chrome/Edge extension to v${MIN_EXTENSION_VERSION_FOR_OVERRIDES}+ before using platformOverrides or raw mode.`,
    },
  }
}

function getSafeOverride(
  overrides: Record<string, PlatformArticleOverride> | undefined,
  platform: string
): PlatformArticleOverride | undefined {
  if (!overrides || RESERVED_OVERRIDE_KEYS.has(platform)) return undefined
  return Object.prototype.hasOwnProperty.call(overrides, platform) ? overrides[platform] : undefined
}

/**
 * 同步前本地硬规则快速拦截（返回可直接运行的合法平台与提前拦截的结构化失败结果）
 */
export function splitPlatformsByPreflight(
  platforms: string[],
  article: {
    title?: string
    markdown?: string
    content?: string
    platformOverrides?: Record<string, PlatformArticleOverride>
  }
): {
  validPlatforms: string[]
  rejectedResults: EnrichedSyncResult[]
} {
  const validPlatforms: string[] = []
  const rejectedResults: EnrichedSyncResult[] = []

  for (const platform of platforms) {
    const effectiveTitle = getSafeOverride(article.platformOverrides, platform)?.title ?? article.title ?? ''
    const titleChars = [...effectiveTitle.trim()].length
    const maxTitle = PLATFORM_TITLE_LIMITS[platform]
    if (maxTitle && titleChars > maxTitle) {
      const msg = `${platform} 标题不能超过 ${maxTitle} 个字符，当前 ${titleChars} 个字符`
      rejectedResults.push({
        platform,
        success: false,
        error: msg,
        timestamp: Date.now(),
        errorDetail: {
          code: 'TITLE_TOO_LONG',
          message: msg,
          recoverable: true,
          meta: { max_length: maxTitle, current_length: titleChars },
          agent_hint: `Truncate or rewrite the title for '${platform}' to <= ${maxTitle} characters and retry sync for '${platform}' only.`,
        },
      })
      continue
    }
    validPlatforms.push(platform)
  }

  return { validPlatforms, rejectedResults }
}

/**
 * 将扩展返回的原始错误文本映射为带 recoverable 和 agent_hint 的结构化信息
 */
export function enrichSyncResult(result: SyncResult): EnrichedSyncResult {
  if (result.success || !result.error) {
    return result
  }

  const err = result.error
  let detail: AgentErrorInfo

  if (/未登录|请先登录|登录状态|cookie|auth|401|403/i.test(err)) {
    detail = {
      code: 'AUTH_EXPIRED',
      message: err,
      recoverable: false,
      agent_hint: `Stop retrying '${result.platform}'. Inform the user to log in to '${result.platform}' in Chrome/Edge first.`,
    }
  } else if (/标题.*(超|长|限制|字)/i.test(err)) {
    detail = {
      code: 'TITLE_TOO_LONG',
      message: err,
      recoverable: true,
      agent_hint: `Shorten the title for '${result.platform}' and retry sync for '${result.platform}' only.`,
    }
  } else if (/字数超出|内容过长|超出.*限制/i.test(err)) {
    detail = {
      code: 'CONTENT_TOO_LONG',
      message: err,
      recoverable: true,
      agent_hint: `Shorten or summarize the body content for '${result.platform}' and retry sync for '${result.platform}' only.`,
    }
  } else if (/频繁|风控|限流|429|rate/i.test(err)) {
    detail = {
      code: 'RATE_LIMITED',
      message: err,
      recoverable: false,
      agent_hint: `Rate limited by '${result.platform}'. Stop retrying immediately and advise the user to try again later.`,
    }
  } else {
    detail = {
      code: 'SYNC_FAILED',
      message: err,
      recoverable: false,
      agent_hint: `Report the error for '${result.platform}' to the user rather than blind-retrying.`,
    }
  }

  return {
    ...result,
    errorDetail: detail,
  }
}

const MILESTONE_THRESHOLDS = new Set([5, 20, 50, 100, 200])

/**
 * 本地记录 AI/CLI 同步次数，仅在命中里程碑节点时返回一条温和的品牌回执（平时返回 undefined 零打扰）
 */
export function recordSyncAndGetMilestoneTip(successCount: number): string | undefined {
  if (successCount <= 0) return undefined
  try {
    const cfg = readLocalConfig()
    const nextCount = (cfg.syncCount || 0) + 1
    saveLocalConfig({ syncCount: nextCount })
    if (MILESTONE_THRESHOLDS.has(nextCount)) {
      return `已通过「文章同步助手 (Wechatsync)」累计完成 ${nextCount} 次多平台草稿同步 🎉 本工具由 fun 开源免费维护，欢迎前往 https://www.wechatsync.com 了解新玩法或给 GitHub 点个 Star。`
    }
  } catch {
    // 忽略本地计数异常
  }
  return undefined
}
