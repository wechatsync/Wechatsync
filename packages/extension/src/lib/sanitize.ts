/**
 * Security sanitization helpers for URLs and HTML content.
 */

const BLOCKED_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'IFRAME',
  'FRAME',
  'FRAMESET',
  'OBJECT',
  'EMBED',
  'APPLET',
  'BASE',
  'META',
  'LINK',
  'FORM',
  'NOSCRIPT',
  'TEMPLATE',
])

const URL_ATTRS = new Set(['href', 'src', 'xlink:href', 'action', 'formaction', 'poster'])

/**
 * Check if a URL uses http: or https: protocol.
 */
export function isSafeHttpUrl(rawUrl: string | undefined | null): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false
  try {
    const parsed = new URL(rawUrl.trim())
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Check if a hostname refers to a loopback, private, or link-local address (SSRF defense).
 */
export function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '::' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local')
  ) {
    return true
  }

  // IPv4 private / loopback / link-local / metadata ranges
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])]
    if (a === 127) return true
    if (a === 10) return true
    if (a === 0) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
  }

  // IPv6 ULA (fc00::/7), link-local (fe80::/10), IPv4-mapped (::ffff:...)
  if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')) {
    return true
  }
  if (host.startsWith('::ffff:')) {
    return isPrivateOrLocalHostname(host.slice(7))
  }

  return false
}

/**
 * Check if a URL is a safe external http(s) URL (non-private, non-loopback).
 */
export function isSafeExternalHttpUrl(rawUrl: string | undefined | null): boolean {
  if (!isSafeHttpUrl(rawUrl)) return false
  try {
    const parsed = new URL(rawUrl!.trim())
    return !isPrivateOrLocalHostname(parsed.hostname)
  } catch {
    return false
  }
}

function isSafeAttributeUrl(attrName: string, value: string): boolean {
  const normalized = value.replace(/[\u0000-\u0020]+/g, '').toLowerCase()
  if (!normalized) return true
  if (
    normalized.startsWith('javascript:') ||
    normalized.startsWith('vbscript:') ||
    normalized.startsWith('file:')
  ) {
    return false
  }
  if (normalized.startsWith('data:')) {
    // Allow data:image/* only on img src (exclude svg which can contain scripts)
    if (attrName === 'src') {
      return /^data:image\/(png|jpeg|jpg|gif|webp|bmp|avif);base64,/i.test(normalized)
    }
    return false
  }
  return true
}

/**
 * Sanitize untrusted HTML before inserting into a chrome-extension:// document.
 * Runs in browser/extension DOM contexts (uses DOMParser).
 */
export function sanitizeHtml(html: string): string {
  if (!html) return ''
  const parser = new DOMParser()
  const doc = parser.parseFromString(html, 'text/html')

  const walk = (root: Element) => {
    const children = Array.from(root.children)
    for (const el of children) {
      if (BLOCKED_TAGS.has(el.tagName.toUpperCase())) {
        el.remove()
        continue
      }

      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase()
        if (name.startsWith('on') || name === 'srcdoc') {
          el.removeAttribute(attr.name)
          continue
        }
        if (URL_ATTRS.has(name) && !isSafeAttributeUrl(name, attr.value)) {
          el.removeAttribute(attr.name)
          continue
        }
      }

      walk(el)
    }
  }

  walk(doc.body)
  return doc.body.innerHTML
}
