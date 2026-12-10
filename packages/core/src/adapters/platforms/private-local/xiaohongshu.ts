/* eslint-disable */
// @ts-nocheck
/**
 * 小红书适配器
 *
 * 上游 v2 把小红书等 10 个适配器移入私有子模块（gitlink），公开仓库里没有源码。
 * 本文件按官方发布版扩展（Chrome Web Store 2.0.10）中小红书适配器的行为重写：
 * - 正文由 Markdown 转换为小红书「长文笔记」使用的 ProseMirror 文档；
 * - 图片先上传到 ros-upload，再带 fileId 写入文档；
 * - 草稿直接写进创作者中心页面的 IndexedDB（draft-database-v1），
 *   因此在「草稿箱 → 长文笔记」里可以直接继续编辑。
 *
 * 相比官方版本额外做了一件事：把输入 Markdown 里残留的内联 HTML
 * （CMS 导出的 `<p style>` 图注段落、`<img>` 等）转成纯文本/Markdown 图片，
 * 避免编辑器里出现字面量标签，图注以普通段落的形式保留在图片下方。
 */
import { CodeAdapter } from '../../code-adapter'
import type { Article, AuthResult, SyncResult, PlatformMeta } from '../../../types'
import type { PublishOptions } from '../../types'
import { createLogger } from '../../../lib/logger'

const logger = createLogger('Xiaohongshu')

const XHS_EDITOR_URL = 'https://creator.xiaohongshu.com/publish/publish?from=menu&target=article'
const XHS_BASE = 'https://creator.xiaohongshu.com'
const XHS_MAX_CONTENT_LENGTH = 10000

/**
 * CMS 导出或富文本来源会在 Markdown 里留下内联 HTML。
 * 小红书编辑器不解析 HTML，这里把常见的标签转成 Markdown/纯文本。
 */
export function sanitizeMarkdownForXiaohongshu(markdown: string): string {
  if (!/<[a-z][^>]*>/i.test(markdown)) {
    return markdown
  }

  let result = markdown

  // <figure><img><figcaption>… 结构 → Markdown 图片 + 图注段落
  result = result.replace(/<figure[^>]*>([\s\S]*?)<\/figure>/gi, (_match, inner: string) => {
    const src = inner.match(/<img[^>]*\ssrc="([^"]+)"/i)?.[1]
    const caption = (inner.match(/<figcaption[^>]*>([\s\S]*?)<\/figcaption>/i)?.[1] ?? '')
      .replace(/<[^>]+>/g, '')
      .trim()
    return [src ? `![](${src})` : '', caption].filter(Boolean).join('\n\n')
  })

  // 图片标签 → Markdown 图片
  result = result.replace(/<img[^>]*\ssrc="([^"]+)"[^>]*>/gi, (_match, src: string) => `![](${src})`)

  // 段落 → 纯文本段落（保留内部文字）
  result = result.replace(/<p[^>]*>([\s\S]*?)<\/p>/gi, (_match, inner: string) => {
    const text = inner.replace(/<[^>]+>/g, '').trim()
    return text ? `${text}\n\n` : ''
  })

  result = result.replace(/<br\s*\/?>/gi, '\n')

  // 其余标签直接去掉（保留文字内容）
  result = result.replace(/<[^>]+>/g, '')

  return result
}

// ============================================================================
// Markdown → ProseMirror 文档
// 以下转换逻辑移植自官方发布版扩展，保持行为一致
// ============================================================================

const XHS_CAPABILITIES = {
  id: 'xiaohongshu',
  outputFormat: 'prosemirror',
  maxHeadingLevel: 3,
  supportNestedList: false,
  supportTable: false,
  supportCodeBlock: false,
  supportInlineCode: false,
  supportLink: false,
  supportImage: true,
  supportBlockquote: true,
  supportHorizontalRule: false,
  supportBold: false,
  supportItalic: false,
  supportStrikethrough: false,
  supportHighlight: true,
  supportLatex: false,
}

