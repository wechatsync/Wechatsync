/**
 * WechatSync CLI
 *
 * 命令行同步文章到多个内容平台
 *
 * 使用方式:
 *   wechatsync sync article.md --platforms zhihu,juejin
 *   wechatsync platforms
 *   wechatsync auth
 */
import { Command } from 'commander'
import chalk from 'chalk'
import ora from 'ora'
import open from 'open'
import fs from 'fs'
import path from 'path'
import juice from 'juice'
import {
  ExtensionBridge,
  resolveToken,
  checkExtensionSupportsOverrides,
  resolveArticleLocalImages,
  splitPlatformsByPreflight,
  enrichSyncResult,
  recordSyncAndGetMilestoneTip,
  type EnrichedSyncResult,
  type PlatformArticleOverride,
} from '@wechatsync/mcp-server/bridge'
import type { PlatformInfo, SyncResult } from '@wechatsync/mcp-server/bridge'
import { handleSetupCommand, handlePairCommand, handleDoctorCommand } from './setup'

const CLI_VERSION = '1.2.1'
const WS_PORT = parseInt(process.env.SYNC_WS_PORT || '9527', 10)

// 官网和安装地址
const WEBSITE_URL = 'https://www.wechatsync.com'
const EXTENSION_URL = 'https://www.wechatsync.com/#install'
const GITHUB_URL = 'https://github.com/wechatsync/Wechatsync'

const program = new Command()

// 默认超时时间
let connectionTimeout = 30000

program
  .name('wechatsync')
  .description('同步文章到多个内容平台 (公众号、小红书、知乎、掘金、X 等)')
  .version(CLI_VERSION)
  .option('--timeout <ms>', '等待 Extension 连接超时（毫秒）', '30000')
  .hook('preAction', (thisCommand) => {
    const opts = thisCommand.opts()
    if (opts.timeout) {
      connectionTimeout = parseInt(opts.timeout)
    }
  })

/**
 * 显示 Extension 安装引导
 */
function showInstallGuide(): void {
  console.log()
  console.log(chalk.bgYellow.black(' 需要安装 Chrome 扩展 '))
  console.log()
  console.log('WechatSync CLI 需要配合 Chrome 扩展使用。')
  console.log('扩展负责处理各平台的登录状态和 API 调用。')
  console.log()
  console.log(chalk.bold('安装步骤:'))
  console.log()
  console.log(`  1. 访问官网安装扩展 (支持 Edge / Chrome):`)
  console.log(`     ${chalk.cyan(EXTENSION_URL)}`)
  console.log()
  console.log(`  2. 运行一键配对命令并在浏览器点击确认:`)
  console.log(`     ${chalk.cyan('npx @wechatsync/cli setup')}`)
  console.log()
  console.log(`  3. 在各平台 (公众号、小红书、知乎等) 登录你的账号后重试`)
  console.log()
  console.log(chalk.gray(`官网: ${WEBSITE_URL}`))
  console.log(chalk.gray(`GitHub: ${GITHUB_URL}`))
  console.log()
}

/**
 * 询问是否打开安装页面
 */
async function promptOpenInstallPage(): Promise<void> {
  const readline = await import('readline')
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  })

  return new Promise((resolve) => {
    rl.question(chalk.yellow('是否打开扩展安装页面? (y/N) '), async (answer) => {
      rl.close()
      if (answer.toLowerCase() === 'y') {
        console.log(chalk.gray('正在打开浏览器...'))
        await open(EXTENSION_URL)
      }
      resolve()
    })
  })
}

// ============ 图片处理 ============

interface LocalImage {
  originalRef: string  // 原始引用，如 ![alt](./img.png) 或 <img src="./img.png">
  localPath: string    // 本地路径
  absolutePath: string // 绝对路径
}

/**
 * MIME 类型映射
 */
const MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
}

/**
 * 查找内容中的本地图片引用
 */
function findLocalImages(content: string, basePath: string): LocalImage[] {
  const images: LocalImage[] = []
  const seen = new Set<string>()

  // Markdown 图片: ![alt](path)
  const mdImageRegex = /!\[[^\]]*\]\(([^)]+)\)/g
  let match
  while ((match = mdImageRegex.exec(content)) !== null) {
    const imgPath = match[1].trim()
    // 跳过网络图片和 data URI
    if (imgPath.startsWith('http://') || imgPath.startsWith('https://') || imgPath.startsWith('data:')) {
      continue
    }
    if (!seen.has(imgPath)) {
      seen.add(imgPath)
      images.push({
        originalRef: match[0],
        localPath: imgPath,
        absolutePath: path.resolve(basePath, imgPath),
      })
    }
  }

  // HTML 图片: <img src="path">
  const htmlImageRegex = /<img[^>]+src=["']([^"']+)["'][^>]*>/gi
  while ((match = htmlImageRegex.exec(content)) !== null) {
    const imgPath = match[1].trim()
    if (imgPath.startsWith('http://') || imgPath.startsWith('https://') || imgPath.startsWith('data:')) {
      continue
    }
    if (!seen.has(imgPath)) {
      seen.add(imgPath)
      images.push({
        originalRef: match[0],
        localPath: imgPath,
        absolutePath: path.resolve(basePath, imgPath),
      })
    }
  }

  return images
}

/**
 * 读取本地图片为 base64
 */
function readImageAsBase64(imagePath: string): { data: string; mimeType: string } | null {
  if (!fs.existsSync(imagePath)) {
    return null
  }

  const ext = path.extname(imagePath).toLowerCase()
  const mimeType = MIME_TYPES[ext]
  if (!mimeType) {
    return null
  }

  const buffer = fs.readFileSync(imagePath)
  return {
    data: buffer.toString('base64'),
    mimeType,
  }
}

/**
 * 将本地图片转换为 data URI（推荐方式）
 * 让各平台适配器自己处理图片上传，确保图片存储在目标平台的图床
 */
