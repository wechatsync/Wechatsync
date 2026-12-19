/**
 * Mermaid / Inline SVG Rasterizer (Content Script environment, zero external deps)
 *
 * WeChat and most publishing platforms strip inline <svg> tags from article HTML,
 * and article extractors (Readability / Defuddle / Safari Reader) also drop inline <svg>.
 *
 * This module detects rendered Mermaid <svg> diagrams in the live DOM, converts
 * <foreignObject> HTML labels to native SVG <text>/<tspan> (since Chrome blocks
 * <foreignObject> inside <img>-loaded SVGs), rasterizes them to crisp 2x PNG data URIs
 * via Canvas, and supports in-place DOM swap + lossless restore after extraction.
 */

import { createLogger } from './logger'

const logger = createLogger('MermaidRasterizer')

const SVG_NS = 'http://www.w3.org/2000/svg'
const MAX_CANVAS_DIM = 4096
const RASTER_TIMEOUT_MS = 5000
const MIN_DIAGRAM_SIZE = 24
const PADDING_PX = 16

const MERMAID_ARIA_ROLES = new Set([
  'flowchart',
  'flowchart-v2',
  'sequence',
  'class',
  'state',
  'er',
  'gantt',
  'pie',
  'gitgraph',
  'mindmap',
  'timeline',
  'journey',
  'quadrantchart',
  'requirement',
  'c4',
  'sankey',
  'xychart',
  'block',
  'packet',
  'kanban',
  'architecture',
  'radar',
])

const MERMAID_CONTAINER_SELECTOR = [
  '.mermaid',
  '.mermaid-flowchart',
  '.mermaid-container',
  '[data-mermaid]',
  'code.language-mermaid',
  'pre.mermaid',
].join(', ')

export interface MermaidSvgBackup {
  parent: Node
  original: Element
  placeholder: Element
}

/**
 * Determine whether an inline <svg> element is a rendered Mermaid diagram.
 */
export function isMermaidSvg(svg: Element): boolean {
  if (svg.tagName.toLowerCase() !== 'svg') return false
  if (svg.closest('[data-wechatsync-ui]')) return false

  const id = (svg.getAttribute('id') || '').toLowerCase()
  const ariaRole = (svg.getAttribute('aria-roledescription') || '').toLowerCase()
  const className = typeof svg.getAttribute('class') === 'string'
    ? (svg.getAttribute('class') || '').toLowerCase()
    : ''

  const hasMermaidIdentity =
    id.startsWith('mermaid') ||
    MERMAID_ARIA_ROLES.has(ariaRole) ||
    className.includes('mermaid') ||
    className.includes('flowchart') ||
    Boolean(svg.closest(MERMAID_CONTAINER_SELECTOR))

  if (!hasMermaidIdentity) return false

  // Guard against tiny decorative icons if layout box is available
  if (typeof svg.getBoundingClientRect === 'function') {
    const rect = svg.getBoundingClientRect()
    if ((rect.width > 0 || rect.height > 0) && (rect.width < MIN_DIAGRAM_SIZE || rect.height < MIN_DIAGRAM_SIZE)) {
      return false
    }
  }

  return true
}

/**
 * Extract logical text lines from a <foreignObject> element, preserving <br> and block boundaries.
 */
export function extractForeignObjectLines(fo: Element): string[] {
  const lines: string[] = []
  let current = ''

  const flush = () => {
    const trimmed = current.replace(/\s+/g, ' ').trim()
    if (trimmed) lines.push(trimmed)
    current = ''
  }

  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      // TEXT_NODE
      current += node.textContent || ''
      return
    }
    if (node.nodeType !== 1) return

    const el = node as Element
    const tag = el.tagName.toLowerCase()
    if (tag === 'br') {
      flush()
      return
    }

    const isBlock = tag === 'div' || tag === 'p' || tag === 'li' || tag === 'tr' || tag === 'h1' || tag === 'h2' || tag === 'h3'
    if (isBlock && current.trim()) {
      flush()
    }

    for (let i = 0; i < el.childNodes.length; i++) {
      walk(el.childNodes[i])
    }

    if (isBlock) {
      flush()
    }
  }

  walk(fo)
  flush()
  return lines
}