function delay(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function parseMarkdownBlocks(text: string) {
  const lines = text.split('\n')
  const blocks: any[] = []
  let index = 0

  while (index < lines.length) {
    const line = lines[index]
    if (line.trim() === '') {
      index++
      continue
    }

    if (line.startsWith('```')) {
      const lang = line.slice(3).trim()
      const code: string[] = []
      for (index++; index < lines.length && !lines[index].startsWith('```'); ) {
        code.push(lines[index])
        index++
      }
      index++
      blocks.push({ type: 'code', lang: lang || undefined, value: code.join('\n') })
      continue
    }

    const heading = line.match(/^(#{1,6})\s+(.+)$/)
    if (heading) {
      blocks.push({ type: 'heading', depth: heading[1].length, children: parseInline(heading[2]) })
      index++
      continue
    }

    if (/^[-*_]{3,}\s*$/.test(line)) {
      blocks.push({ type: 'thematicBreak' })
      index++
      continue
    }

    if (line.startsWith('>')) {
      const quote: string[] = []
      for (
        ;
        index < lines.length &&
        (lines[index].startsWith('>') ||
          (lines[index].trim() !== '' && quote.length > 0 && !lines[index].match(/^[#\-*\d]/)));
      ) {
        quote.push(lines[index].replace(/^>\s?/, ''))
        index++
      }
      blocks.push({ type: 'blockquote', children: parseMarkdownBlocks(quote.join('\n')).children })
      continue
    }

    if (/^[\-*+]\s+/.test(line)) {
      const items: any[] = []
      for (; index < lines.length && /^[\-*+]\s+/.test(lines[index]); ) {
        const itemText = lines[index].replace(/^[\-*+]\s+/, '')
        items.push({
          type: 'listItem',
          children: [{ type: 'paragraph', children: parseInline(itemText) }],
        })
        index++
      }
      blocks.push({ type: 'list', ordered: false, children: items })
      continue
    }

    if (/^\d+\.\s+/.test(line)) {
      const items: any[] = []
      const startMatch = line.match(/^(\d+)\.\s+/)
      const start = startMatch ? parseInt(startMatch[1], 10) : 1
      for (; index < lines.length && /^\d+\.\s+/.test(lines[index]); ) {
        const itemText = lines[index].replace(/^\d+\.\s+/, '')
        items.push({
          type: 'listItem',
          children: [{ type: 'paragraph', children: parseInline(itemText) }],
        })
        index++
      }
      blocks.push({ type: 'list', ordered: true, start, children: items })
      continue
    }

    if (line.includes('|') && line.trim().startsWith('|')) {
      const rows: any[] = []
      for (; index < lines.length && lines[index].includes('|'); ) {
        const row = lines[index].trim()
        if (/^\|[\s\-:|]+\|$/.test(row)) {
          index++
          continue
        }
        const cells = row
          .split('|')
          .slice(1, -1)
          .map(cell => cell.trim())
        rows.push({
          type: 'tableRow',
          children: cells.map(cell => ({ type: 'tableCell', children: parseInline(cell) })),
        })
        index++
      }
      if (rows.length > 0) {
        blocks.push({ type: 'table', children: rows })
      }
      continue
    }

    const paragraph: string[] = []
    for (
      ;
      index < lines.length &&
      lines[index].trim() !== '' &&
      !/^#{1,6}\s+(.+)$/.test(lines[index]) &&
      !lines[index].startsWith('>') &&
      !lines[index].startsWith('```') &&
      !/^[-*+]\s+/.test(lines[index]) &&
      !/^\d+\.\s+/.test(lines[index]) &&
      !/^[-*_]{3,}\s*$/.test(lines[index]) &&
      !(lines[index].includes('|') && lines[index].trim().startsWith('|'));
    ) {
      paragraph.push(lines[index])
      index++
    }
    if (paragraph.length > 0) {
      blocks.push({ type: 'paragraph', children: parseInline(paragraph.join('\n')) })
    }
  }

  return { type: 'root', children: blocks }
}

function parseInline(text: string) {
  const nodes: any[] = []
  let rest = text

  while (rest.length > 0) {
    const image = rest.match(/^!\[([^\]]*)\]\(([^)]+)\)/)
    if (image) {
      nodes.push({ type: 'image', alt: image[1], url: image[2] })
      rest = rest.slice(image[0].length)
      continue
    }

    const link = rest.match(/^\[([^\]]+)\]\(([^)]+)\)/)
    if (link) {
      nodes.push({ type: 'link', url: link[2], children: [{ type: 'text', value: link[1] }] })
      rest = rest.slice(link[0].length)
      continue
    }

    const strong = rest.match(/^(\*\*|__)([^*_]+)\1/)
    if (strong) {
      nodes.push({ type: 'strong', children: [{ type: 'text', value: strong[2] }] })
      rest = rest.slice(strong[0].length)
      continue
    }

    const emphasis = rest.match(/^(\*|_)([^*_]+)\1/)
    if (emphasis) {
      nodes.push({ type: 'emphasis', children: [{ type: 'text', value: emphasis[2] }] })
      rest = rest.slice(emphasis[0].length)
      continue
    }

    const del = rest.match(/^~~([^~]+)~~/)
    if (del) {
      nodes.push({ type: 'delete', children: [{ type: 'text', value: del[1] }] })
      rest = rest.slice(del[0].length)
      continue
    }

    const code = rest.match(/^`([^`]+)`/)
    if (code) {
      nodes.push({ type: 'inlineCode', value: code[1] })
      rest = rest.slice(code[0].length)
      continue
    }

    if (rest.startsWith('  \n') || rest.startsWith('\n')) {
      nodes.push({ type: 'break' })
      rest = rest.replace(/^(\s*\n|\n)/, '')
      continue
    }

    const nextSpecial = rest.search(/[!\[*_~`\n]/)
    if (nextSpecial === -1) {
      nodes.push({ type: 'text', value: rest })
      break
    } else if (nextSpecial === 0) {
      nodes.push({ type: 'text', value: rest[0] })
      rest = rest.slice(1)
    } else {
      nodes.push({ type: 'text', value: rest.slice(0, nextSpecial) })
      rest = rest.slice(nextSpecial)
    }
  }

  return nodes
}

