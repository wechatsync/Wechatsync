/**
 * CLI Setup / Pair / Doctor 模块
 *
 * 优先支持腾讯 WorkBuddy，并兼容 Trae / Cursor / Claude Code / OpenClaw / Claude Desktop。
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import chalk from 'chalk'
import ora from 'ora'
import {
  ExtensionBridge,
  getConfigPath,
  readLocalConfig,
  saveLocalConfig,
  resolveToken,
  runBrowserPairing,
  type PlatformInfo,
} from '@wechatsync/mcp-server/bridge'

export type SetupTarget =
  | 'workbuddy'
  | 'claude-code'
  | 'openclaw'
  | 'claude-desktop'
  | 'cursor'
  | 'trae'

function getHomeDir(): string {
  return process.env.WECHATSYNC_TEST_HOME || os.homedir()
}

export function loadBundledSkillMarkdown(): string {
  const candidates = [
    path.resolve(__dirname, 'SKILL.md'),
    path.resolve(__dirname, '../../SKILL.md'),
    path.resolve(__dirname, '../../../SKILL.md'),
  ]
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return fs.readFileSync(p, 'utf-8')
    }
  }
  throw new Error('内置 SKILL.md 未找到，请重新构建或更新 @wechatsync/cli')
}

export function buildMcpServerEntry(): { command: string; args: string[] } {
  if (process.platform === 'win32') {
    return {
      command: 'cmd',
      args: ['/c', 'npx', '-y', '@wechatsync/mcp-server'],
    }
  }
  return {
    command: 'npx',
    args: ['-y', '@wechatsync/mcp-server'],
  }
}

function writeSkillFile(skillDir: string, content: string): string {
  fs.mkdirSync(skillDir, { recursive: true })
  const dest = path.join(skillDir, 'SKILL.md')
  fs.writeFileSync(dest, content, 'utf-8')
  return dest
}

function mergeMcpJsonFile(filePath: string): { filePath: string; backupPath?: string } {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  let existing: Record<string, any> = {}
  let backupPath: string | undefined

  if (fs.existsSync(filePath)) {
    const raw = fs.readFileSync(filePath, 'utf-8').trim()
    if (raw) {
      backupPath = `${filePath}.bak`
      fs.copyFileSync(filePath, backupPath)
      try {
        existing = JSON.parse(raw)
      } catch {
        throw new Error(`配置文件不是合法 JSON，已备份至 ${backupPath}，请检查: ${filePath}`)
      }
    }
  }

  if (!existing.mcpServers || typeof existing.mcpServers !== 'object') {
    existing.mcpServers = {}
  }
  existing.mcpServers.wechatsync = buildMcpServerEntry()
  // 移除旧版可能残留的明文空 token
  delete existing.mcpServers['sync-assistant']

  fs.writeFileSync(filePath, JSON.stringify(existing, null, 2) + '\n', 'utf-8')
  return { filePath, backupPath }
}

function getClaudeDesktopConfigPath(home: string): string {
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
    return path.join(appData, 'Claude', 'claude_desktop_config.json')
  }
  return path.join(home, '.config', 'Claude', 'claude_desktop_config.json')
}

export function installTargetAssets(target?: string): { installedPaths: string[]; printedMcpJson?: string } {
  const home = getHomeDir()
  const skillMd = loadBundledSkillMarkdown()
  const installedPaths: string[] = []
  let printedMcpJson: string | undefined

  const installWorkBuddy = () => {
    installedPaths.push(writeSkillFile(path.join(home, '.workbuddy', 'skills', 'wechatsync'), skillMd))
    // 注意：WorkBuddy 的连接器配置文件为 ~/.workbuddy/mcp.json（文件名前无点号）
    const mcpRes = mergeMcpJsonFile(path.join(home, '.workbuddy', 'mcp.json'))
    installedPaths.push(mcpRes.filePath)

    if (fs.existsSync(path.join(home, '.codebuddy'))) {
      installedPaths.push(writeSkillFile(path.join(home, '.codebuddy', 'skills', 'wechatsync'), skillMd))
    }
    if (process.platform === 'win32' && fs.existsSync(path.join(home, 'WorkBuddy', 'Claw'))) {
      installedPaths.push(writeSkillFile(path.join(home, 'WorkBuddy', 'Claw', 'skills', 'wechatsync'), skillMd))
    }
  }

  const installClaudeCode = () => {
    installedPaths.push(writeSkillFile(path.join(home, '.claude', 'skills', 'wechatsync'), skillMd))
  }

  const installOpenClaw = () => {
    installedPaths.push(writeSkillFile(path.join(home, '.openclaw', 'skills', 'wechatsync'), skillMd))
    installedPaths.push(writeSkillFile(path.join(home, '.agents', 'skills', 'wechatsync'), skillMd))
  }

  const installClaudeDesktop = () => {
    const res = mergeMcpJsonFile(getClaudeDesktopConfigPath(home))
    installedPaths.push(res.filePath)
  }

  const installCursor = () => {
    const res = mergeMcpJsonFile(path.join(home, '.cursor', 'mcp.json'))
    installedPaths.push(res.filePath)
  }

  const normalized = target?.trim().toLowerCase()
  if (!normalized) {
    // 智能检测已安装的客户端；优先覆盖 WorkBuddy + 通用 Skill 目录
    installWorkBuddy()
    installClaudeCode()
    installedPaths.push(writeSkillFile(path.join(home, '.agents', 'skills', 'wechatsync'), skillMd))
    if (fs.existsSync(path.join(home, '.openclaw'))) {
      installedPaths.push(writeSkillFile(path.join(home, '.openclaw', 'skills', 'wechatsync'), skillMd))
    }
    if (fs.existsSync(path.join(home, '.cursor'))) {
      installCursor()
    }
    const claudeDesktopDir = path.dirname(getClaudeDesktopConfigPath(home))
    if (fs.existsSync(claudeDesktopDir)) {
      installClaudeDesktop()
    }
  } else if (normalized === 'workbuddy' || normalized === 'codebuddy') {
    installWorkBuddy()
  } else if (normalized === 'claude-code' || normalized === 'claude') {
    installClaudeCode()
  } else if (normalized === 'openclaw' || normalized === 'claw') {
    installOpenClaw()
  } else if (normalized === 'claude-desktop') {
    installClaudeDesktop()
  } else if (normalized === 'cursor') {
    installCursor()
  } else if (normalized === 'trae') {
    printedMcpJson = JSON.stringify({ mcpServers: { wechatsync: buildMcpServerEntry() } }, null, 2)
    if (fs.existsSync(path.join(home, '.trae'))) {
      const res = mergeMcpJsonFile(path.join(home, '.trae', 'mcp.json'))
      installedPaths.push(res.filePath)
    }
  } else {
    throw new Error(
      `不支持的目标 "${target}"。可选值: workbuddy, trae, cursor, claude-code, openclaw, claude-desktop`
    )
  }

  return { installedPaths: Array.from(new Set(installedPaths)), printedMcpJson }
}

export async function handlePairCommand(
  directToken: string | undefined,
  options: { json?: boolean }
): Promise<void> {
  if (directToken && directToken.trim()) {
    saveLocalConfig({
      token: directToken.trim(),
      pairedAt: new Date().toISOString(),
    })
    if (options.json) {
      console.log(JSON.stringify({ success: true, configPath: getConfigPath(), mode: 'direct' }, null, 2))
    } else {
      console.log(chalk.green(`✓ 配对 Token 已保存至 ${getConfigPath()}`))
    }
    return
  }

  const spinner = options.json ? null : ora('正在打开浏览器配对确认页...').start()
  try {
    const res = await runBrowserPairing({
      onListening: (url) => {
        if (spinner) {
          spinner.text = `请在浏览器点击「确认连接」完成配对 (${url})`
        }
      },
    })
    spinner?.succeed(`浏览器配对成功！配置已保存至 ${getConfigPath()}`)
    if (options.json) {
      console.log(JSON.stringify({ success: true, configPath: getConfigPath(), pairUrl: res.pairUrl }, null, 2))
    }
  } catch (err) {
    spinner?.fail('配对未完成')
    if (options.json) {
      console.log(JSON.stringify({ success: false, error: (err as Error).message }, null, 2))
    } else {
      console.error(chalk.red((err as Error).message))
    }
    process.exit(1)
  }
}

export async function handleSetupCommand(
  target: string | undefined,
  options: { token?: string; skipPair?: boolean; json?: boolean }
): Promise<void> {
  try {
    const { installedPaths, printedMcpJson } = installTargetAssets(target)

    if (options.token) {
      saveLocalConfig({
        token: options.token.trim(),
        pairedAt: new Date().toISOString(),
      })
    }

    const tokenState = resolveToken()
    let pairedNow = Boolean(tokenState.token)

    if (!pairedNow && !options.skipPair) {
      const spinner = options.json ? null : ora('正在打开浏览器完成扩展一键配对...').start()
      try {
        await runBrowserPairing({
          onListening: (url) => {
            if (spinner) {
              spinner.text = `请在弹出的浏览器页面点击「确认连接」 (${url})`
            }
          },
        })
        pairedNow = true
        spinner?.succeed('浏览器扩展一键配对完成')
      } catch (pairErr) {
        spinner?.warn(`暂未完成浏览器配对（首次调用时会自动重试）: ${(pairErr as Error).message}`)
      }
    }

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            success: true,
            target: target || 'auto',
            paired: pairedNow,
            configPath: getConfigPath(),
            installedPaths,
            mcpConfig: printedMcpJson ? JSON.parse(printedMcpJson) : undefined,
          },
          null,
          2
        )
      )
      return
    }

    console.log()
    console.log(chalk.green.bold('✓ Wechatsync AI 发布环境配置完成'))
    console.log()
    if (installedPaths.length > 0) {
      console.log(chalk.bold('已写入配置 / 技能文件:'))
      for (const p of installedPaths) {
        console.log(`  ${chalk.cyan(p)}`)
      }
      console.log()
    }
    if (printedMcpJson) {
      console.log(chalk.bold('Trae / 通用 MCP 配置 JSON（免 Token，可直接粘贴）:'))
      console.log(chalk.gray(printedMcpJson))
      console.log()
    }
    console.log(
      `配对状态: ${
        pairedNow
          ? chalk.green(`✓ 已绑定 (${getConfigPath()})`)
          : chalk.yellow('待首次使用时在浏览器点击确认')
      }`
    )
    console.log(chalk.gray('提示: 若客户端已打开（如 WorkBuddy / Claude Desktop），重启客户端后即可直接对话同步文章。'))
    console.log()
  } catch (err) {
    if (options.json) {
      console.log(JSON.stringify({ success: false, error: (err as Error).message }, null, 2))
    } else {
      console.error(chalk.red((err as Error).message))
    }
    process.exit(1)
  }
}

export async function handleDoctorCommand(
  wsPort: number,
  cliVersion: string,
  options: { json?: boolean }
): Promise<void> {
  const tokenInfo = resolveToken()
  const localCfg = readLocalConfig()
  const bridge = new ExtensionBridge(wsPort, { silent: true })

  let bridgeMode: 'primary' | 'secondary' = 'primary'
  let extensionConnected = false
  let tokenMismatch = false
  let pingInfo: { pong?: boolean; version?: string; tokenValid?: boolean } | null = null
  let platforms: PlatformInfo[] = []
  let connectionError: string | undefined

  try {
    await bridge.start()
    bridgeMode = bridge.getMode()
    extensionConnected = await bridge.ensureConnected(4000)
    tokenMismatch = !extensionConnected && bridge.getLastAuthError() === 'token_mismatch'
    if (tokenMismatch) {
      connectionError = 'Token 不匹配'
    }

    if (extensionConnected) {
      try {
        pingInfo = await bridge.request<{ pong?: boolean; version?: string; tokenValid?: boolean }>('ping')
      } catch {
        // 旧版扩展不支持 ping 方法，属正常降级
      }
      if (tokenInfo.token) {
        try {
          platforms = await bridge.request<PlatformInfo[]>('listPlatforms', { forceRefresh: false })
        } catch (err) {
          connectionError = (err as Error).message
        }
      }
    }
  } catch (err) {
    connectionError = (err as Error).message
  } finally {
    bridge.stop()
  }

  const authenticated = platforms.filter((p) => p.isAuthenticated)
  const report = {
    nodeVersion: process.version,
    cliVersion,
    platform: process.platform,
    paired: Boolean(tokenInfo.token),
    tokenSource: tokenInfo.source,
    configPath: getConfigPath(),
    pairedExtensionVersion: localCfg.extensionVersion || pingInfo?.version || null,
    wsPort,
    bridgeMode,
    extensionConnected,
    tokenValid: pingInfo?.tokenValid ?? (Boolean(tokenInfo.token) && !connectionError),
    authenticatedCount: authenticated.length,
    authenticatedPlatforms: authenticated.map((p) => ({ id: p.id, name: p.name, username: p.username })),
    error: connectionError,
  }

  if (options.json) {
    console.log(JSON.stringify(report, null, 2))
    return
  }

  console.log()
  console.log(chalk.bold('Wechatsync 环境体检报告 (Doctor)'))
  console.log()
  console.log(`  Node / CLI : ${chalk.cyan(`${report.nodeVersion} / v${report.cliVersion}`)} (${report.platform})`)
  console.log(
    `  本机配对   : ${
      report.paired
        ? chalk.green(`✓ 已配对 (来源: ${report.tokenSource})`)
        : chalk.yellow('✗ 未配对 (运行 wechatsync setup 一键绑定)')
    }`
  )
  console.log(
    `  浏览器扩展 : ${
      report.extensionConnected
        ? chalk.green(
            `✓ 已连接 (${report.bridgeMode}${report.pairedExtensionVersion ? `, 扩展 v${report.pairedExtensionVersion}` : ''})`
          )
        : tokenMismatch
          ? chalk.red(`✗ Token 不匹配 (来源: ${report.tokenSource}，请检查 WECHATSYNC_TOKEN 环境变量或运行 wechatsync pair)`)
          : chalk.red('✗ 未连接 (请确认 Chrome/Edge 已打开并安装「文章同步助手」扩展)')
    }`
  )
  if (report.extensionConnected && pingInfo && pingInfo.tokenValid === false) {
    console.log(`  密钥校验   : ${chalk.red('✗ 本地 Token 与浏览器扩展不一致，请重新运行 wechatsync pair')}`)
  }
  if (report.authenticatedCount > 0) {
    console.log(
      `  已登录平台 : ${chalk.green(`${report.authenticatedCount} 个`)} — ${report.authenticatedPlatforms
        .map((p) => p.name)
        .join('、')}`
    )
  } else if (report.extensionConnected && report.paired) {
    console.log(`  已登录平台 : ${chalk.yellow('暂未检测到已登录平台（请在浏览器中登录公众号/小红书/知乎等）')}`)
  }
  if (report.error) {
    console.log(`  诊断信息   : ${chalk.red(report.error)}`)
  }
  console.log()
}