function convertImagesToDataUri(
  content: string,
  basePath: string
): { content: string; convertedCount: number; failedCount: number } {
  const images = findLocalImages(content, basePath)

  if (images.length === 0) {
    return { content, convertedCount: 0, failedCount: 0 }
  }

  let processedContent = content
  let convertedCount = 0
  let failedCount = 0

  for (const img of images) {
    const imageData = readImageAsBase64(img.absolutePath)
    if (!imageData) {
      console.log(chalk.yellow(`  ⚠ 跳过: ${img.localPath} (文件不存在或格式不支持)`))
      failedCount++
      continue
    }

    // 构建 data URI
    const dataUri = `data:${imageData.mimeType};base64,${imageData.data}`

    // 替换内容中的引用
    if (img.originalRef.startsWith('![')) {
      // Markdown 格式
      const newRef = img.originalRef.replace(img.localPath, dataUri)
      processedContent = processedContent.replace(img.originalRef, newRef)
    } else {
      // HTML 格式
      const newRef = img.originalRef.replace(img.localPath, dataUri)
      processedContent = processedContent.replace(img.originalRef, newRef)
    }

    console.log(chalk.green(`  ✓ 转换: ${img.localPath}`))
    convertedCount++
  }

  return { content: processedContent, convertedCount, failedCount }
}

/**
 * 上传图片到指定图床并替换内容中的引用（备用方式）
 */
async function processLocalImages(
  content: string,
  basePath: string,
  bridge: ExtensionBridge,
  platform: string = 'weibo'
): Promise<{ content: string; uploadedCount: number; failedCount: number }> {
  const images = findLocalImages(content, basePath)

  if (images.length === 0) {
    return { content, uploadedCount: 0, failedCount: 0 }
  }

  let processedContent = content
  let uploadedCount = 0
  let failedCount = 0

  for (const img of images) {
    if (uploadedCount > 0) {
      // 图片上传增加 300ms 基础间隔，降低触发平台风控概率
      await new Promise((r) => setTimeout(r, 300))
    }
    const imageData = readImageAsBase64(img.absolutePath)
    if (!imageData) {
      console.log(chalk.yellow(`  ⚠ 跳过: ${img.localPath} (文件不存在或格式不支持)`))
      failedCount++
      continue
    }

    try {
      // 使用分片上传（大图片自动分片）
      const result = await bridge.uploadImageChunked(imageData.data, imageData.mimeType, platform)

      // 替换内容中的引用
      if (img.originalRef.startsWith('![')) {
        // Markdown 格式
        const newRef = img.originalRef.replace(img.localPath, result.url)
        processedContent = processedContent.replace(img.originalRef, newRef)
      } else {
        // HTML 格式
        const newRef = img.originalRef.replace(img.localPath, result.url)
        processedContent = processedContent.replace(img.originalRef, newRef)
      }

      console.log(chalk.green(`  ✓ 上传: ${img.localPath}`))
      uploadedCount++
    } catch (error) {
      console.log(chalk.red(`  ✗ 失败: ${img.localPath} - ${(error as Error).message}`))
      failedCount++
    }
  }

  return { content: processedContent, uploadedCount, failedCount }
}

// ============ Markdown/HTML 处理 ============

interface ParsedContent {
  title: string | null
  content: string
  format: 'markdown' | 'html'
  /** 从 HTML meta 提取的封面图 */
  cover?: string
  /** 从 HTML meta 提取的摘要 */
  summary?: string
}

/**
 * 解析文件内容，提取标题和正文
 */
function parseFileContent(filePath: string): ParsedContent {
  const content = fs.readFileSync(filePath, 'utf-8')
  const ext = path.extname(filePath).toLowerCase()

  if (ext === '.md' || ext === '.markdown') {
    return parseMarkdown(content)
  } else if (ext === '.html' || ext === '.htm') {
    return parseHtml(content, filePath)
  } else {
    // 当作纯文本处理
    return {
      title: path.basename(filePath, ext),
      content: content,
      format: 'markdown',
    }
  }
}

/**
 * 解析 Markdown 文件
 */