function collectImages(node: any, ctx: any) {
  if ('type' in node && node.type === 'image') {
    ctx.imageQueue.push({ src: node.url, alt: node.alt || '' })
  }
  if ('children' in node && Array.isArray(node.children)) {
    for (const child of node.children) {
      collectImages(child, ctx)
    }
  }
}

function isEmptyParagraph(node: any) {
  return node.type === 'paragraph' && (!node.content || node.content.length === 0)
}

function cleanNode(node: any): any {
  const result: any = { type: node.type }
  if (node.attrs !== undefined) result.attrs = node.attrs
  if (node.marks !== undefined) {
    result.marks = node.marks.map((mark: any) => {
      const cleanMark: any = { type: mark.type }
      if (mark.attrs !== undefined) cleanMark.attrs = mark.attrs
      return cleanMark
    })
  }
  if (node.content !== undefined) {
    const children = node.content
      .filter((child: any) => !(child.type === 'text' && (!child.text || child.text === '')))
      .map(cleanNode)
    if (children.length > 0) result.content = children
  }
  if (node.text !== undefined) result.text = node.text
  return result
}

function convertBlocks(blocks: any[], ctx: any) {
  const result: any[] = []
  for (const block of blocks) {
    result.push(...convertBlock(block, ctx))
  }
  return result
}

function convertBlock(block: any, ctx: any): any[] {
  const caps = ctx.capabilities
  switch (block.type) {
    case 'heading':
      return convertHeading(block, ctx)
    case 'paragraph':
      return convertParagraph(block, ctx)
    case 'blockquote':
      return caps.supportBlockquote ? convertBlockquote(block, ctx) : convertBlockquoteAsText(block, ctx)
    case 'list':
      return convertList(block, ctx)
    case 'listItem':
      return convertListItem(block, ctx)
    case 'table':
      return caps.supportTable ? [] : convertTableToParagraphs(block)
    case 'thematicBreak':
      return caps.supportHorizontalRule ? [{ type: 'horizontalRule' }] : []
    case 'code':
      return caps.supportCodeBlock
        ? [{ type: 'codeBlock', attrs: { language: block.lang || '' }, content: [{ type: 'text', text: block.value }] }]
        : [{ type: 'paragraph', content: [{ type: 'text', text: block.value }] }]
    case 'image':
      return caps.supportImage
        ? convertImage(block, ctx)
        : [{ type: 'paragraph', content: [{ type: 'text', text: `[图片: ${block.alt || block.url}]` }] }]
    default:
      return []
  }
}

function convertHeading(block: any, ctx: any) {
  const caps = ctx.capabilities
  return [
    {
      type: 'heading',
      attrs: { level: Math.min(block.depth, caps.maxHeadingLevel) },
      content: convertInline(block.children, ctx),
    },
  ]
}

function convertParagraph(block: any, ctx: any) {
  const result: any[] = []

  if (block.children.some((child: any) => child.type === 'image') && ctx.capabilities.supportImage) {
    let run: any[] = []
    for (const child of block.children) {
      if (child.type === 'image') {
        if (run.length > 0) {
          const inline = convertInline(run, ctx)
          if (inline.length > 0) result.push({ type: 'paragraph', content: inline })
          run = []
        }
        result.push(...convertImage(child, ctx))
      } else {
        run.push(child)
      }
    }
    if (run.length > 0) {
      const inline = convertInline(run, ctx)
      if (inline.length > 0) result.push({ type: 'paragraph', content: inline })
    }
    return result.length > 0 ? result : [{ type: 'paragraph' }]
  }

  const inline = convertInline(block.children, ctx)
  return inline.length === 0 ? [{ type: 'paragraph' }] : [{ type: 'paragraph', content: inline }]
}