function parseNumericAttr(el: Element, attr: string, fallback = 0): number {
  const raw = el.getAttribute(attr)?.trim()
  if (!raw || raw.endsWith('%')) return fallback
  const parsed = parseFloat(raw)
  return Number.isFinite(parsed) ? parsed : fallback
}

function isTooLightForWhiteBg(color: string): boolean {
  const m = color.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i)
  if (!m) return false
  const r = Number(m[1])
  const g = Number(m[2])
  const b = Number(m[3])
  // Relative luminance (0-255 scale); >200 is unreadable on #ffffff canvas
  const luminance = 0.299 * r + 0.587 * g + 0.114 * b
  return luminance > 200
}

/**
 * Resolve rendered dimensions for an <svg> element.
 */
export function getSvgDimensions(svg: Element): { width: number; height: number } {
  if (typeof svg.getBoundingClientRect === 'function') {
    const rect = svg.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) {
      return { width: Math.ceil(rect.width), height: Math.ceil(rect.height) }
    }
  }

  const viewBox = svg.getAttribute('viewBox')
  if (viewBox) {
    const parts = viewBox.trim().split(/[\s,]+/).map(Number)
    if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
      return { width: Math.ceil(parts[2]), height: Math.ceil(parts[3]) }
    }
  }

  const width = parseNumericAttr(svg, 'width', 600)
  const height = parseNumericAttr(svg, 'height', 400)
  return {
    width: Math.max(1, Math.ceil(width)),
    height: Math.max(1, Math.ceil(height)),
  }
}

/**
 * Convert all <foreignObject> nodes in a cloned SVG to native SVG <text>/<tspan>
 * so Chrome can render the SVG when loaded via <img src="data:image/svg+xml,...">.
 */
export function replaceForeignObjectsWithSvgText(
  clonedSvg: Element,
  sourceSvg?: Element
): void {
  const doc = clonedSvg.ownerDocument
  const clonedFos = Array.from(clonedSvg.querySelectorAll('foreignObject'))
  const sourceFos = sourceSvg ? Array.from(sourceSvg.querySelectorAll('foreignObject')) : []

  clonedFos.forEach((fo, index) => {
    const lines = extractForeignObjectLines(fo)
    if (lines.length === 0) {
      fo.remove()
      return
    }

    const x = parseNumericAttr(fo, 'x', 0)
    const y = parseNumericAttr(fo, 'y', 0)
    let width = parseNumericAttr(fo, 'width', 0)
    let height = parseNumericAttr(fo, 'height', 0)

    let fontSize = 14
    let fill = '#333333'
    let fontFamily = 'sans-serif'
    let fontWeight = 'normal'

    const origFo = sourceFos[index]
    if (origFo && (width <= 0 || height <= 0) && typeof origFo.getBoundingClientRect === 'function') {
      const rect = origFo.getBoundingClientRect()
      if (width <= 0 && rect.width > 0) width = rect.width
      if (height <= 0 && rect.height > 0) height = rect.height
    }
    if (origFo && typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const textHost = origFo.querySelector('span, p, div') || origFo
      try {
        const style = window.getComputedStyle(textHost)
        const parsedSize = parseFloat(style.fontSize)
        if (Number.isFinite(parsedSize) && parsedSize > 0) fontSize = parsedSize
        if (style.color && style.color !== 'rgba(0, 0, 0, 0)' && !isTooLightForWhiteBg(style.color)) {
          fill = style.color
        }
        if (style.fontFamily) fontFamily = style.fontFamily
        if (style.fontWeight) fontWeight = style.fontWeight
      } catch {
        // Ignore computed style errors in non-browser/detached environments
      }
    }

    const lineHeight = fontSize * 1.3
    const centerX = width > 0 ? x + width / 2 : x
    const totalTextHeight = lines.length * lineHeight
    const firstLineY = height > 0
      ? y + (height - totalTextHeight) / 2 + fontSize * 0.85
      : y + fontSize

    const textEl = doc.createElementNS(SVG_NS, 'text')
    textEl.setAttribute('x', String(centerX))
    textEl.setAttribute('y', String(firstLineY))
    textEl.setAttribute('text-anchor', width > 0 ? 'middle' : 'start')
    textEl.setAttribute('fill', fill)
    textEl.setAttribute('font-size', `${fontSize}px`)
    textEl.setAttribute('font-family', fontFamily)
    if (fontWeight && fontWeight !== 'normal' && fontWeight !== '400') {
      textEl.setAttribute('font-weight', fontWeight)
    }

    lines.forEach((line, lineIdx) => {
      const tspan = doc.createElementNS(SVG_NS, 'tspan')
      tspan.setAttribute('x', String(centerX))
      if (lineIdx > 0) {
        tspan.setAttribute('dy', String(lineHeight))
      }
      tspan.textContent = line
      textEl.appendChild(tspan)
    })

    fo.parentNode?.replaceChild(textEl, fo)
  })
}

