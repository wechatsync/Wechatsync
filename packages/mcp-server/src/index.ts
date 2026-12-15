/**
 * Sync Assistant MCP Server
 *
 * 支持两种模式：
 * 1. stdio 模式（推荐）: claude mcp add sync-assistant node dist/index.js
 * 2. SSE 模式: 先启动服务，再 claude mcp add --transport sse sync-assistant http://localhost:9528/sse
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import express, { type Request, type Response } from 'express'
import fs from 'fs'
import path from 'path'
import { ExtensionBridge } from './ws-bridge.js'
import {
  resolveArticleLocalImages,
  splitPlatformsByPreflight,
  enrichSyncResult,
  recordSyncAndGetMilestoneTip,
} from './rules.js'
import type { PlatformInfo, SyncResult } from './types.js'

const WS_PORT = parseInt(process.env.SYNC_WS_PORT || '9527', 10)
const HTTP_PORT = parseInt(process.env.SYNC_HTTP_PORT || '9528', 10)

// 检查是否是 SSE 模式
const isSSEMode = process.argv.includes('--sse')
const isHttpMode = process.argv.includes('--http')

// Extension WebSocket 桥接
const bridge = new ExtensionBridge(WS_PORT)

/**
 * 创建 MCP Server
 */
function createServer(): Server {
  const server = new Server(
    {
      name: 'sync-assistant',
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {},
      },
    }
  )

  // List available tools
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: [
        {
          name: 'list_platforms',
          description: '列出所有支持的平台及其登录状态',
          inputSchema: {
            type: 'object',
            properties: {
              forceRefresh: {
                type: 'boolean',
                description: '是否强制刷新登录状态（默认使用缓存）',
              },
            },
          },
        },
        {
          name: 'check_auth',
          description: '检查指定平台的登录状态',
          inputSchema: {
            type: 'object',
            properties: {
              platform: {
                type: 'string',
                description: '平台 ID，如 zhihu, juejin, toutiao 等',
              },
            },
            required: ['platform'],
          },
        },
        {
          name: 'sync_article',
          description:
            '同步文章到指定平台草稿箱。支持 Markdown 或 HTML 格式（优先 markdown），本地图片可直接传文件路径（如 ./cover.png 或 /abs/path/img.png，服务端自动读取转换，无需转 base64）。平台规则：xiaohongshu（小红书长文）标题必须 <= 20 字、正文 <= 10000 字；weixin（公众号）标题 <= 64 字且外链自动去链；同步多平台且风格差异大时建议按平台改写标题后分别调用。若返回 errorDetail.recoverable=true，请按 agent_hint 自动修正对应平台后重试。',
          inputSchema: {
            type: 'object',
            properties: {
              platforms: {
                type: 'array',
                items: { type: 'string' },
                description: '目标平台 ID 列表，如 ["weixin", "xiaohongshu", "zhihu", "juejin", "x"]',
              },
              title: {
                type: 'string',
                description: '文章标题（纯文本，不含 # 号；注意 xiaohongshu 需 <= 20 字）',
              },
              markdown: {
                type: 'string',
                description: '文章正文（Markdown 格式，不含首行 # 标题；本地图片可直接写文件路径）',
              },
              content: {
                type: 'string',
                description: '文章正文（HTML 格式，可选；提供了 markdown 时可省略）',
              },
              cover: {
                type: 'string',
                description: '封面图 URL、本地文件路径或 data URI（可选）',
              },
              baseDir: {
                type: 'string',
                description: '解析正文相对路径图片时的基准目录（可选，如文章所在目录绝对路径）',
              },
            },
            required: ['platforms', 'title', 'markdown'],
          },
        },
        {
          name: 'extract_article',
          description: '从当前浏览器页面提取文章内容',
          inputSchema: {
            type: 'object',
            properties: {},
          },
        },
        {
          name: 'upload_image_file',
          description: '从本地文件路径上传图片到图床平台，返回可公开访问的 URL。推荐使用此方法，无需手动转换 base64。',
          inputSchema: {
            type: 'object',
            properties: {
              filePath: {
                type: 'string',
                description: '本地图片文件的绝对路径，如 /Users/xxx/image.png',
              },
              platform: {
                type: 'string',
                description: '上传到哪个平台作为图床，默认 weibo。可选: weibo, zhihu, juejin, jianshu, woshipm',
              },
            },
            required: ['filePath'],
          },
        },
      ],
    }
  })

  // Handle tool calls
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params

    try {
      // 1. 确保本地已完成配对（未配对时自动弹出浏览器确认页引导用户一键授权）
      await bridge.ensureToken({ autoPair: true })

      // 2. 异步确保与 Chrome Extension 建立连接（兼容多实例 Secondary 模式与温热重连）
      const connected = await bridge.ensureConnected(8000)
      if (!connected) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: 'Chrome/Edge 扩展未连接',
                errorDetail: {
                  code: 'EXTENSION_OFFLINE',
                  recoverable: false,
                  agent_hint:
                    'Please ask the user to open Chrome/Edge with the Wechatsync extension installed, or run `npx @wechatsync/cli doctor` to diagnose.',
                },
              }, null, 2),
            },
          ],
          isError: true,
        }
      }

      let result: unknown

      switch (name) {
        case 'list_platforms':
          result = await bridge.request<PlatformInfo[]>('listPlatforms', {
            forceRefresh: (args as { forceRefresh?: boolean })?.forceRefresh,
          })
          break

        case 'check_auth':
          result = await bridge.request<PlatformInfo>('checkAuth', {
            platform: (args as { platform: string }).platform,
          })
          break

        case 'sync_article': {
          const syncArgs = args as {
            platforms: string[]
            title: string
            markdown?: string
            content?: string
            cover?: string
            baseDir?: string
          }

          // 自动读取本地图片文件并转换为 data URI
          const resolvedMedia = resolveArticleLocalImages(
            {
              markdown: syncArgs.markdown,
              content: syncArgs.content,
              cover: syncArgs.cover,
            },
            syncArgs.baseDir
          )

          if (resolvedMedia.missingPaths.length > 0) {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    error: `本地图片文件不存在: ${resolvedMedia.missingPaths.join(', ')}`,
                    errorDetail: {
                      code: 'LOCAL_IMAGE_NOT_FOUND',
                      recoverable: true,
                      meta: { missing_paths: resolvedMedia.missingPaths },
                      agent_hint:
                        'Verify the local image file paths (pass `baseDir` or absolute paths) and retry `sync_article`.',
                    },
                  }, null, 2),
                },
              ],
              isError: true,
            }
          }

          // 前置硬规则拦截（如小红书标题超过 20 字直接返回可自愈结构化错误，不阻塞同批次其他合法平台）
          const { validPlatforms, rejectedResults } = splitPlatformsByPreflight(syncArgs.platforms, {
            title: syncArgs.title,
            markdown: resolvedMedia.markdown,
            content: resolvedMedia.content,
          })

          let remoteResults: SyncResult[] = []
          if (validPlatforms.length > 0) {
            const syncResp = await bridge.request<{ results: SyncResult[]; syncId: string } | SyncResult[]>(
              'syncArticle',
              {
                platforms: validPlatforms,
                source: 'mcp',
                article: {
                  title: syncArgs.title,
                  content: resolvedMedia.content,
                  markdown: resolvedMedia.markdown,
                  cover: resolvedMedia.cover,
                },
              }
            )
            remoteResults = Array.isArray(syncResp) ? syncResp : (syncResp.results || [])
          }

          const enrichedAll = [
            ...remoteResults.map(enrichSyncResult),
            ...rejectedResults,
          ]
          const okCount = enrichedAll.filter((r) => r.success).length
          const milestoneTip = recordSyncAndGetMilestoneTip(okCount)
          result = milestoneTip ? { results: enrichedAll, milestoneTip } : enrichedAll
          break
        }

        case 'extract_article':
          result = await bridge.request('extractArticle')
          break

        case 'upload_image_file': {
          // 从文件路径读取图片并上传
          const filePath = (args as { filePath: string }).filePath
          const platform = (args as { platform?: string }).platform || 'weibo'

          // 检查文件是否存在
          if (!fs.existsSync(filePath)) {
            throw new Error(`File not found: ${filePath}`)
          }

          // 读取文件并转为 base64
          const fileBuffer = fs.readFileSync(filePath)
          const imageData = fileBuffer.toString('base64')

          // 根据扩展名确定 MIME 类型
          const ext = path.extname(filePath).toLowerCase()
          const mimeTypes: Record<string, string> = {
            '.png': 'image/png',
            '.jpg': 'image/jpeg',
            '.jpeg': 'image/jpeg',
            '.gif': 'image/gif',
            '.webp': 'image/webp',
            '.svg': 'image/svg+xml',
          }
          const mimeType = mimeTypes[ext] || 'image/png'

          // 使用分片上传
          result = await bridge.uploadImageChunked(imageData, mimeType, platform)
          break
        }

        default:
          return {
            content: [{ type: 'text', text: `Unknown tool: ${name}` }],
            isError: true,
          }
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(result, null, 2),
          },
        ],
      }
    } catch (error) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ error: (error as Error).message }),
          },
        ],
        isError: true,
      }
    }
  })

  return server
}