function convertBlockquote(block: any, ctx: any) {
  return [{ type: 'blockquote', content: convertBlocks(block.children, ctx) }]
}

function convertBlockquoteAsText(block: any, ctx: any) {
  const result: any[] = []
  for (const child of block.children) {
    if (child.type === 'paragraph') {
      const inline = convertInline(child.children, ctx)
      inline.unshift({ type: 'text', text: '> ' })
      result.push({ type: 'paragraph', content: inline })
    }
  }
  return result
}

function convertList(block: any, ctx: any) {
  const items = convertBlocks(block.children, ctx)
  return block.ordered
    ? [{ type: 'orderedList', attrs: { start: block.start || 1, type: null }, content: items }]
    : [{ type: 'bulletList', content: items }]
}

function convertListItem(block: any, ctx: any) {
  const caps = ctx.capabilities
  const content: any[] = []
  for (const child of block.children) {
    if (child.type === 'paragraph') {
      content.push({ type: 'paragraph', content: convertInline(child.children, ctx) })
    } else if (child.type === 'list') {
      if (caps.supportNestedList) {
        content.push(...convertList(child, ctx))
      } else {
        for (const item of child.children) {
          if (item.type === 'listItem') {
            for (const inner of item.children) {
              if (inner.type === 'paragraph') {
                content.push({
                  type: 'paragraph',
                  content: [{ type: 'text', text: '  • ' }, ...convertInline(inner.children, ctx)],
                })
              }
            }
          }
        }
      }
    }
  }
  return [{ type: 'listItem', content: content.length > 0 ? content : [{ type: 'paragraph' }] }]
}

function convertTableToParagraphs(block: any) {
  const result: any[] = []
  for (const row of block.children) {
    if (row.type !== 'tableRow') continue
    const text = row.children
      .filter((cell: any) => cell.type === 'tableCell')
      .map((cell: any) =>
        cell.children
          .map((node: any) =>
            node.type === 'text'
              ? node.value
              : 'children' in node
                ? node.children.map((child: any) => child.value || '').join('')
                : ''
          )
          .join('')
      )
      .join(' | ')
    if (text.trim()) {
      result.push({ type: 'paragraph', content: [{ type: 'text', text }] })
    }
  }
  return result
}

function convertImage(block: any, ctx: any) {
  const uploaded = ctx.uploadedImages.get(block.url)
  const baseWidth = 410

  if (uploaded) {
    const width = baseWidth
    const height = uploaded.width > 0 ? Math.round((baseWidth * uploaded.height) / uploaded.width) : 0
    return [
      {
        type: 'image',
        attrs: {
          imgs: [{ src: uploaded.url, desc: '', percent: 30, width, height }],
        },
      },
    ]
  }

  return [
    {
      type: 'image',
      attrs: {
        imgs: [{ src: block.url, desc: '', percent: 30, width: baseWidth, height: 0 }],
      },
    },
  ]
}

function convertInline(nodes: any[], ctx: any) {
  const result: any[] = []
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
        if (node.value) result.push({ type: 'text', text: node.value })
        break
      case 'strong': {
        if (ctx.capabilities.supportBold) {
          const children = convertInline(node.children, ctx)
          for (const child of children) {
            if (child.type === 'text') {
              child.marks = [...(child.marks || []), { type: 'bold' }]
            }
          }
          result.push(...children)
        } else if (ctx.capabilities.supportHighlight) {
          const children = convertInline(node.children, ctx)
          for (const child of children) {
            if (child.type === 'text') {
              child.marks = [...(child.marks || []), { type: 'highlight' }]
            }
          }
          result.push(...children)
        } else {
          result.push(...convertInline(node.children, ctx))
        }
        break
      }
      case 'emphasis': {
        if (ctx.capabilities.supportItalic) {
          const children = convertInline(node.children, ctx)
          for (const child of children) {
            if (child.type === 'text') {
              child.marks = [...(child.marks || []), { type: 'italic' }]
            }
          }
          result.push(...children)
        } else {
          result.push(...convertInline(node.children, ctx))
        }
        break
      }
      case 'delete': {
        if (ctx.capabilities.supportStrikethrough) {
          const children = convertInline(node.children, ctx)
          for (const child of children) {
            if (child.type === 'text') {
              child.marks = [...(child.marks || []), { type: 'strike' }]
            }
          }
          result.push(...children)
        } else {
          result.push(...convertInline(node.children, ctx))
        }
        break
      }
      case 'inlineCode':
        if (ctx.capabilities.supportInlineCode) {
          result.push({ type: 'text', text: node.value, marks: [{ type: 'code' }] })
        } else {
          result.push({ type: 'text', text: node.value })
        }
        break
      case 'link': {
        if (ctx.capabilities.supportLink) {
          const children = convertInline(node.children, ctx)
          for (const child of children) {
            if (child.type === 'text') {
              child.marks = [...(child.marks || []), { type: 'link', attrs: { href: node.url } }]
            }
          }
          result.push(...children)
        } else {
          result.push(...convertInline(node.children, ctx))
        }
        break
      }
      case 'image':
      case 'break':
        break
      default:
        if ('children' in node && Array.isArray(node.children)) {
          result.push(...convertInline(node.children, ctx))
        }
    }
  }
  return result
}