/**
 * Clone, sanitize, and prepare an inline <svg> for standalone image serialization.
 */
export function prepareSvgForRasterization(
  svg: Element,
  width: number,
  height: number,
  scale = 1
): Element {
  const clone = svg.cloneNode(true) as Element

  // Strip unsafe elements and inline event handlers
  clone.querySelectorAll('script, iframe, object, embed').forEach((el) => el.remove())
  const allEls = [clone, ...Array.from(clone.querySelectorAll('*'))]
  for (const el of allEls) {
    for (const attr of Array.from(el.attributes)) {
      if (attr.name.toLowerCase().startsWith('on')) {
        el.removeAttribute(attr.name)
      }
    }
  }

  // Ensure XML namespaces and explicit scaled dimensions (so Chrome rasterizes the SVG
  // natively at HiDPI vector resolution instead of upscaling a 1x bitmap)
  clone.setAttribute('xmlns', SVG_NS)
  clone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink')
  if (!clone.getAttribute('viewBox')) {
    clone.setAttribute('viewBox', `0 0 ${width} ${height}`)
  }
  const scaledW = Math.max(1, Math.round(width * scale))
  const scaledH = Math.max(1, Math.round(height * scale))
  clone.setAttribute('width', String(scaledW))
  clone.setAttribute('height', String(scaledH))
  // Clear inline max-width/width/height styles that could clamp standalone SVG rendering
  const inlineStyle = clone.getAttribute('style')
  if (inlineStyle) {
    const cleanedStyle = inlineStyle
      .replace(/(?:^|;)\s*(?:max-width|width|height)\s*:[^;]*/gi, '')
      .replace(/^;+|;+$/g, '')
      .trim()
    if (cleanedStyle) {
      clone.setAttribute('style', cleanedStyle)
    } else {
      clone.removeAttribute('style')
    }
  }

  replaceForeignObjectsWithSvgText(clone, svg)
  return clone
}

/**
 * Rasterize a single inline <svg> into a crisp 3x HiDPI PNG data URI (white background).
 */