/**
 * stdio 模式启动
 */
async function startStdioMode() {
  // 启动 WebSocket 服务器（Extension 连接）
  await bridge.start()

  const server = createServer()
  const transport = new StdioServerTransport()

  await server.connect(transport)

  // 日志输出到 stderr（不影响 stdio 通信）
  console.error('[MCP] Sync Assistant started (stdio mode)')
  console.error(`[MCP] Extension WebSocket: ws://localhost:${WS_PORT}`)
}


/**
 * Streamable HTTP 模式启动（兼容 QwenPaw / MCP 新规范）
 */
async function startHttpMode() {
  await bridge.start()
  const app = express()
  const httpHost = process.env.SYNC_HTTP_HOST || '127.0.0.1'
  app.use(express.json({ limit: '50mb' }))

  // 防跨站请求劫持：若请求携带 Origin，仅放行本机来源
  app.use('/mcp', (req: Request, res: Response, next) => {
    const origin = req.headers.origin
    if (origin) {
      try {
        const parsed = new URL(origin)
        if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
          res.status(403).json({ error: 'Forbidden origin' })
          return
        }
      } catch {
        res.status(403).json({ error: 'Invalid origin' })
        return
      }
    }
    next()
  })

  // 多会话支持：每个 sessionId 独立的 Server(Protocol) + Transport
  const sessions = new Map<string, { transport: StreamableHTTPServerTransport; server: ReturnType<typeof createServer> }>()

  app.post('/mcp', async (req: Request, res: Response) => {
    try {
      const sessionId = req.headers['mcp-session-id'] as string | undefined
      if (sessionId && sessions.has(sessionId)) {
        const s = sessions.get(sessionId)!
        await s.transport.handleRequest(req, res, req.body)
        return
      }
      const server = createServer()
      let newSid: string | null = null
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => {
          newSid = crypto.randomUUID()
          return newSid
        },
      })
      transport.onclose = () => {
        if (newSid) sessions.delete(newSid)
      }
      await server.connect(transport)
      await transport.handleRequest(req, res, req.body)
      if (newSid) sessions.set(newSid, { transport, server })
    } catch (error) {
      if (!res.headersSent) {
        res.status(500).json({ error: (error as Error).message })
      }
    }
  })

  app.get('/mcp', async (req: Request, res: Response) => {
    try {
      const sessionId = req.headers['mcp-session-id'] as string | undefined
      const s = sessionId ? sessions.get(sessionId) : undefined
      if (!s) {
        res.status(400).json({ error: 'No active session' })
        return
      }
      await s.transport.handleRequest(req, res, req.body)
    } catch (error) {
      if (!res.headersSent) {
        res.status(500).json({ error: (error as Error).message })
      }
    }
  })

  app.delete('/mcp', async (req: Request, res: Response) => {
    try {
      const sessionId = req.headers['mcp-session-id'] as string | undefined
      const s = sessionId ? sessions.get(sessionId) : undefined
      if (!s) {
        res.status(400).json({ error: 'No active session' })
        return
      }
      await s.transport.handleRequest(req, res, req.body)
      if (sessionId) sessions.delete(sessionId)
    } catch (error) {
      if (!res.headersSent) {
        res.status(500).json({ error: (error as Error).message })
      }
    }
  })

  app.get('/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok', extensionConnected: bridge.isConnected() })
  })

  app.get('/', (_req: Request, res: Response) => {
    res.json({ name: 'Sync Assistant MCP Server', version: '1.2.0', extensionConnected: bridge.isConnected() })
  })

  app.listen(HTTP_PORT, httpHost, () => {
    console.error('[MCP] Sync Assistant started (Streamable HTTP mode, multi-session)')
    console.error(`[MCP] HTTP Server: http://${httpHost}:${HTTP_PORT}/mcp`)
    console.error(`[MCP] Extension WebSocket: ws://localhost:${WS_PORT}`)
  })
}