async function markdownToProsemirror(
  markdown: string,
  uploadImage: (src: string) => Promise<{ url: string; width?: number; height?: number; fileId?: string }>,
  onImageProgress?: (current: number, total: number) => void
) {
  const root = parseMarkdownBlocks(markdown)
  const ctx: any = {
    capabilities: XHS_CAPABILITIES,
    uploadImage,
    uploadedImages: new Map(),
    imageQueue: [] as Array<{ src: string; alt: string }>,
    onImageProgress,
  }

  collectImages(root, ctx)

  if (uploadImage && ctx.imageQueue.length > 0) {
    let processed = 0
    for (const image of ctx.imageQueue) {
      if (ctx.uploadedImages.has(image.src)) continue
      try {
        processed++
        onImageProgress?.(processed, ctx.imageQueue.length)
        const uploaded = await uploadImage(image.src)
        ctx.uploadedImages.set(image.src, {
          url: uploaded.url,
          width: uploaded.width || 800,
          height: uploaded.height || 600,
          fileId: uploaded.fileId,
        })
        await delay(300)
      } catch (error) {
        console.error('Failed to upload image:', image.src, error)
      }
    }
  }

  let content = convertBlocks(root.children, ctx)
  while (content.length > 0 && isEmptyParagraph(content[0])) {
    content.shift()
  }
  if (content.length === 0) {
    content.push({ type: 'paragraph', content: [] })
  }
  content = content.map(cleanNode)

  return { type: 'doc', content }
}

// ============================================================================
// 适配器
// ============================================================================

export class XiaohongshuAdapter extends CodeAdapter {
  readonly meta: PlatformMeta = {
    id: 'xiaohongshu',
    name: '小红书',
    icon: 'https://www.xiaohongshu.com/favicon.ico',
    homepage: XHS_EDITOR_URL,
    capabilities: ['article', 'draft', 'image_upload'],
  }

  private userId: string | null = null

  private async setupHeaderRules(): Promise<void> {
    await this.addHeaderRules([
      {
        urlFilter: '*://creator.xiaohongshu.com/*',
        headers: { 'Origin': 'https://creator.xiaohongshu.com', 'Referer': XHS_EDITOR_URL },
        resourceTypes: ['xmlhttprequest'],
      },
      {
        urlFilter: '*://ros-upload.xiaohongshu.com/*',
        headers: {
          'Origin': 'https://creator.xiaohongshu.com',
          'Referer': 'https://creator.xiaohongshu.com/',
        },
        resourceTypes: ['xmlhttprequest'],
      },
    ])
  }

  private async ensureXHSTab(): Promise<number> {
    if (!this.runtime.tabs) {
      throw new Error('小红书发布需要浏览器 tabs API 支持')
    }
    const tabs = await this.runtime.tabs.query('https://creator.xiaohongshu.com/*')
    if (tabs.length > 0 && tabs[0].id) {
      return tabs[0].id
    }
    logger.info('No existing XHS creator tab found, creating new one...')
    const tab = await this.runtime.tabs.create(XHS_EDITOR_URL, false)
    await this.runtime.tabs.waitForLoad(tab.id, 30000)
    logger.info('New XHS creator tab created and loaded:', tab.id)
    return tab.id
  }