export async function rasterizeSvgToPngDataUrl(svg: Element): Promise<string | null> {
  try {
    const { width, height } = getSvgDimensions(svg)
    const targetW = width + PADDING_PX * 2
    const targetH = height + PADDING_PX * 2
    const scale = Math.min(
      3,
      MAX_CANVAS_DIM / Math.max(1, targetW),
      MAX_CANVAS_DIM / Math.max(1, targetH)
    )

    const prepared = prepareSvgForRasterization(svg, width, height, scale)
    const serialized = new XMLSerializer().serializeToString(prepared)
    const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(serialized)}`

    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image()
      const timer = window.setTimeout(() => {
        reject(new Error('SVG rasterization timed out'))
      }, RASTER_TIMEOUT_MS)

      image.onload = () => {
        window.clearTimeout(timer)
        resolve(image)
      }
      image.onerror = () => {
        window.clearTimeout(timer)
        reject(new Error('Failed to load serialized SVG into Image'))
      }
      image.src = svgDataUrl
    })

    const pad = Math.round(PADDING_PX * scale)
    const drawW = Math.max(1, Math.round(width * scale))
    const drawH = Math.max(1, Math.round(height * scale))

    const canvas = document.createElement('canvas')
    canvas.width = drawW + pad * 2
    canvas.height = drawH + pad * 2

    const ctx = canvas.getContext('2d')
    if (!ctx) return null

    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(img, pad, pad, drawW, drawH)

    return canvas.toDataURL('image/png')
  } catch (error) {
    logger.warn('Failed to rasterize Mermaid SVG:', error)
    return null
  }
}

/**
 * Find the outermost Mermaid wrapper to replace when the SVG lives inside a dedicated
 * <pre> block (so Readability/Defuddle and code block simplifiers treat it as an image).
 */
function findReplacementTarget(svg: Element): { target: Element; wrapInParagraph: boolean } {
  const pre = svg.closest('pre')
  if (pre && pre.querySelectorAll('svg').length === 1) {
    // Only replace <pre> if it has no other non-mermaid images
    const otherImgs = pre.querySelectorAll('img')
    if (otherImgs.length === 0) {
      return { target: pre, wrapInParagraph: true }
    }
  }
  return { target: svg, wrapInParagraph: false }
}

/**
 * Rasterize all Mermaid <svg> elements in `root` in-place before article extraction.
 * Call `restoreMermaidSvgs(backups)` in a `finally` block to restore the live page DOM.
 */
export async function backupAndRasterizeMermaidSvgs(
  root: Element = document.body
): Promise<MermaidSvgBackup[]> {
  const svgs = Array.from(root.querySelectorAll('svg')).filter(isMermaidSvg)
  if (svgs.length === 0) return []

  const backups: MermaidSvgBackup[] = []
  const replacedTargets = new Set<Element>()

  for (const svg of svgs) {
    const { target, wrapInParagraph } = findReplacementTarget(svg)
    if (replacedTargets.has(target) || !target.parentNode) continue

    const dataUrl = await rasterizeSvgToPngDataUrl(svg)
    if (!dataUrl) continue

    const img = document.createElement('img')
    img.src = dataUrl
    img.alt = 'Mermaid diagram'
    img.setAttribute('data-mermaid-rasterized', 'true')
    img.style.maxWidth = '100%'
    img.style.height = 'auto'

    let placeholder: Element = img
    if (wrapInParagraph) {
      const p = document.createElement('p')
      p.setAttribute('data-mermaid-rasterized', 'true')
      p.appendChild(img)
      placeholder = p
    }

    const parent = target.parentNode
    parent.replaceChild(placeholder, target)
    replacedTargets.add(target)
    backups.push({ parent, original: target, placeholder })
  }

  if (backups.length > 0) {
    logger.debug(`Rasterized ${backups.length} Mermaid diagram(s) to PNG`)
  }

  return backups
}

/**
 * Restore original Mermaid <svg> elements back to the live DOM.
 */
export function restoreMermaidSvgs(backups: MermaidSvgBackup[]): void {
  for (let i = backups.length - 1; i >= 0; i--) {
    const { parent, original, placeholder } = backups[i]
    try {
      if (placeholder.parentNode === parent) {
        parent.replaceChild(original, placeholder)
      }
    } catch (error) {
      logger.warn('Failed to restore Mermaid SVG:', error)
    }
  }
}
