/**
 * WebSocket Bridge - 与 Chrome Extension 通讯
 *
 * 支持多实例模式：
 * - 第一个实例启动 WebSocket 服务器 + HTTP API
 * - 后续实例通过 HTTP API 转发请求
 */
import { WebSocketServer, WebSocket } from 'ws'
import http from 'http'
import crypto from 'crypto'
import type { RequestMessage, ResponseMessage } from './types.js'
import { resolveToken, runBrowserPairing } from './config.js'

// WebSocket 状态常量 (readyState: 1 = OPEN)
const WS_OPEN = WebSocket.OPEN
const LOOPBACK_HOST = '127.0.0.1'
const MAX_HTTP_BODY_BYTES = 25 * 1024 * 1024

function tokensEqual(a: string, b: string): boolean {
  if (!a || !b) return false
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

function isLoopbackAddress(addr?: string): boolean {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

interface PrimaryStatus {
  connected: boolean
  pid?: number
  startedAt?: number
  uptimeMs?: number
  error?: string
}

export class ExtensionBridge {
  private wss: any = null
  private httpServer: http.Server | null = null
  private client: any = null
  private isServerMode = false
  private pendingRequests = new Map<string, {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
    timeout: NodeJS.Timeout
  }>()
  private requestTimeout = 360000 // 6 minutes (图片多时需要更长时间)
  private uploadRequestTimeout = this.readPositiveTimeout(
    process.env.WECHATSYNC_UPLOAD_TIMEOUT,
    60000
  )
  private connectionResolvers: Array<{ resolve: () => void; reject: (error: Error) => void }> = []
  private authFailTimer: NodeJS.Timeout | null = null
  private heartbeatTimer: NodeJS.Timeout | null = null
  private missedHeartbeats = 0
  private syncMutex: Promise<unknown> = Promise.resolve()
  private readonly startedAt = Date.now()
  private primaryStatus: PrimaryStatus | null = null
  private lastAuthError: 'token_mismatch' | null = null

  // 安全验证 token（优先读取环境变量，回退读取 ~/.wechatsync/config.json）
  private token: string = resolveToken().token

  // 是否静默模式（CLI 使用时不输出日志）
  private silent: boolean = false

  constructor(private port: number = 9527, options?: { silent?: boolean }) {
    this.silent = options?.silent ?? false
    if (!this.silent) {
      const resolved = resolveToken()
      if (resolved.token) {
        console.error(`[Bridge] Token loaded (${resolved.source})`)
      } else {
        console.error('[Bridge] Not paired yet — browser pairing will start automatically on first request')
      }
    }
  }

  /**
   * 动态获取最新有效 Token（支持运行期间完成配对后免重启即时生效）
   */
  getEffectiveToken(): string {
    const latest = resolveToken().token
    if (latest) {
      this.token = latest
    }
    return this.token
  }

  /**
   * 确保本地已有配对 Token；若缺失且允许自动配对，则弹出浏览器确认页完成绑定
   */
  async ensureToken(options?: { autoPair?: boolean; timeoutMs?: number }): Promise<string> {
    const existing = this.getEffectiveToken()
    if (existing) return existing

    if (options?.autoPair !== false) {
      if (!this.silent) {
        console.error('[Bridge] Opening browser pairing page to connect Chrome extension...')
      }
      const paired = await runBrowserPairing({ timeoutMs: options?.timeoutMs ?? 120000 })
      this.token = paired.token
      return paired.token
    }

    return ''
  }

  /**
   * 启动服务 - 自动选择服务器模式或客户端模式
   */
  async start(): Promise<void> {
    try {
      await this.startServer()
      this.isServerMode = true
      if (!this.silent) console.error(`[Bridge] Running as PRIMARY (WebSocket: ${this.port}, HTTP: ${this.port + 1})`)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        this.isServerMode = false
        if (!this.silent) console.error(`[Bridge] Running as SECONDARY (forwarding to localhost:${this.port + 1})`)
      } else {
        throw error
      }
    }
  }

  /**
   * 启动 WebSocket 服务器 + HTTP API（仅监听 127.0.0.1）
   */
  private startServer(): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        this.wss = new WebSocketServer({
          host: LOOPBACK_HOST,
          port: this.port,
          verifyClient: (info: { origin?: string; req: http.IncomingMessage }, cb: (res: boolean, code?: number, message?: string) => void) => {
            const origin = info.origin || info.req.headers.origin
            // 拒绝来自普通网页的跨站 WebSocket 连接；允许 chrome-extension:// 或无 Origin（本地进程/测试）
            if (origin && !origin.startsWith('chrome-extension://')) {
              cb(false, 403, 'Forbidden origin')
              return
            }
            cb(true)
          },
        })

        this.wss.on('listening', () => {
          if (!this.silent) console.error(`[Bridge] WebSocket server listening on ${LOOPBACK_HOST}:${this.port}`)
          // WebSocket 启动成功后，启动 HTTP API
          this.startHttpApi()
            .then(resolve)
            .catch(reject)
        })

        this.wss.on('connection', (ws: any, req: http.IncomingMessage) => {
          const origin = req.headers.origin || ''
          const isLegacyExtensionOrigin = origin.startsWith('chrome-extension://') && isLoopbackAddress(req.socket?.remoteAddress)
          let authenticated = false
          let legacyTimer: NodeJS.Timeout | null = null
          let authTimeout: NodeJS.Timeout | null = null

          const acceptClient = () => {
            if (authenticated) return
            authenticated = true
            if (legacyTimer) { clearTimeout(legacyTimer); legacyTimer = null }
            if (authTimeout) { clearTimeout(authTimeout); authTimeout = null }

            if (!this.silent) console.error('[Bridge] Extension connected')
            // 若存在旧半死连接，先强制关闭避免僵尸句柄残留
            if (this.client && this.client !== ws) {
              try {
                this.client.terminate()
              } catch {
                // ignore
              }
            }
            this.client = ws
            this.lastAuthError = null
            if (this.authFailTimer) { clearTimeout(this.authFailTimer); this.authFailTimer = null }
            this.missedHeartbeats = 0
            this.startHeartbeat()

            // 通知等待连接的 Promise
            for (const waiter of this.connectionResolvers) {
              waiter.resolve()
            }
            this.connectionResolvers = []
          }

          const effectiveToken = this.getEffectiveToken()
          if (!effectiveToken) {
            // 未配对/无 token 时允许本机扩展接入（扩展端仍会在每次 RPC 校验 token）
            if (isLegacyExtensionOrigin) {
              acceptClient()
            }
          } else if (isLegacyExtensionOrigin) {
            // 兼容旧版未实现 auth 握手的本机扩展：300ms 内未收到 auth 包则回退放行
            legacyTimer = setTimeout(() => {
              if (!authenticated && ws.readyState === WS_OPEN) {
                acceptClient()
              }
            }, 300)
          } else {
            // 非 chrome-extension:// 来源必须在 3s 内完成 token 认证
            authTimeout = setTimeout(() => {
              if (!authenticated) {
                ws.close(1008, 'Authentication timeout')
              }
            }, 3000)
          }

          ws.on('message', (data: any) => {
            const text = data.toString()
            if (!authenticated) {
              try {
                const msg = JSON.parse(text)
                if (msg?.method === 'auth') {
                  const expected = this.getEffectiveToken()
                  if (expected && typeof msg.token === 'string' && tokensEqual(msg.token, expected)) {
                    acceptClient()
                    ws.send(JSON.stringify({ id: msg.id, result: { ok: true } }))
                  } else {
                    this.lastAuthError = 'token_mismatch'
                    if (legacyTimer) { clearTimeout(legacyTimer); legacyTimer = null }
                    if (authTimeout) { clearTimeout(authTimeout); authTimeout = null }
                    ws.close(1008, 'Invalid token')
                    // 收到明确 Token 不匹配后快速失败（留 1.5s 缓冲，防止本机同时装着另一个有效扩展）
                    if (!this.authFailTimer && this.connectionResolvers.length > 0) {
                      this.authFailTimer = setTimeout(() => {
                        this.authFailTimer = null
                        if (!this.client && this.lastAuthError === 'token_mismatch') {
                          const waiters = this.connectionResolvers.splice(0)
                          for (const waiter of waiters) {
                            waiter.reject(new Error('timeout:token_mismatch'))
                          }
                        }
                      }, 1500)
                    }
                  }
                  return
                }
              } catch {
                ws.close(1008, 'Malformed auth message')
                return
              }
              if (!isLegacyExtensionOrigin) {
                ws.close(1008, 'Authentication required')
                return
              }
            }
            this.handleMessage(text)
          })

          ws.on('close', () => {
            if (legacyTimer) { clearTimeout(legacyTimer); legacyTimer = null }
            if (authTimeout) { clearTimeout(authTimeout); authTimeout = null }
            if (this.client === ws) {
              if (!this.silent) console.error('[Bridge] Extension disconnected')
              this.client = null
              this.stopHeartbeat()
            }
          })

          ws.on('error', (error: Error) => {
            if (!this.silent) console.error('[Bridge] WebSocket error:', error)
          })
        })

        this.wss.on('error', (error: Error) => {
          reject(error)
        })
      } catch (error) {
        reject(error)
      }
    })
  }

  /**
   * 启动 HTTP API 服务器（仅监听 127.0.0.1，供本机其他 MCP/CLI 实例转发调用）
   */
  private startHttpApi(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.httpServer = http.createServer(async (req, res) => {
        if (req.method === 'GET' && req.url === '/status') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            connected: this.isConnected(),
            mode: 'primary',
            pid: process.pid,
            startedAt: this.startedAt,
            uptimeMs: Date.now() - this.startedAt,
          }))
          return
        }

        if (req.method === 'POST' && req.url === '/request') {
          const expectedToken = this.getEffectiveToken()
          const rawHeader = req.headers['x-wechatsync-token']
          const providedToken = Array.isArray(rawHeader) ? rawHeader[0] : (rawHeader || '')
          if (!expectedToken || !tokensEqual(providedToken, expectedToken)) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'Unauthorized: missing or invalid token' }))
            return
          }

          let body = ''
          let tooLarge = false
          req.on('data', (chunk: Buffer | string) => {
            if (tooLarge) return
            body += chunk
            if (Buffer.byteLength(body) > MAX_HTTP_BODY_BYTES) {
              tooLarge = true
              res.writeHead(413, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: 'Payload too large' }))
              req.destroy()
            }
          })
          req.on('end', async () => {
            if (tooLarge) return
            try {
              const { method, params } = JSON.parse(body)
              const result = await this.requestInternal(method, params)
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ result }))
            } catch (error) {
              res.writeHead(500, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: (error as Error).message }))
            }
          })
          return
        }

        res.writeHead(404)
        res.end('Not found')
      })

      const httpPort = this.port + 1
      this.httpServer.listen(httpPort, LOOPBACK_HOST, () => {
        if (!this.silent) console.error(`[Bridge] HTTP API listening on ${LOOPBACK_HOST}:${httpPort}`)
        resolve()
      })

      this.httpServer.on('error', reject)
    })
  }

  /**
   * 停止服务器
   */
  stop(): void {
    this.stopHeartbeat()
    if (this.authFailTimer) {
      clearTimeout(this.authFailTimer)
      this.authFailTimer = null
    }
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timeout)
      pending.reject(new Error('Bridge stopped before the request completed'))
    }
    this.pendingRequests.clear()

    if (this.client) {
      this.client.close()
      this.client = null
    }
    if (this.wss) {
      this.wss.close()
      this.wss = null
    }
    if (this.httpServer) {
      this.httpServer.close()
      this.httpServer = null
    }
  }

  /**
   * 启动 20s 周期心跳（保活 Chrome MV3 Service Worker 并清理半开僵尸连接）
   */
  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(async () => {
      if (!this.client || this.client.readyState !== WS_OPEN) {
        this.stopHeartbeat()
        return
      }
      try {
        await this.sendRawRequest('ping', undefined, 8000)
        this.missedHeartbeats = 0
      } catch {
        this.missedHeartbeats++
        if (this.missedHeartbeats >= 2 && this.client) {
          if (!this.silent) console.error('[Bridge] Extension heartbeat lost, terminating stale socket')
          try {
            this.client.terminate()
          } catch {
            // ignore
          }
          this.client = null
          this.stopHeartbeat()
        }
      }
    }, 20000)
    // 不阻塞 Node 进程自然退出
    this.heartbeatTimer.unref?.()
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  /**
   * 检查 Extension 是否已连接
   */
  /**
   * 获取当前运行模式
   */
  getMode(): 'primary' | 'secondary' {
    return this.isServerMode ? 'primary' : 'secondary'
  }

  getPrimaryStatus(): PrimaryStatus | null {
    return this.primaryStatus
  }

  getLastAuthError(): 'token_mismatch' | null {
    return this.lastAuthError
  }

  /**
   * 同步检查当前实例（PRIMARY）是否已直连 Extension
   */
  isConnected(): boolean {
    if (this.isServerMode) {
      return this.client !== null && this.client.readyState === WS_OPEN
    }
    return false
  }

  /**
   * 异步确保与 Extension 建立可用连接（同时兼容 PRIMARY 与 SECONDARY 多开模式）
   */
  async ensureConnected(timeoutMs: number = 6000): Promise<boolean> {
    if (this.isServerMode) {
      if (this.client !== null && this.client.readyState === WS_OPEN) {
        return true
      }
      try {
        await this.waitForConnection(timeoutMs)
        return true
      } catch {
        return false
      }
    } else {
      const health = await this.checkPrimaryHealth()
      if (health.connected) {
        return true
      }
      try {
        await this.waitForConnection(timeoutMs)
        return true
      } catch {
        return false
      }
    }
  }

  /**
   * 等待 Extension 连接
   */
  waitForConnection(timeoutMs: number = 60000): Promise<void> {
    if (this.isServerMode) {
      // PRIMARY 模式：等待扩展 WebSocket 连接
      if (this.client !== null && this.client.readyState === WS_OPEN) {
        return Promise.resolve()
      }

      return new Promise((resolve, reject) => {
        const waiter = {
          resolve: () => {
            clearTimeout(timeout)
            resolve()
          },
          reject: (err: Error) => {
            clearTimeout(timeout)
            reject(err)
          },
        }
        const timeout = setTimeout(() => {
          const index = this.connectionResolvers.indexOf(waiter)
          if (index > -1) {
            this.connectionResolvers.splice(index, 1)
          }
          reject(new Error(this.lastAuthError === 'token_mismatch' ? 'timeout:token_mismatch' : 'timeout'))
        }, timeoutMs)

        this.connectionResolvers.push(waiter)
      })
    } else {
      // SECONDARY 模式：轮询 PRIMARY 健康状态，PRIMARY 消失则尝试接管
      return new Promise((resolve, reject) => {
        const startTime = Date.now()
        const pollInterval = 2000
        let primaryReachable = false
        let promoting = false

        const poll = async () => {
          if (Date.now() - startTime > timeoutMs) {
            if (!primaryReachable) {
              reject(new Error('timeout:unreachable'))
            } else {
              reject(new Error('timeout:no_extension'))
            }
            return
          }

          const health = await this.checkPrimaryHealth()
          this.primaryStatus = health
          if (health.connected) {
            resolve()
            return
          }

          if (health.error?.includes('not reachable') && !promoting) {
            // PRIMARY 不可达 — 尝试接管端口
            promoting = true
            const promoted = await this.tryPromote()
            if (promoted) {
              // 成功接管，等待 Extension 直连
              const remaining = timeoutMs - (Date.now() - startTime)
              if (remaining <= 0) {
                reject(new Error('timeout:no_extension'))
                return
              }

              if (this.client && this.client.readyState === WS_OPEN) {
                resolve()
                return
              }

              const promoteWaiter = {
                resolve: () => {
                  clearTimeout(promoteTimeout)
                  resolve()
                },
                reject: (err: Error) => {
                  clearTimeout(promoteTimeout)
                  reject(err)
                },
              }
              const promoteTimeout = setTimeout(() => {
                const index = this.connectionResolvers.indexOf(promoteWaiter)
                if (index > -1) this.connectionResolvers.splice(index, 1)
                reject(new Error('timeout:no_extension'))
              }, remaining)

              this.connectionResolvers.push(promoteWaiter)
              return
            }
            // 接管失败，继续轮询
            promoting = false
          } else if (!health.error?.includes('not reachable')) {
            primaryReachable = true
          }

          setTimeout(poll, pollInterval)
        }

        poll()
      })
    }
  }

  /**
   * 检查 Primary 实例健康状态（Secondary 模式用）
   */
  private async checkPrimaryHealth(): Promise<PrimaryStatus> {
    return new Promise((resolve) => {
      const options = {
        hostname: LOOPBACK_HOST,
        port: this.port + 1,
        path: '/status',
        method: 'GET',
        timeout: 3000,
      }

      const req = http.request(options, (res) => {
        let body = ''
        res.on('data', chunk => body += chunk)
        res.on('end', () => {
          try {
            const status = JSON.parse(body)
            resolve({
              connected: status.connected,
              pid: status.pid,
              startedAt: status.startedAt,
              uptimeMs: status.uptimeMs,
            })
          } catch {
            resolve({ connected: false, error: 'Invalid response from primary' })
          }
        })
      })

      req.on('error', (error) => {
        resolve({ connected: false, error: `Primary not reachable: ${error.message}` })
      })

      req.on('timeout', () => {
        req.destroy()
        resolve({ connected: false, error: 'Primary health check timeout' })
      })

      req.end()
    })
  }

  /**
   * 发送请求到 Extension 并等待响应
   */
  async request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (this.isServerMode) {
      return this.requestInternal<T>(method, params)
    } else {
      return this.requestViaSecondary<T>(method, params)
    }
  }

  /**
   * SECONDARY 模式请求（带重试 + 自动接管）
   */
  private async requestViaSecondary<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    maxRetries: number = 3
  ): Promise<T> {
    let lastError: Error | null = null

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      // 如果已经升级为 PRIMARY，直接走 internal
      if (this.isServerMode) {
        return this.requestInternal<T>(method, params)
      }

      // 重试前等待（首次不等）
      if (attempt > 0) {
        const delay = Math.min(1000 * Math.pow(2, attempt - 1), 5000)
        if (!this.silent) console.error(`[Bridge] SECONDARY retry ${attempt}/${maxRetries} in ${delay}ms...`)
        await new Promise(resolve => setTimeout(resolve, delay))
      }

      // 检查 PRIMARY 健康状态
      const health = await this.checkPrimaryHealth()
      this.primaryStatus = health
      if (!health.connected) {
        if (health.error?.includes('not reachable')) {
          // PRIMARY 已退出，尝试接管
          if (!this.silent) console.error('[Bridge] PRIMARY gone during request, attempting takeover...')
          const promoted = await this.tryPromote()
          if (promoted) {
            // 等 Extension 重新连接（温热重连应该很快）
            if (!this.client || this.client.readyState !== WS_OPEN) {
              if (!this.silent) console.error('[Bridge] Waiting for Extension to reconnect...')
              await this.waitForConnection(30000)
            }
            return this.requestInternal<T>(method, params)
          }
        }
        lastError = new Error(health.error || 'Primary instance not available.')
        continue
      }

      // 转发请求
      try {
        return await this.requestViaHttp<T>(method, params)
      } catch (error) {
        lastError = error as Error
      }
    }

    throw lastError!
  }

  /**
   * 尝试接管端口，升级为 PRIMARY
   */
  private async tryPromote(): Promise<boolean> {
    for (let i = 0; i < 5; i++) {
      try {
        await this.startServer()
        this.isServerMode = true
        if (!this.silent) console.error(`[Bridge] Promoted to PRIMARY (WebSocket: ${this.port}, HTTP: ${this.port + 1})`)
        return true
      } catch {
        await new Promise(r => setTimeout(r, 1000))
      }
    }
    return false
  }

  /**
   * 直接通过 WebSocket 发送请求（服务器模式）
   */
  private async requestInternal<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (method === 'syncArticle') {
      // 串行化同步请求，防止多个 AI 客户端并发覆盖扩展全局 activeSyncState
      const run = () => this.sendRawRequest<T>(method, params, this.getRequestTimeout(method))
      const next = this.syncMutex.then(run, run)
      this.syncMutex = next.then(() => undefined, () => undefined)
      return next
    }
    return this.sendRawRequest<T>(method, params, this.getRequestTimeout(method))
  }

  private async sendRawRequest<T = unknown>(
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number
  ): Promise<T> {
    if (!this.client || this.client.readyState !== WS_OPEN) {
      throw new Error('Extension not connected. Please ensure the Chrome extension is running.')
    }

    const id = this.generateId()
    const message: RequestMessage = {
      id,
      method,
      token: this.getEffectiveToken(),  // 动态发送最新 token 供插件端验证
      params
    }

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(id)
        reject(new Error(`Request timeout: ${method}`))
      }, timeoutMs)

      this.pendingRequests.set(id, { resolve: resolve as (value: unknown) => void, reject, timeout })

      this.client!.send(JSON.stringify(message))
    })
  }

  /**
   * 通过 HTTP API 转发请求（客户端模式）
   */
  private requestViaHttp<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    return new Promise((resolve, reject) => {
      const data = JSON.stringify({ method, params })
      const headers: Record<string, string | number> = {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
      }
      const token = this.getEffectiveToken()
      if (token) {
        headers['X-Wechatsync-Token'] = token
      }
      const options = {
        hostname: LOOPBACK_HOST,
        port: this.port + 1,
        path: '/request',
        method: 'POST',
        headers,
      }

      const req = http.request(options, (res) => {
        let body = ''
        res.on('data', chunk => body += chunk)
        res.on('end', () => {
          try {
            const response = JSON.parse(body)
            if (response.error) {
              reject(new Error(response.error))
            } else {
              resolve(response.result)
            }
          } catch (error) {
            reject(new Error('Failed to parse response'))
          }
        })
      })

      req.on('error', (error) => {
        const hint = error.message.includes('ECONNREFUSED')
          ? ' (Is the primary MCP server running?)'
          : ''
        reject(new Error(`Failed to connect to primary MCP instance: ${error.message}${hint}`))
      })

      req.setTimeout(this.getRequestTimeout(method), () => {
        req.destroy()
        reject(new Error(`Request timeout: ${method}`))
      })

      req.write(data)
      req.end()
    })
  }

  /**
   * 处理来自 Extension 的消息
   */
  private handleMessage(data: string): void {
    try {
      const message: ResponseMessage = JSON.parse(data)

      const pending = this.pendingRequests.get(message.id)
      if (!pending) {
        console.error('[Bridge] Unknown response id:', message.id)
        return
      }

      clearTimeout(pending.timeout)
      this.pendingRequests.delete(message.id)

      if (message.error) {
        pending.reject(new Error(message.error.message))
      } else {
        pending.resolve(message.result)
      }
    } catch (error) {
      console.error('[Bridge] Failed to parse message:', error)
    }
  }

  /**
   * 生成唯一 ID
   */
  private generateId(): string {
    return `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`
  }

  private readPositiveTimeout(value: string | undefined, fallback: number): number {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
  }

  private getRequestTimeout(method: string): number {
    return method === 'uploadImage' || method === 'uploadImage:complete'
      ? this.uploadRequestTimeout
      : this.requestTimeout
  }

  // 分片上传配置
  private readonly CHUNK_SIZE = 512 * 1024  // 512KB per chunk
  private readonly CHUNK_THRESHOLD = 1024 * 1024  // 1MB threshold for chunking

  /**
   * 分片上传图片
   * 大于 1MB 的图片会自动分片上传
   */
  async uploadImageChunked(
    imageData: string,
    mimeType: string,
    platform: string = 'weibo'
  ): Promise<{ url: string; platform: string }> {
    // 小于阈值，直接上传
    if (imageData.length < this.CHUNK_THRESHOLD) {
      return this.request('uploadImage', { imageData, mimeType, platform })
    }

    // 大图片，分片上传
    const uploadId = this.generateId()
    const chunks: string[] = []

    // 分割 base64 数据
    for (let i = 0; i < imageData.length; i += this.CHUNK_SIZE) {
      chunks.push(imageData.slice(i, i + this.CHUNK_SIZE))
    }

    console.error(`[Bridge] Chunked upload: ${chunks.length} chunks, total size: ${imageData.length}`)

    // 1. 发送开始消息
    await this.request('uploadImage:start', {
      uploadId,
      totalChunks: chunks.length,
      mimeType,
      platform,
    })

    // 2. 逐个发送分片
    for (let i = 0; i < chunks.length; i++) {
      await this.request('uploadImage:chunk', {
        uploadId,
        chunkIndex: i,
        data: chunks[i],
      })
    }

    // 3. 发送完成消息并获取结果
    const result = await this.request<{ url: string; platform: string }>('uploadImage:complete', {
      uploadId,
    })

    return result
  }
}