  async checkAuth(): Promise<AuthResult> {
    try {
      await this.setupHeaderRules()
      const response = await this.runtime.fetch(`${XHS_BASE}/api/galaxy/user/info`, {
        credentials: 'include',
        headers: { 'Accept': 'application/json, text/plain, */*' },
      })
      const res = await response.json()
      await this.clearHeaderRules()
      if (res.success && res.data) {
        this.userId = res.data.userId
        logger.info('XHS auth success:', res.data.userName)
        return {
          isAuthenticated: true,
          userId: this.userId,
          username: res.data.userName,
          avatar: res.data.userAvatar,
        }
      }
      return { isAuthenticated: false, error: '未登录小红书创作者平台' }
    } catch (error) {
      await this.clearHeaderRules()
      logger.error('checkAuth error:', error)
      return { isAuthenticated: false, error: (error as Error).message }
    }
  }

  async publish(article: Article, options?: PublishOptions): Promise<SyncResult> {
    await this.setupHeaderRules()
    try {
      logger.info('Starting publish to Xiaohongshu...')

      const markdown = sanitizeMarkdownForXiaohongshu(article.markdown || '')
      const length = this.getPlainTextLength(markdown)
      if (length > XHS_MAX_CONTENT_LENGTH) {
        throw new Error(`文章字数超出小红书限制：当前 ${length} 字，最多 ${XHS_MAX_CONTENT_LENGTH} 字`)
      }

      if (!this.runtime.tabs) {
        throw new Error('小红书发布需要浏览器 tabs API 支持')
      }
      const tabId = await this.ensureXHSTab()

      const doc = await markdownToProsemirror(
        markdown,
        async src => {
          const uploaded = await this.uploadImageByUrl(src)
          return {
            url: uploaded.url,
            width: uploaded.attrs?.width,
            height: uploaded.attrs?.height,
            fileId: uploaded.attrs?.fileId,
          }
        },
        options?.onImageProgress
      )

      const draftId = this.generateUUID()

      if (!this.userId && !(await this.checkAuth()).isAuthenticated) {
        throw new Error('请先登录小红书创作者平台')
      }
      logger.info('userId before save:', this.userId)

      const result = await this.runtime.tabs.executeScript(
        tabId,
        async (id: string, title: string, richJson: unknown, uid: string | null) => {
          const timeout = new Promise<{ success: boolean; error?: string }>(resolve => {
            setTimeout(() => resolve({ success: false, error: 'IndexedDB timeout (10s)' }), 10000)
          })

          const task = new Promise<{ success: boolean; error?: string }>(resolve => {
            try {
              const request = indexedDB.open('draft-database-v1')
              request.onerror = (event: Event) => {
                const target = event.target as IDBOpenDBRequest
                resolve({
                  success: false,
                  error: 'IndexedDB open error: ' + target.error?.message,
                })
              }
              request.onsuccess = () => {
                try {
                  const db = request.result
                  const href = window.location.href
                  const stores = Array.from(db.objectStoreNames)
                  if (!db.objectStoreNames.contains('article-draft')) {
                    db.close()
                    resolve({
                      success: false,
                      error: `article-draft store not found. URL: ${href}, stores: ${stores.join(', ')}`,
                    })
                    return
                  }

                  const tx = db.transaction(['article-draft'], 'readwrite')
                  const store = tx.objectStore('article-draft')
                  const draft = {
                    content: {
                      contextStore: {
                        liveContext: { time: 0, title: '' },
                        previewAuditContext: {
                          status: 0,
                          detail: {
                            hasLimit: true,
                            remainingCalls: 0,
                            taskId: '',
                            taskType: '1',
                            status: 0,
                            taskResultInfo: { detectionStatus: 1, optimizationPoints: [] },
                          },
                          isChange: false,
                        },
                        coverContext: {
                          coverUrl: '',
                          cover: {
                            width: 0,
                            height: 0,
                            fileid: '',
                            frame: { ts: 0, isUserSelect: false, isUpload: false },
                            stickers: { version: 2, neptune: [] },
                            fonts: [],
                            coverTemplateId: '',
                            extra_info_json: '',
                          },
                          templateBlob: null,
                          rate: 0,
                          recommendCoverIdx: -1,
                        },
                        goodsContext: { goodsInfo: {}, goodsPreviewDetail: [] },
                        bizRelationContext: { bizRelation: [] },
                        recommendCovers: [],
                      },
                      draftStore: {
                        descInnerHTML: '',
                        descLength: 0,
                        video: {
                          width: 0,
                          height: 0,
                          fileid: '',
                          fsize: 0,
                          duration: 0,
                          videoId: '',
                          videoMarks: [],
                          timelines: [],
                          frame: { ts: 0, userSelect: false },
                          transcodeVideoFileId: '',
                          coverInfo: {},
                        },
                        videoInfo: null,
                        audioInfo: null,
                        videoMeta: '',
                        audioMeta: '',
                        cover: {
                          width: 0,
                          height: 0,
                          fileid: '',
                          frame: { ts: 0, isUserSelect: false, isUpload: false },
                          stickers: { neptune: [], version: 2 },
                          fonts: [],
                        },
                        chapters: [],
                        markers: [],
                        needTranscode: false,
                        imgList: [],
                        colorGroup: null,
                        title,
                        desc: '',
                        ats: [],
                        hashTag: [],
                      },
                      settingStore: {
                        privacyInfo: { opType: 1, type: 0, userIds: [] },
                        collectionId: '',
                        orderId: '',
                        brandAccountId: '',
                        noteSketch: { id: '', name: '' },
                        original: false,
                        originalDateStamp: '',
                        coProduceBind: { enable: true },
                        noteCopyBind: { copyable: true },
                        coOrderId: '',
                        interactionPermissionBind: { commentPermission: 0 },
                        fileRelate: {
                          fileId: '',
                          docId: '',
                          docName: '',
                          docShowName: '',
                          docType: '',
                          docSize: 0,
                        },
                      },
                      articleStore: {
                        articleContent: '',
                        summeryContent: '',
                        orderPattern: '',
                        richJson,
                        articleTitle: title,
                        articleEditorMode: 0,
                        authorAndSummaryTemp: { author: '', summary: '', readingStats: '' },
                        selectedThemeId: 6,
                        selectedColorIndexMap: {},
                        blob2Map: {},
                        coverSetting: {
                          styleType: 0,
                          showAuthor: true,
                          showReadingStats: true,
                          showSummery: true,
                        },
                        editPageSource: 'import',
                        schemaCopy: {},
                        url2FileIdMap: {},
                      },
                      shortDraftStore: {
                        isShort: true,
                        editStatus: 0,
                        textCardList: [
                          {
                            createTime: Date.now(),
                            text: '',
                            originText: '',
                            length: 0,
                            image: '',
                            imageFileId: '',
                            isManualInsert: false,
                          },
                        ],
                        coverList: [],
                        currentCoverIdx: 0,
                        cacheData: {},
                      },
                      publishStore: {
                        publishType: 1,
                        imageNoteOrigin: 0,
                        systemId: 'web',
                        step: 0,
                        uploadState: 2,
                        status: 0,
                        codec: 'unknown',
                      },
                    },
                    draftId: id,
                    uid,
                    timeStamp: Date.now(),
                  }

                  const putRequest = store.put(draft)
                  putRequest.onsuccess = () => {
                    db.close()
                    resolve({ success: true, error: `saved with uid: ${uid}` })
                  }
                  putRequest.onerror = () => {
                    db.close()
                    resolve({ success: false, error: 'put error: ' + putRequest.error?.message })
                  }
                  tx.onerror = () => {
                    db.close()
                    resolve({ success: false, error: 'transaction error: ' + tx.error?.message })
                  }
                } catch (error) {
                  resolve({ success: false, error: 'db error: ' + (error as Error).message })
                }
              }
            } catch (error) {
              resolve({ success: false, error: 'open error: ' + (error as Error).message })
            }
          })

          return Promise.race([task, timeout])
        },
        [draftId, article.title, doc, this.userId]
      )

      if (!result?.success) {
        throw new Error(result?.error || '保存草稿失败')
      }

      logger.info('Draft saved to IndexedDB:', draftId, 'debug:', result.error)
      await this.clearHeaderRules()

      return this.createResult(true, {
        postId: draftId,
        postUrl: XHS_EDITOR_URL,
        draftOnly: true,
        message: '请到「草稿箱 → 长文笔记」查看',
      })
    } catch (error) {
      await this.clearHeaderRules()
      logger.error('Publish failed:', error)
      return this.createResult(false, { error: (error as Error).message })
    }
  }