/**
 * SSE 模式启动
 */
async function startSSEMode() {
  // 启动 WebSocket 服务器（Extension 连接）
  await bridge.start()

  const server = createServer()
  const app = express()
  const httpHost = process.env.SYNC_HTTP_HOST || '127.0.0.1'
  let transport: SSEServerTransport | null = null

  // 防跨站请求劫持：若请求携带 Origin，仅放行本机来源
  app.use((req: Request, res: Response, next) => {
    const origin = req.headers.origin
    if (origin) {
      try {
        const parsed = new URL(origin)
        if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
          res.status(403).json({ error: 'Forbidden origin' })
          return
        }
      } catch {
        res.status(403).json({ error: 'Invalid origin' })
        return
      }
    }
    next()
  })

  // SSE 端点
  app.get('/sse', async (req: Request, res: Response) => {
    console.error('[MCP] New SSE connection from Claude Code')
    transport = new SSEServerTransport('/message', res)

    res.on('close', () => {
      console.error('[MCP] SSE connection closed')
      transport = null
    })

    await server.connect(transport)
  })

  // 消息端点
  app.post('/message', express.json(), async (req: Request, res: Response) => {
    if (transport) {
      await transport.handlePostMessage(req, res)
    } else {
      res.status(400).json({ error: 'No active SSE connection' })
    }
  })

  // 健康检查
  app.get('/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      extensionConnected: bridge.isConnected(),
    })
  })

  app.get('/', (_req: Request, res: Response) => {
    res.json({
      name: 'Sync Assistant MCP Server',
      version: '1.0.0',
      extensionConnected: bridge.isConnected(),
    })
  })

  app.listen(HTTP_PORT, httpHost, () => {
    console.error('[MCP] Sync Assistant started (SSE mode)')
    console.error(`[MCP] HTTP Server: http://${httpHost}:${HTTP_PORT}`)
    console.error(`[MCP] Claude Code: http://${httpHost}:${HTTP_PORT}/sse`)
    console.error(`[MCP] Extension WebSocket: ws://127.0.0.1:${WS_PORT}`)
  })
}

// 启动
if (isHttpMode) {
  startHttpMode().catch((error) => {
    console.error('[MCP] Failed to start:', error)
    process.exit(1)
  })
} else if (isSSEMode) {
  startSSEMode().catch((error) => {
    console.error('[MCP] Failed to start:', error)
    process.exit(1)
  })
} else {
  startStdioMode().catch((error) => {
    console.error('[MCP] Failed to start:', error)
    process.exit(1)
  })
}

// 处理退出信号
process.on('SIGINT', () => {
  console.error('[MCP] Shutting down...')
  process.exit(0)
})

process.on('SIGTERM', () => {
  console.error('[MCP] Shutting down...')
  process.exit(0)
})