function parseMarkdown(content: string): ParsedContent {
  let title: string | null = null
  let body = content

  // 1. 尝试从 YAML front matter 提取
  const yamlMatch = content.match(/^---\s*\n([\s\S]*?)\n---\s*\n/)
  if (yamlMatch) {
    const frontMatter = yamlMatch[1]
    const titleMatch = frontMatter.match(/^title:\s*["']?(.+?)["']?\s*$/m)
    if (titleMatch) {
      title = titleMatch[1].trim()
    }
    // 移除 front matter
    body = content.slice(yamlMatch[0].length)
  }

  // 2. 尝试从 # 标题提取
  if (!title) {
    const h1Match = body.match(/^#\s+(.+)$/m)
    if (h1Match) {
      title = h1Match[1].trim()
      // 移除标题行（只移除第一个匹配的）
      body = body.replace(/^#\s+.+\n+/, '')
    }
  }

  // 3. 清理内容
  body = body.trim()

  // 4. 如果内容为空，返回原始内容
  if (!body) {
    body = content
  }

  return {
    title,
    content: body,
    format: 'markdown',
  }
}

/**
 * 解析 HTML 文件
 * 1. 提取标题（title > h1）、meta 信息（封面、摘要）
 * 2. 解析本地 <link rel="stylesheet"> 引用
 * 3. 将 <style> CSS 内联到元素的 style 属性上（juice）
 */
function parseHtml(content: string, filePath?: string): ParsedContent {
  let title: string | null = null

  // 从 <title> 标签提取
  const titleMatch = content.match(/<title[^>]*>([^<]+)<\/title>/i)
  if (titleMatch) {
    title = titleMatch[1].trim()
  }

  // 从 <h1> 标签提取
  if (!title) {
    const h1Match = content.match(/<h1[^>]*>([^<]+)<\/h1>/i)
    if (h1Match) {
      title = h1Match[1].trim()
    }
  }

  // 从 <meta> 标签提取封面和摘要
  let cover: string | undefined
  let summary: string | undefined
  const ogImageMatch = content.match(/<meta\s[^>]*property=["']og:image["'][^>]*content=["']([^"']+)["'][^>]*>/i)
    || content.match(/<meta\s[^>]*content=["']([^"']+)["'][^>]*property=["']og:image["'][^>]*>/i)
  if (ogImageMatch) {
    cover = ogImageMatch[1]
  }
  const descMatch = content.match(/<meta\s[^>]*name=["']description["'][^>]*content=["']([^"']+)["'][^>]*>/i)
    || content.match(/<meta\s[^>]*content=["']([^"']+)["'][^>]*name=["']description["'][^>]*>/i)
    || content.match(/<meta\s[^>]*property=["']og:description["'][^>]*content=["']([^"']+)["'][^>]*>/i)
  if (descMatch) {
    summary = (descMatch[1] || descMatch[2] || '').trim() || undefined
  }

  // 解析本地 <link rel="stylesheet"> 引用，读取并内联
  const fileDir = filePath ? path.dirname(filePath) : undefined
  if (fileDir) {
    content = content.replace(
      /<link\s[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["'][^>]*\/?>/gi,
      (_match, href: string) => {
        // 只处理本地文件，跳过 http(s) 链接
        if (href.startsWith('http://') || href.startsWith('https://')) return _match
        const cssPath = path.resolve(fileDir, href)
        if (fs.existsSync(cssPath)) {
          const css = fs.readFileSync(cssPath, 'utf-8')
          return `<style>${css}</style>`
        }
        return _match
      }
    )
  }

  // 提取 <style> 标签（可能在 <head> 中），合并到 body
  const styles: string[] = []
  const styleRegex = /<style[^>]*>([\s\S]*?)<\/style>/gi
  let styleMatch
  while ((styleMatch = styleRegex.exec(content)) !== null) {
    styles.push(styleMatch[0])
  }

  // 提取 body 内容
  let body = content
  const bodyMatch = content.match(/<body[^>]*>([\s\S]*?)<\/body>/i)
  if (bodyMatch) {
    body = bodyMatch[1].trim()
  }

  // 将 <head> 中的 <style> 合并到 body
  const bodyStyles = new Set<string>()
  const bodyStyleRegex = /<style[^>]*>([\s\S]*?)<\/style>/gi
  let bs
  while ((bs = bodyStyleRegex.exec(body)) !== null) {
    bodyStyles.add(bs[0])
  }
  const extraStyles = styles.filter(s => !bodyStyles.has(s))
  if (extraStyles.length > 0) {
    body = extraStyles.join('\n') + '\n' + body
  }

  // 用 juice 将 <style> CSS 内联到元素的 style 属性
  // 这样即使平台删除 <style> 标签，样式也能保留
  try {
    body = juice(body, {
      removeStyleTags: true,
      preserveImportant: true,
      preserveMediaQueries: false,
      preserveFontFaces: false,
    })
  } catch (e) {
    // juice 失败不阻塞，保留原始 HTML
  }

  return {
    title,
    content: body,
    format: 'html',
    cover,
    summary,
  }
}

/**
 * 简单的 Markdown 转 HTML（用于需要 HTML 的平台）
 */
function markdownToHtml(markdown: string): string {
  let html = markdown

  // 代码块
  html = html.replace(/```(\w*)\n([\s\S]*?)```/g, '<pre><code>$2</code></pre>')

  // 行内代码
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>')

  // 图片
  html = html.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '<img src="$2" alt="$1" />')

  // 链接
  html = html.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>')

  // 标题
  html = html.replace(/^######\s+(.+)$/gm, '<h6>$1</h6>')
  html = html.replace(/^#####\s+(.+)$/gm, '<h5>$1</h5>')
  html = html.replace(/^####\s+(.+)$/gm, '<h4>$1</h4>')
  html = html.replace(/^###\s+(.+)$/gm, '<h3>$1</h3>')
  html = html.replace(/^##\s+(.+)$/gm, '<h2>$1</h2>')
  html = html.replace(/^#\s+(.+)$/gm, '<h1>$1</h1>')

  // 粗体和斜体
  html = html.replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>')
  html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
  html = html.replace(/\*(.+?)\*/g, '<em>$1</em>')

  // 无序列表
  html = html.replace(/^\s*[-*+]\s+(.+)$/gm, '<li>$1</li>')
  html = html.replace(/(<li>.*<\/li>\n?)+/g, '<ul>$&</ul>')

  // 有序列表
  html = html.replace(/^\s*\d+\.\s+(.+)$/gm, '<li>$1</li>')

  // 引用
  html = html.replace(/^>\s+(.+)$/gm, '<blockquote>$1</blockquote>')

  // 水平线
  html = html.replace(/^---+$/gm, '<hr />')

  // 段落（连续的非空行）
  html = html.replace(/^(?!<[a-z])((?:[^\n]+\n?)+)/gm, (match) => {
    const trimmed = match.trim()
    if (trimmed && !trimmed.startsWith('<')) {
      return `<p>${trimmed}</p>\n`
    }
    return match
  })

  return html
}

// ============ Bridge 连接 ============

/**
 * 检测占用端口的进程信息
 */
async function detectPortProcess(port: number): Promise<string | null> {
  const { execSync } = await import('child_process')
  try {
    if (process.platform === 'win32') {
      const output = execSync(`netstat -ano | findstr :${port} | findstr LISTENING`, { encoding: 'utf-8' })
      const pid = output.trim().split(/\s+/).pop()
      if (pid) {
        const info = execSync(`tasklist /FI "PID eq ${pid}" /FO CSV /NH`, { encoding: 'utf-8' }).trim()
        return `PID ${pid} (${info.split(',')[0]?.replace(/"/g, '') || 'unknown'})`
      }
    } else {
      const output = execSync(`lsof -i :${port} -t 2>/dev/null`, { encoding: 'utf-8' }).trim()
      if (output) {
        const pid = output.split('\n')[0]
        const cmdline = execSync(`ps -p ${pid} -o command= 2>/dev/null`, { encoding: 'utf-8' }).trim()
        return `PID ${pid} (${cmdline.slice(0, 60)})`
      }
    }
  } catch {
    // 检测失败也没关系
  }
  return null
}

/**
 * 创建并连接 Bridge
 */
async function createBridge(opts?: { json?: boolean }): Promise<ExtensionBridge | null> {
  const isJson = Boolean(opts?.json)
  const bridge = new ExtensionBridge(WS_PORT, { silent: true })
  const timeout = connectionTimeout

  // 注册信号处理，确保进程退出时释放端口
  const cleanup = () => {
    bridge.stop()
    process.exit(0)
  }
  process.on('SIGINT', cleanup)
  process.on('SIGTERM', cleanup)

  // 确保本地已有配对 Token（若未配对，自动弹出本地浏览器确认页）
  if (!bridge.getEffectiveToken()) {
    const pairSpinner = isJson ? null : ora('首次使用，正在打开浏览器完成一键配对...').start()
    try {
      await bridge.ensureToken({ autoPair: true })
      pairSpinner?.succeed('浏览器一键配对完成')
    } catch (pairErr) {
      pairSpinner?.stop()
      if (isJson) {
        console.log(
          JSON.stringify(
            {
              success: false,
              error: (pairErr as Error).message,
              errorDetail: {
                code: 'EXTENSION_OFFLINE',
                recoverable: false,
                agent_hint: 'Ask the user to install/open the Wechatsync Chrome/Edge extension and run `npx @wechatsync/cli setup`.',
              },
            },
            null,
            2
          )
        )
      } else {
        console.error(chalk.red((pairErr as Error).message))
      }
      bridge.stop()
      return null
    }
  }

  const spinner = isJson ? null : ora('启动服务...').start()

  await bridge.start()

  if (spinner) {
    if (bridge.getMode() === 'secondary') {
      spinner.text = '检测到已有实例，等待转发或接管端口...'
    } else {
      spinner.text = '等待 Chrome Extension 连接...'
    }
  }

  try {
    await bridge.waitForConnection(timeout)
    spinner?.succeed(
      bridge.getMode() === 'secondary'
        ? 'Chrome Extension 已连接 (通过 PRIMARY 转发)'
        : 'Chrome Extension 已连接'
    )
    return bridge
  } catch (error) {
    spinner?.stop()
    const errMsg = (error as Error).message || ''

    if (isJson) {
      console.log(
        JSON.stringify(
          {
            success: false,
            error: `Chrome/Edge 扩展未连接 (${errMsg || 'timeout'})`,
            errorDetail: {
              code: 'EXTENSION_OFFLINE',
              recoverable: false,
              agent_hint:
                'Ensure Chrome/Edge is open with the Wechatsync extension installed, or run `npx @wechatsync/cli doctor --json`.',
            },
          },
          null,
          2
        )
      )
      bridge.stop()
      return null
    }

    if (bridge.getMode() === 'secondary') {
      if (errMsg.includes('timeout:unreachable')) {
        // PRIMARY HTTP API 不可达 — 僵尸进程占了 WS 端口但没有 HTTP API
        console.log()
        console.log(chalk.red('连接超时: 端口被占用但无法与已有实例通讯'))
        console.log(chalk.gray('可能是旧的 wechatsync 进程未正常退出'))
        console.log()

        const processInfo = await detectPortProcess(WS_PORT)
        if (processInfo) {
          console.log(chalk.yellow(`  端口 ${WS_PORT} 占用进程: ${processInfo}`))
          console.log()
        }

        console.log(chalk.bold('解决方法:'))
        if (process.platform === 'win32') {
          console.log(`  1. 终止旧进程: ${chalk.cyan(`taskkill /F /PID <pid>`)}`)
        } else {
          console.log(`  1. 终止旧进程: ${chalk.cyan(`kill $(lsof -i :${WS_PORT} -t)`)}`)
        }
        console.log(`  2. 使用其他端口: ${chalk.cyan(`SYNC_WS_PORT=9600 wechatsync ...`)}`)
      } else {
        // PRIMARY 可达但 Extension 没连上
        console.log()
        console.log(chalk.red('连接超时: 已有实例正在运行但 Chrome Extension 未连接'))
        const primaryStatus = bridge.getPrimaryStatus()
        if (primaryStatus?.pid) {
          const startedAt = primaryStatus.startedAt
            ? new Date(primaryStatus.startedAt).toLocaleString()
            : '未知'
          console.log(chalk.gray(`PRIMARY 进程: PID ${primaryStatus.pid}，启动时间: ${startedAt}`))
        }
        console.log(chalk.gray('请确保浏览器已打开，或运行 wechatsync pair 重新配对'))
      }
    } else if (errMsg.includes('token_mismatch')) {
      const tokenInfo = resolveToken()
      console.log()
      console.log(chalk.red('连接失败: Chrome 扩展已连上，但 Token 不匹配'))
      if (tokenInfo.source === 'env') {
        console.log(chalk.yellow('当前 Token 来自环境变量 WECHATSYNC_TOKEN / MCP_TOKEN（优先级高于本地配对文件）'))
        console.log(chalk.gray('请检查环境变量是否与扩展「设置 → 同步桥接」中的 Token 一致，或取消该环境变量后运行 wechatsync pair 重新配对'))
      } else {
        console.log(chalk.gray('请确认扩展「设置 → 同步桥接」中的 Token 与 ~/.wechatsync/config.json 一致，或运行 wechatsync pair 重新配对'))
      }
    } else {
      // PRIMARY 模式超时：Extension 没连上来
      showInstallGuide()
      await promptOpenInstallPage()
    }

    console.log()
    bridge.stop()
    return null
  }
}

// ============ sync 命令 ============

function collectRepeatableOption(value: string, previous: string[]): string[] {
  return [...previous, value]
}

program
  .command('sync [file]')
  .description('同步 Markdown/HTML 文件到平台（支持 --override 按平台传入独立文件，HTML 文件可保留自定义排版样式）')
  .option('-p, --platforms <platforms>', '目标平台，逗号分隔（默认 zhihu,juejin；纯 --override 模式默认使用覆盖平台）')
  .option('-t, --title <title>', '文章标题（默认从文件提取）')
  .option('--cover <url>', '封面图 URL 或本地路径')
  .option('--override <platform=file>', '为指定平台传入独立 Markdown/HTML 文件（可重复指定；HTML 默认跳过格式归一，Markdown 默认走平台预处理，可配 --raw 跳过）', collectRepeatableOption, [])
  .option('--raw', '跳过插件 DOM 格式预处理/归一，直接原样传给适配器')
  .option('--dry-run', '仅显示将要执行的操作，不实际同步')
  .option('--json', '输出结构化 JSON 结果（供 AI Agent 调用）')
  .action(async (file: string | undefined, options) => {
    const isJson = Boolean(options.json)
    const isRaw = Boolean(options.raw)
    const rawOverrides: string[] = Array.isArray(options.override) ? options.override : []

    if (!file && rawOverrides.length === 0) {
      if (isJson) {
        console.log(JSON.stringify({ success: false, error: '请提供文章文件路径，或使用 --override <platform=file> 指定平台内容' }, null, 2))
      } else {
        console.error(chalk.red('请提供文章文件路径，或使用 --override <platform=file> 指定平台内容'))
      }
      process.exit(1)
    }

    // 解析 --override platform=file
    const reservedOverrideKeys = new Set(['__proto__', 'constructor', 'prototype'])
    const platformOverrides: Record<string, PlatformArticleOverride> = Object.create(null)
    const overrideMeta: Record<string, { file: string; format: 'markdown' | 'html'; length: number }> = {}
    for (const entry of rawOverrides) {
      const eqIdx = entry.indexOf('=')
      if (eqIdx <= 0 || eqIdx === entry.length - 1) {
        const err = `无效的 --override 参数: ${entry}（正确格式: platform=filePath）`
        if (isJson) {
          console.log(JSON.stringify({ success: false, error: err }, null, 2))
        } else {
          console.error(chalk.red(err))
        }
        process.exit(1)
      }
      const pid = entry.slice(0, eqIdx).trim().toLowerCase()
      if (reservedOverrideKeys.has(pid)) {
        const err = `无效的平台 ID: ${pid}`
        if (isJson) {
          console.log(JSON.stringify({ success: false, error: err }, null, 2))
        } else {
          console.error(chalk.red(err))
        }
        process.exit(1)
      }
      const ovPath = path.resolve(entry.slice(eqIdx + 1).trim())
      if (!fs.existsSync(ovPath)) {
        const err = `平台 ${pid} 的覆盖文件不存在: ${ovPath}`
        if (isJson) {
          console.log(JSON.stringify({ success: false, error: err }, null, 2))
        } else {
          console.error(chalk.red(err))
        }
        process.exit(1)
      }
      const ovParsed = parseFileContent(ovPath)
      const ovDir = path.dirname(ovPath)
      const ovMd = ovParsed.format === 'markdown' ? ovParsed.content : undefined
      const ovHtml = ovParsed.format === 'html' ? ovParsed.content : undefined
      const ovMedia = resolveArticleLocalImages(
        {
          markdown: ovMd,
          content: ovHtml,
          cover: ovParsed.cover,
        },
        ovDir
      )
      if (ovMedia.missingPaths.length > 0) {
        const err = `平台 ${pid} 覆盖文件引用的本地图片不存在: ${ovMedia.missingPaths.join(', ')}`
        if (isJson) {
          console.log(
            JSON.stringify(
              {
                success: false,
                error: err,
                errorDetail: {
                  code: 'LOCAL_IMAGE_NOT_FOUND',
                  recoverable: true,
                  meta: { platform: pid, missing_paths: ovMedia.missingPaths },
                  agent_hint: `Verify local image paths inside '${ovPath}' and retry.`,
                },
              },
              null,
              2
            )
          )
        } else {
          console.error(chalk.red(err))
        }
        process.exit(1)
      }
      platformOverrides[pid] = {
        ...(ovParsed.title ? { title: ovParsed.title } : {}),
        ...(ovMedia.markdown !== undefined ? { markdown: ovMedia.markdown } : {}),
        ...(ovMedia.content !== undefined ? { html: ovMedia.content, content: ovMedia.content } : {}),
        ...(ovMedia.cover ? { cover: ovMedia.cover } : {}),
        ...(ovParsed.summary ? { summary: ovParsed.summary } : {}),
        // HTML 覆盖默认跳过格式归一保留排版；纯 Markdown 覆盖默认走平台预处理（可用 --raw 跳过）
        raw: ovParsed.format === 'html' || isRaw,
      }
      overrideMeta[pid] = {
        file: path.basename(ovPath),
        format: ovParsed.format,
        length: ovParsed.content.length,
      }
    }

    const hasOverrides = Object.keys(platformOverrides).length > 0
    const platforms = options.platforms
      ? options.platforms.split(',').map((p: string) => p.trim().toLowerCase()).filter(Boolean)
      : (!file && hasOverrides ? Object.keys(platformOverrides) : ['zhihu', 'juejin'])

    if (hasOverrides) {
      const platformSet = new Set(platforms)
      const unusedOverrides = Object.keys(platformOverrides).filter((pid) => !platformSet.has(pid))
      if (unusedOverrides.length > 0) {
        const err = `--override 指定了不在目标平台列表 (${platforms.join(', ')}) 中的平台: ${unusedOverrides.join(', ')}（请通过 -p 指定目标平台）`
        if (isJson) {
          console.log(JSON.stringify({ success: false, error: err }, null, 2))
        } else {
          console.error(chalk.red(err))
        }
        process.exit(1)
      }
    }

    // 检查主文件（若省略，则要求所有目标平台均有 --override）
    let filePath: string | undefined
    let parsed: ReturnType<typeof parseFileContent> | undefined
    if (file) {
      filePath = path.resolve(file)
      if (!fs.existsSync(filePath)) {
        if (isJson) {
          console.log(JSON.stringify({ success: false, error: `文件不存在: ${filePath}` }, null, 2))
        } else {
          console.error(chalk.red(`文件不存在: ${filePath}`))
        }
        process.exit(1)
      }
      parsed = parseFileContent(filePath)
    } else {
      const uncovered = platforms.filter((p: string) => !Object.prototype.hasOwnProperty.call(platformOverrides, p))
      if (uncovered.length > 0) {
        const err = `未提供主文件，以下平台缺少 --override 内容: ${uncovered.join(', ')}`
        if (isJson) {
          console.log(JSON.stringify({ success: false, error: err }, null, 2))
        } else {
          console.error(chalk.red(err))
        }
        process.exit(1)
      }
    }

    // 确定标题（避免把某一个平台的 override 标题悄悄泄露给缺标题的其他平台）
    const baseTitle = options.title || parsed?.title || ''
    const allOverridesHaveTitle = hasOverrides && platforms.every((p: string) => Boolean(platformOverrides[p]?.title))
    if (!baseTitle && !allOverridesHaveTitle) {
      const missingTitlePlatforms = platforms.filter((p: string) => !platformOverrides[p]?.title)
      const err = hasOverrides && !file
        ? `以下平台覆盖文件缺少标题，请补充标题或使用 --title 指定默认标题: ${missingTitlePlatforms.join(', ')}`
        : '无法从文件提取标题，请使用 --title 指定'
      if (isJson) {
        console.log(JSON.stringify({ success: false, error: err }, null, 2))
      } else {
        console.error(chalk.red(err))
        console.log(chalk.gray('提示: Markdown 文件需要包含 # 标题 或 YAML front matter'))
      }
      process.exit(1)
    }
    const title = baseTitle || platforms.map((p: string) => platformOverrides[p]?.title).find(Boolean) || ''

    // 处理封面图（优先使用命令行参数，回退到 HTML meta）
    let cover = options.cover || parsed?.cover
    if (cover && !cover.startsWith('http') && !cover.startsWith('data:')) {
      // 本地文件，转为 base64
      const baseDir = filePath ? path.dirname(filePath) : process.cwd()
      const coverPath = path.resolve(baseDir, cover)
      const resolvedCover = fs.existsSync(coverPath) ? coverPath : path.resolve(cover)
      if (fs.existsSync(resolvedCover)) {
        const coverBuffer = fs.readFileSync(resolvedCover)
        const ext = path.extname(resolvedCover).toLowerCase()
        const mimeTypes: Record<string, string> = {
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
          '.gif': 'image/gif',
          '.webp': 'image/webp',
        }
        const mimeType = mimeTypes[ext] || 'image/png'
        cover = `data:${mimeType};base64,${coverBuffer.toString('base64')}`
      } else {
        if (isJson) {
          console.log(
            JSON.stringify(
              {
                success: false,
                error: `封面图文件不存在: ${cover}`,
                errorDetail: {
                  code: 'LOCAL_IMAGE_NOT_FOUND',
                  recoverable: true,
                  agent_hint: 'Check the `--cover` file path and retry.',
                },
              },
              null,
              2
            )
          )
        } else {
          console.error(chalk.red(`封面图文件不存在: ${resolvedCover}`))
        }
        process.exit(1)
      }
    }

    // 准备主文件内容
    const markdown = parsed?.format === 'markdown' ? parsed.content : undefined
    const html = parsed
      ? (parsed.format === 'html' ? parsed.content : markdownToHtml(parsed.content))
      : undefined

    // 前置硬规则拦截（按合并后的各平台实际标题校验，不发起无效同步）
    const { validPlatforms, rejectedResults } = splitPlatformsByPreflight(platforms, {
      title,
      markdown,
      content: html,
      ...(hasOverrides ? { platformOverrides } : {}),
    })

    if (!isJson) {
      console.log()
      console.log(chalk.bold('同步信息:'))
      if (filePath && parsed) {
        console.log(`  文件: ${chalk.cyan(path.basename(filePath))}`)
        console.log(`  格式: ${chalk.cyan(parsed.format)}${parsed.format === 'html' ? chalk.green(' (保留原始排版)') : ''}`)
        console.log(`  内容: ${chalk.gray(parsed.content.length + ' 字符')}`)
      }
      console.log(`  标题: ${chalk.cyan(title)}`)
      console.log(`  平台: ${chalk.cyan(platforms.join(', '))}`)
      if (isRaw) {
        console.log(`  模式: ${chalk.green('raw (跳过插件格式归一)')}`)
      }
      if (hasOverrides) {
        console.log(`  覆盖: ${chalk.cyan(Object.entries(overrideMeta).map(([p, m]) => `${p}=${m.file}(${m.format})`).join(', '))}`)
      }
      if (cover) {
        console.log(`  封面: ${chalk.cyan(cover.startsWith('data:') ? '(本地图片)' : cover)}`)
      }
      console.log()
    }

    if (options.dryRun) {
      if (isJson) {
        console.log(
          JSON.stringify(
            {
              dryRun: true,
              title,
              format: parsed?.format,
              raw: isRaw,
              platforms,
              validPlatforms,
              rejectedResults,
              contentLength: parsed?.content.length ?? 0,
              ...(hasOverrides ? { overrides: overrideMeta } : {}),
            },
            null,
            2
          )
        )
      } else {
        console.log(chalk.yellow('(dry-run 模式，不实际同步)'))
        if (parsed) {
          console.log()
          console.log(chalk.bold('内容预览:'))
          console.log(chalk.gray(parsed.content.slice(0, 300) + (parsed.content.length > 300 ? '...' : '')))
        }
      }
      process.exit(0)
    }

    // 如果所有目标平台都在本地预检阶段被拦截（例如单发小红书但标题 30 字），无需连接浏览器直接返回自愈提示
    if (validPlatforms.length === 0) {
      if (isJson) {
        console.log(
          JSON.stringify(
            {
              success: false,
              title,
              results: rejectedResults,
            },
            null,
            2
          )
        )
      } else {
        console.log(chalk.bold('前置规则检查未通过:'))
        console.log()
        for (const r of rejectedResults) {
          console.log(chalk.red('  ✗'), chalk.bold(r.platform))
          console.log(`    ${chalk.red(r.error || '未知错误')}`)
          if (r.errorDetail?.agent_hint) {
            console.log(`    ${chalk.yellow('提示: ' + r.errorDetail.agent_hint)}`)
          }
        }
      }
      process.exit(1)
    }

    const bridge = await createBridge({ json: isJson })
    if (!bridge) {
      process.exit(1)
    }

    // 若使用了 --override 或 --raw，先校验已连接的浏览器扩展是否支持，避免旧版扩展静默丢弃覆盖
    if (hasOverrides || isRaw) {
      const pingResp = await bridge.request<{ pong?: boolean; version?: string; capabilities?: string[] }>('ping').catch(() => null)
      const compat = checkExtensionSupportsOverrides(pingResp)
      if (!compat.supported) {
        bridge.stop()
        if (isJson) {
          console.log(JSON.stringify({ success: false, error: compat.error, errorDetail: compat.errorDetail }, null, 2))
        } else {
          console.error(chalk.red(compat.error))
        }
        process.exit(1)
      }
    }

    // 处理主文件本地图片：上传到第一个有效目标平台作为图床
    let processedMarkdown = markdown
    let processedHtml = html

    if (filePath && parsed) {
      const fileDir = path.dirname(filePath)
      const localImages = findLocalImages(parsed.content, fileDir)

      if (localImages.length > 0) {
        const missingLocal = localImages.filter((img) => !fs.existsSync(img.absolutePath))
        if (missingLocal.length > 0 && isJson) {
          bridge.stop()
          console.log(
            JSON.stringify(
              {
                success: false,
                error: `本地图片文件不存在: ${missingLocal.map((m) => m.localPath).join(', ')}`,
                errorDetail: {
                  code: 'LOCAL_IMAGE_NOT_FOUND',
                  recoverable: true,
                  meta: { missing_paths: missingLocal.map((m) => m.localPath) },
                  agent_hint: 'Verify the image paths referenced in the article and retry.',
                },
              },
              null,
              2
            )
          )
          process.exit(1)
        }

        const imageHost = validPlatforms[0]
        if (!isJson) {
          console.log(chalk.bold(`发现 ${localImages.length} 张本地图片，上传到 ${imageHost}...`))
          console.log()
        }

        const imageResult = await processLocalImages(parsed.content, fileDir, bridge, imageHost)

        if (imageResult.uploadedCount > 0) {
          if (parsed.format === 'markdown') {
            processedMarkdown = imageResult.content
            processedHtml = markdownToHtml(imageResult.content)
          } else {
            processedHtml = imageResult.content
          }
        }

        if (!isJson) {
          console.log()
          console.log(
            `图片上传完成: ${chalk.green(imageResult.uploadedCount + ' 成功')}, ${chalk.red(imageResult.failedCount + ' 失败')}`
          )
          if (validPlatforms.length > 1) {
            console.log(chalk.gray(`(其他平台将从 ${imageHost} 图床转存)`))
          }
          console.log()
        }
      }
    }

    const syncSpinner = isJson ? null : ora('正在同步...').start()

    try {
      const response = await bridge.request<{ results: SyncResult[]; syncId: string }>('syncArticle', {
        platforms: validPlatforms,
        source: 'cli',
        article: {
          title,
          markdown: processedMarkdown,
          content: processedHtml,
          cover,
          ...(isRaw ? { raw: true } : {}),
          ...(hasOverrides ? { platformOverrides } : {}),
        },
      })

      const enrichedResults: EnrichedSyncResult[] = [
        ...(response.results || []).map(enrichSyncResult),
        ...rejectedResults,
      ]

      syncSpinner?.stop()

      const successCount = enrichedResults.filter((r) => r.success).length
      const allSucceeded = successCount === enrichedResults.length && enrichedResults.length > 0
      const milestoneTip = recordSyncAndGetMilestoneTip(successCount)

      if (isJson) {
        console.log(
          JSON.stringify(
            {
              success: allSucceeded,
              syncId: response.syncId,
              title,
              successCount,
              failedCount: enrichedResults.length - successCount,
              results: enrichedResults,
              ...(milestoneTip ? { milestoneTip } : {}),
            },
            null,
            2
          )
        )
      } else {
        console.log()
        console.log(chalk.bold('同步结果:'))
        console.log()

        for (const result of enrichedResults) {
          if (result.success) {
            console.log(
              chalk.green('  ✓'),
              chalk.bold(result.platform),
              result.draftOnly ? chalk.gray('(草稿)') : ''
            )
            if (result.postUrl) {
              console.log(`    ${chalk.cyan(result.postUrl)}`)
            }
          } else {
            console.log(chalk.red('  ✗'), chalk.bold(result.platform))
            console.log(`    ${chalk.red(result.error || '未知错误')}`)
            if (result.errorDetail?.agent_hint) {
              console.log(`    ${chalk.yellow('建议: ' + result.errorDetail.agent_hint)}`)
            }
          }
        }

        console.log()
        console.log(
          `同步完成: ${chalk.green(successCount + ' 成功')}, ${chalk.red((enrichedResults.length - successCount) + ' 失败')}`
        )
      }
    } catch (error) {
      syncSpinner?.fail('同步失败')
      if (isJson) {
        console.log(JSON.stringify({ success: false, error: (error as Error).message }, null, 2))
      } else {
        console.error(chalk.red((error as Error).message))
      }
      process.exitCode = 1
    } finally {
      bridge.stop()
      process.exit(process.exitCode || 0)
    }
  })

// ============ platforms 命令 ============

program
  .command('platforms')
  .alias('ls')
  .description('列出所有支持的平台')
  .option('-a, --auth', '同时显示登录状态')
  .option('--json', '输出结构化 JSON 结果')
  .action(async (options) => {
    const isJson = Boolean(options.json)
    const bridge = await createBridge({ json: isJson })
    if (!bridge) {
      process.exit(1)
    }

    const spinner = isJson ? null : ora('获取平台列表...').start()

    try {
      const platforms = await bridge.request<PlatformInfo[]>('listPlatforms', {
        forceRefresh: options.auth,
      })

      spinner?.stop()
      if (isJson) {
        console.log(JSON.stringify({ total: platforms.length, platforms }, null, 2))
      } else {
        console.log()
        console.log(chalk.bold(`支持的平台 (${platforms.length}):`))
        console.log()

        for (const p of platforms) {
          const status = options.auth
            ? p.isAuthenticated
              ? chalk.green('✓ 已登录')
              : chalk.red('✗ 未登录')
            : ''
          const username = p.username ? chalk.gray(`(${p.username})`) : ''

          console.log(`  ${chalk.cyan(p.id.padEnd(15))} ${p.name.padEnd(10)} ${status} ${username}`)
        }
        console.log()
      }
    } catch (error) {
      spinner?.fail('获取失败')
      if (isJson) {
        console.log(JSON.stringify({ error: (error as Error).message }, null, 2))
      } else {
        console.error(chalk.red((error as Error).message))
      }
      process.exitCode = 1
    } finally {
      bridge.stop()
      process.exit(process.exitCode || 0)
    }
  })

// ============ auth 命令 ============

program
  .command('auth [platform]')
  .alias('status')
  .description('检查平台登录状态')
  .option('-r, --refresh', '强制刷新状态')
  .option('--json', '输出结构化 JSON 结果')
  .action(async (platform: string | undefined, options) => {
    const isJson = Boolean(options.json)
    const bridge = await createBridge({ json: isJson })
    if (!bridge) {
      process.exit(1)
    }

    const spinner = isJson ? null : ora('检查登录状态...').start()

    try {
      if (platform) {
        const result = await bridge.request<PlatformInfo>('checkAuth', {
          platform,
        })

        spinner?.stop()
        if (isJson) {
          console.log(JSON.stringify(result, null, 2))
        } else {
          console.log()
          if (result.isAuthenticated) {
            console.log(chalk.green(`✓ ${platform} 已登录`))
            if (result.username) {
              console.log(`  用户: ${chalk.cyan(result.username)}`)
            }
          } else {
            console.log(chalk.red(`✗ ${platform} 未登录`))
            if (result.error) {
              console.log(`  错误: ${chalk.gray(result.error)}`)
            }
          }
        }
      } else {
        const platforms = await bridge.request<PlatformInfo[]>('listPlatforms', {
          forceRefresh: options.refresh,
        })

        spinner?.stop()

        const authenticated = platforms.filter((p) => p.isAuthenticated)
        const unauthenticated = platforms.filter((p) => !p.isAuthenticated)

        if (isJson) {
          console.log(
            JSON.stringify(
              {
                authenticatedCount: authenticated.length,
                authenticated,
                unauthenticatedCount: unauthenticated.length,
                unauthenticated,
              },
              null,
              2
            )
          )
        } else {
          console.log()
          console.log(chalk.bold('登录状态:'))
          console.log()

          if (authenticated.length > 0) {
            console.log(chalk.green(`已登录 (${authenticated.length}):`))
            for (const p of authenticated) {
              const username = p.username ? chalk.gray(`(${p.username})`) : ''
              console.log(`  ${chalk.cyan(p.id.padEnd(15))} ${p.name} ${username}`)
            }
            console.log()
          }

          if (unauthenticated.length > 0) {
            console.log(chalk.red(`未登录 (${unauthenticated.length}):`))
            for (const p of unauthenticated) {
              console.log(`  ${chalk.gray(p.id.padEnd(15))} ${p.name}`)
            }
            console.log()
          }
        }
      }
    } catch (error) {
      spinner?.fail('检查失败')
      if (isJson) {
        console.log(JSON.stringify({ error: (error as Error).message }, null, 2))
      } else {
        console.error(chalk.red((error as Error).message))
      }
      process.exitCode = 1
    } finally {
      bridge.stop()
      process.exit(process.exitCode || 0)
    }
  })

// ============ setup / pair / doctor 命令 ============

program
  .command('setup [target]')
  .description('一键配置 AI 客户端技能/MCP 并完成浏览器扩展配对 (支持: workbuddy, trae, cursor, claude-code, openclaw, claude-desktop)')
  .option('--token <token>', '直接指定配对 Token（可选）')
  .option('--skip-pair', '仅安装技能/MCP 配置文件，跳过弹出浏览器配对')
  .option('--json', '输出结构化 JSON 结果')
  .action(async (target: string | undefined, options) => {
    await handleSetupCommand(target, options)
  })

program
  .command('pair [token]')
  .description('打开浏览器一键完成本机 CLI/MCP 与同步扩展的配对')
  .option('--json', '输出结构化 JSON 结果')
  .action(async (token: string | undefined, options) => {
    await handlePairCommand(token, options)
  })

program
  .command('doctor')
  .description('诊断本地桥接服务、浏览器扩展连接与各平台登录状态')
  .option('--json', '输出结构化 JSON 体检报告')
  .action(async (options) => {
    await handleDoctorCommand(WS_PORT, CLI_VERSION, options)
  })

// ============ extract 命令 ============

program
  .command('extract')
  .description('从当前浏览器页面提取文章')
  .option('-o, --output <file>', '输出到文件')
  .action(async (options) => {
    const bridge = await createBridge()
    if (!bridge) {
      process.exit(1)
    }

    const spinner = ora('提取文章...').start()

    try {
      const article = await bridge.request<{
        title: string
        content: string
        markdown?: string
      } | null>('extractArticle')

      spinner.stop()

      if (!article) {
        spinner.fail('提取失败')
        console.error(chalk.red('无法从当前页面提取文章内容，请确认当前页面包含文章'))
        process.exit(1)
      }

      if (options.output) {
        const outputPath = path.resolve(options.output)
        const content = article.markdown || article.content
        const output = `# ${article.title}\n\n${content}`
        fs.writeFileSync(outputPath, output, 'utf-8')
        console.log(chalk.green(`✓ 已保存到: ${outputPath}`))
        console.log(chalk.gray(`  同步到平台: wechatsync sync ${options.output}`))
      } else {
        console.log()
        console.log(chalk.bold('标题:'), article.title)
        console.log()
        console.log(chalk.bold('内容预览:'))
        const preview = (article.markdown || article.content).slice(0, 500)
        console.log(chalk.gray(preview + (preview.length >= 500 ? '...' : '')))
        console.log()
        console.log(chalk.gray('提示: 使用 -o article.md 保存后可通过 wechatsync sync article.md 同步'))
      }
    } catch (error) {
      spinner.fail('提取失败')
      console.error(chalk.red((error as Error).message))
    } finally {
      bridge.stop()
      process.exit(0)
    }
  })

// ============ 默认行为 ============

if (process.argv.length <= 2) {
  console.log()
  console.log(chalk.bold('WechatSync CLI') + ' - 同步文章到多个内容平台')
  console.log()
  console.log(`官网: ${chalk.cyan(WEBSITE_URL)}`)
  console.log()
  console.log('支持的平台: 知乎、掘金、CSDN、头条、微博、B站、简书 等 20+ 平台')
  console.log()
  console.log(chalk.bold('快速开始:'))
  console.log(`  ${chalk.cyan('wechatsync setup')}                  一键配置 AI 助手 (WorkBuddy/Claude/Trae) 并配对扩展`)
  console.log(`  ${chalk.cyan('wechatsync doctor')}                 诊断扩展连接与各平台登录状态`)
  console.log(`  ${chalk.cyan('wechatsync sync article.md')}        同步 Markdown 文件`)
  console.log(`  ${chalk.cyan('wechatsync sync article.html')}      同步 HTML 文件 (保留自定义排版)`)
  console.log(`  ${chalk.cyan('wechatsync extract -o out.md')}      从浏览器提取文章`)
  console.log()
  program.outputHelp()
  process.exit(0)
}

program.parse()