  protected async uploadImageByUrl(src: string): Promise<{ url: string; attrs?: Record<string, any> }> {
    if (!this.runtime.tabs) {
      throw new Error('小红书图片上传需要浏览器 tabs API 支持')
    }
    const tabId = await this.ensureXHSTab()

    let base64: string
    let mimeType: string
    let width = 0
    let height = 0

    if (src.startsWith('data:')) {
      const match = src.match(/^data:([^;]+);base64,(.+)$/)
      if (!match) throw new Error('Invalid data URI')
      mimeType = match[1]
      base64 = match[2]
      try {
        const binary = atob(base64)
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
        const bitmap = await createImageBitmap(new Blob([bytes], { type: mimeType }))
        width = bitmap.width
        height = bitmap.height
        bitmap.close()
      } catch (error) {
        logger.warn('Failed to get image dimensions from data URI:', error)
      }
    } else {
      const blob = await (await fetch(src)).blob()
      mimeType = blob.type || 'image/jpeg'
      try {
        const bitmap = await createImageBitmap(blob)
        width = bitmap.width
        height = bitmap.height
        bitmap.close()
      } catch (error) {
        logger.warn('Failed to get image dimensions:', error)
      }
      const buffer = await blob.arrayBuffer()
      const bytes = new Uint8Array(buffer)
      let binary = ''
      for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
      base64 = btoa(binary)
    }

    const result = await this.runtime.tabs.executeScript(
      tabId,
      async (dataBase64: string, type: string) => {
        try {
          const permitPath =
            '/api/media/v1/upload/creator/permit?biz_name=spectrum&scene=image&file_count=1&version=1&source=web'
          const page = window as unknown as { _webmsxyw?: (path: string) => Record<string, string> }
          const headers: Record<string, string> = {
            'Accept': 'application/json, text/plain, */*',
          }
          if (typeof page._webmsxyw === 'function') {
            const signature = page._webmsxyw(permitPath)
            if (signature) {
              headers['X-s'] = signature['X-s']
              headers['X-t'] = signature['X-t']
              headers['X-s-common'] = signature['X-s-common']
            }
          }

          const permitResponse = await fetch('https://creator.xiaohongshu.com' + permitPath, {
            method: 'GET',
            credentials: 'include',
            headers,
          })
          const permit = await permitResponse.json()
          if (!permit.success || !permit.data?.uploadTempPermits?.[0]) {
            return { success: false, error: '获取上传凭证失败: ' + JSON.stringify(permit) }
          }

          const chosen =
            permit.data.uploadTempPermits.find(
              (item: { uploadAddr?: string }) =>
                item.uploadAddr === 'ros-upload.xiaohongshu.com'
            ) || permit.data.uploadTempPermits[0]
          const fileId = chosen.fileIds?.[0]
          if (!fileId) return { success: false, error: '获取 fileId 失败' }

          const binary = atob(dataBase64)
          const bytes = new Uint8Array(binary.length)
          for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
          const blob = new Blob([bytes], { type })

          const uploadResponse = await fetch(`https://${chosen.uploadAddr}/${fileId}`, {
            method: 'PUT',
            headers: {
              'Authorization': chosen.token,
              'Content-Type': type,
              'x-cos-security-token': chosen.token,
            },
            body: blob,
          })
          if (!uploadResponse.ok) {
            return { success: false, error: `上传失败: ${uploadResponse.status} ${uploadResponse.statusText}` }
          }

          return {
            success: true,
            fileId,
            previewUrl: uploadResponse.headers.get('x-ros-preview-url'),
          }
        } catch (error) {
          return { success: false, error: (error as Error).message }
        }
      },
      [base64, mimeType]
    )

    if (!result?.success || !result.fileId) {
      throw new Error(result?.error || '图片上传失败')
    }
    logger.debug('Image uploaded:', result.fileId)

    return {
      url: result.previewUrl || `https://ros-preview.xhscdn.com/${result.fileId}`,
      attrs: { fileId: result.fileId, width, height },
    }
  }

  private generateUUID(): string {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, char => {
      const random = (Math.random() * 16) | 0
      return (char === 'x' ? random : (random & 3) | 8).toString(16)
    })
  }

  private getPlainTextLength(content: string): number {
    let text = content
    if (/<[^>]+>/.test(content)) {
      text = content
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#(\d+);/g, (_match, code: string) => String.fromCharCode(parseInt(code, 10)))
    } else {
      text = content
        .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/```[\s\S]*?```/g, '')
        .replace(/`[^`]+`/g, '')
        .replace(/^#{1,6}\s+/gm, '')
        .replace(/(\*\*|__)(.*?)\1/g, '$2')
        .replace(/(\*|_)(.*?)\1/g, '$2')
        .replace(/~~(.*?)~~/g, '$1')
        .replace(/^[\-*+]\s+/gm, '')
        .replace(/^\d+\.\s+/gm, '')
        .replace(/^>\s*/gm, '')
        .replace(/^[-*_]{3,}\s*$/gm, '')
    }
    return text.replace(/\s+/g, ' ').trim().length
  }
}
