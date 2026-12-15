export const TRUSTED_WEB_ORIGINS_KEY = 'trustedWebOrigins'
export const PENDING_ORIGIN_REQUESTS_KEY = 'pendingOriginRequests'
export const DISMISSED_ORIGIN_REQUESTS_KEY = 'dismissedOriginRequests'

export interface PendingOriginRequest {
  origin: string
  title?: string
  requestedAt: number
}

const BUILTIN_ORIGINS = new Set([
  'https://www.wechatsync.com',
  'https://wechatsync.com',
  'https://developer.wechatsync.com',
])

export function isBuiltInTrustedOrigin(origin: string): boolean {
  if (BUILTIN_ORIGINS.has(origin)) return true
  try {
    const url = new URL(origin)
    return url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
  } catch {
    return false
  }
}

export function normalizeWebOrigin(input: string): string | null {
  const raw = input.trim()
  if (!raw) return null
  try {
    const url = new URL(raw.includes('://') ? raw : `https://${raw}`)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.origin
  } catch {
    return null
  }
}

export async function isTrustedWebOrigin(origin: string): Promise<boolean> {
  if (!origin || origin === 'null') return false
  if (isBuiltInTrustedOrigin(origin)) return true
  try {
    const stored = await chrome.storage.local.get(TRUSTED_WEB_ORIGINS_KEY)
    const extra = stored[TRUSTED_WEB_ORIGINS_KEY]
    return Array.isArray(extra) && extra.includes(origin)
  } catch {
    return false
  }
}
