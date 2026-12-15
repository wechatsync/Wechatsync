/**
 * 本地配置与浏览器一键配对服务
 *
 * 将配对 Token 持久化在 ~/.wechatsync/config.json（权限 0600），
 * 让 CLI 与所有桌面端 MCP 客户端无需手动配置环境变量即可互通。
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import crypto from 'crypto'
import { execFile } from 'child_process'

export interface WechatsyncLocalConfig {
  token?: string
  pairedAt?: string
  extensionVersion?: string
  syncCount?: number
}

export function getConfigDir(): string {
  return process.env.WECHATSYNC_CONFIG_DIR || path.join(os.homedir(), '.wechatsync')
}

export function getConfigPath(): string {
  return path.join(getConfigDir(), 'config.json')
}

export function readLocalConfig(): WechatsyncLocalConfig {
  try {
    const cfgPath = getConfigPath()
    if (!fs.existsSync(cfgPath)) return {}
    const raw = fs.readFileSync(cfgPath, 'utf-8')
    return JSON.parse(raw) as WechatsyncLocalConfig
  } catch {
    return {}
  }
}

export function saveLocalConfig(patch: Partial<WechatsyncLocalConfig>): WechatsyncLocalConfig {
  const dir = getConfigDir()
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  const next: WechatsyncLocalConfig = {
    ...readLocalConfig(),
    ...patch,
  }
  const cfgPath = getConfigPath()
  fs.writeFileSync(cfgPath, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 })
  try {
    fs.chmodSync(cfgPath, 0o600)
  } catch {
    // Windows 下忽略 chmod 差异
  }
  return next
}

/**
 * 按优先级读取有效 Token：环境变量 > ~/.wechatsync/config.json
 */
export function resolveToken(): { token: string; source: 'env' | 'config' | 'none' } {
  if (process.env.WECHATSYNC_TOKEN) {
    return { token: process.env.WECHATSYNC_TOKEN, source: 'env' }
  }
  if (process.env.MCP_TOKEN) {
    return { token: process.env.MCP_TOKEN, source: 'env' }
  }
  const cfg = readLocalConfig()
  if (cfg.token) {
    return { token: cfg.token, source: 'config' }
  }
  return { token: '', source: 'none' }
}

/**
 * 跨平台打开系统默认浏览器（无额外依赖）
 */
export function openUrlInBrowser(url: string): void {
  try {
    if (process.platform === 'darwin') {
      execFile('open', [url], () => {})
    } else if (process.platform === 'win32') {
      execFile('cmd', ['/c', 'start', '', url], () => {})
    } else {
      execFile('xdg-open', [url], () => {})
    }
  } catch {
    // 忽略打开失败，用户可手动复制 URL
  }
}

function renderPairPageHtml(nonce: string, pairUrl: string): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>连接文章同步助手 — 本地 AI 工作流配对</title>
  <link href="https://fonts.googleapis.com/css2?family=Noto+Serif+SC:wght@600;700&display=swap" rel="stylesheet" />
  <style>
    :root {
      --brand: #6b5dae;
      --brand-light: #f0eef7;
      --accent: #3aaed1;
      --accent-light: #edf8fc;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif;
      background: linear-gradient(180deg, #f5f0fa 0%, #eef8fb 55%, #ffffff 100%);
      color: #111827;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      position: relative;
      -webkit-font-smoothing: antialiased;
    }
    body::before {
      content: '';
      position: fixed;
      inset: 0;
      background-image: radial-gradient(circle at 1px 1px, rgba(107, 93, 174, 0.06) 1px, transparent 0);
      background-size: 32px 32px;
      pointer-events: none;
    }
    .topbar {
      height: 56px;
      background: rgba(255, 255, 255, 0.82);
      backdrop-filter: blur(12px);
      border-bottom: 1px solid #f3f4f6;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 0 24px;
      position: relative;
      z-index: 10;
    }
    .topbar-inner {
      max-width: 960px;
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .brand-mark {
      display: inline-flex;
      align-items: center;
      gap: 9px;
      font-size: 16px;
      font-weight: 600;
      color: #111827;
      text-decoration: none;
    }
    .brand-mark svg {
      width: 26px;
      height: 26px;
      flex-shrink: 0;
    }
    .topbar-tag {
      font-size: 12px;
      color: #6b7280;
    }
    .main {
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 32px 20px 56px;
      position: relative;
      z-index: 10;
    }
    .card {
      background: #ffffff;
      border: 1px solid #e5e7eb;
      border-radius: 20px;
      box-shadow: 0 12px 40px rgba(107, 93, 174, 0.08);
      max-width: 480px;
      width: 100%;
      padding: 36px 32px 32px;
      text-align: center;
    }
    .hero-icon {
      width: 56px;
      height: 56px;
      border-radius: 16px;
      background: linear-gradient(135deg, rgba(107, 93, 174, 0.1) 0%, rgba(58, 174, 209, 0.12) 100%);
      border: 1px solid rgba(107, 93, 174, 0.14);
      display: flex;
      align-items: center;
      justify-content: center;
      margin: 0 auto 16px;
    }
    .hero-icon svg {
      width: 32px;
      height: 32px;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      font-weight: 500;
      color: var(--brand);
      background: var(--brand-light);
      border: 1px solid rgba(107, 93, 174, 0.14);
      padding: 4px 12px;
      border-radius: 999px;
      margin-bottom: 14px;
    }
    .pill-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--brand);
    }
    h1 {
      font-family: "Noto Serif SC", "Source Han Serif SC", "Songti SC", Georgia, serif;
      font-size: 24px;
      font-weight: 700;
      color: #111827;
      line-height: 1.35;
      margin-bottom: 10px;
    }
    p.desc {
      font-size: 14px;
      color: #6b7280;
      line-height: 1.68;
      margin-bottom: 24px;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      width: 100%;
      padding: 13px 20px;
      font-size: 14px;
      font-weight: 600;
      border-radius: 12px;
      border: none;
      cursor: pointer;
      text-decoration: none;
      transition: filter 0.18s, transform 0.1s;
    }
    .btn:active { transform: scale(0.99); }
    .btn:disabled { opacity: 0.6; cursor: not-allowed; }
    .btn-gradient {
      background: linear-gradient(135deg, #6b5dae 0%, #3aaed1 100%);
      color: #ffffff;
      box-shadow: 0 4px 14px rgba(107, 93, 174, 0.25);
    }
    .btn-gradient:hover:not(:disabled) { filter: brightness(1.07); }
    .btn-outline {
      background: #ffffff;
      color: #4b5563;
      border: 1px solid #e5e7eb;
      margin-top: 10px;
    }
    .btn-outline:hover { border-color: #cbd5e1; color: #111827; }
    .trust-note {
      margin-top: 16px;
      font-size: 12px;
      color: #9ca3af;
    }
    .box {
      background: #faf9fc;
      border: 1px solid #eceaf4;
      border-radius: 12px;
      padding: 14px 16px;
      text-align: left;
      font-size: 12.5px;
      color: #6b7280;
      line-height: 1.65;
      margin-top: 18px;
    }
    .box strong { color: #374151; }
    .url-row {
      display: flex;
      gap: 8px;
      margin-top: 8px;
    }
    .input {
      flex: 1;
      padding: 9px 12px;
      font-size: 12.5px;
      border: 1px solid #e5e7eb;
      border-radius: 8px;
      background: #ffffff;
      color: #374151;
      font-family: "SF Mono", "Fira Code", Menlo, monospace;
      outline: none;
    }
    .input:focus { border-color: var(--brand); }
    .small-btn {
      padding: 8px 14px;
      font-size: 12px;
      font-weight: 600;
      border-radius: 8px;
      border: 1px solid rgba(107, 93, 174, 0.25);
      background: var(--brand-light);
      color: var(--brand);
      cursor: pointer;
      white-space: nowrap;
    }
    .hidden { display: none !important; }
    .ok-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 48px;
      height: 48px;
      border-radius: 50%;
      background: #ecfdf5;
      color: #10b981;
      margin: 0 auto 14px;
    }
    .err { color: #dc2626; font-size: 13px; margin-top: 12px; }
    .footer {
      text-align: center;
      padding: 16px;
      font-size: 12px;
      color: #9ca3af;
      position: relative;
      z-index: 10;
    }
    .footer a { color: #6b7280; text-decoration: none; }
    .footer a:hover { color: var(--brand); }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <a href="https://www.wechatsync.com" target="_blank" class="brand-mark">
        <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M12,8 L8,8 C5.790861,8 4,9.790861 4,12 L4,13 C4,14.6568542 5.34314575,16 7,16 L7,18 C4.23857625,18 2,15.7614237 2,13 L2,12 C2,8.6862915 4.6862915,6 8,6 L12,6 L12,4.72799742 C12,4.62015048 12.0348702,4.51519416 12.0994077,4.42878885 C12.264656,4.2075478 12.5779675,4.16215674 12.7992086,4.32740507 L15.656242,6.46136716 C15.6951359,6.49041758 15.7295917,6.52497737 15.7585249,6.56395854 C15.9231063,6.78569617 15.876772,7.09886961 15.6550344,7.263451 L12.798001,9.3840407 C12.7118152,9.44801079 12.607332,9.48254921 12.5,9.48254921 C12.2238576,9.48254921 12,9.25869158 12,8.98254921 L12,8 Z" fill="#6b5dae"/>
          <path d="M12.0583175,16 L16,16 C18.209139,16 20,14.209139 20,12 L20,11 C20,9.34314575 18.6568542,8 17,8 L17,6 C19.7614237,6 22,8.23857625 22,11 L22,12 C22,15.3137085 19.3137085,18 16,18 L12.0583175,18 L12.0583175,18.9825492 C12.0583175,19.2586916 11.8344599,19.4825492 11.5583175,19.4825492 C11.4509855,19.4825492 11.3465023,19.4480108 11.2603165,19.3840407 L8.40328311,17.263451 C8.18154548,17.0988696 8.13521119,16.7856962 8.29979258,16.5639585 C8.32872576,16.5249774 8.36318164,16.4904176 8.40207551,16.4613672 L11.2591089,14.3274051 C11.48035,14.1621567 11.7936615,14.2075478 11.9589099,14.4287888 C12.0234473,14.5151942 12.0583175,14.6201505 12.0583175,14.7279974 L12.0583175,16 Z" fill="#3aaed1"/>
        </svg>
        <span>文章同步助手</span>
      </a>
      <span class="topbar-tag">本地安全桥接 · 127.0.0.1</span>
    </div>
  </header>

  <main class="main">
    <div class="card">
      <div class="hero-icon" id="brand-icon-box">
        <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M12,8 L8,8 C5.790861,8 4,9.790861 4,12 L4,13 C4,14.6568542 5.34314575,16 7,16 L7,18 C4.23857625,18 2,15.7614237 2,13 L2,12 C2,8.6862915 4.6862915,6 8,6 L12,6 L12,4.72799742 C12,4.62015048 12.0348702,4.51519416 12.0994077,4.42878885 C12.264656,4.2075478 12.5779675,4.16215674 12.7992086,4.32740507 L15.656242,6.46136716 C15.6951359,6.49041758 15.7295917,6.52497737 15.7585249,6.56395854 C15.9231063,6.78569617 15.876772,7.09886961 15.6550344,7.263451 L12.798001,9.3840407 C12.7118152,9.44801079 12.607332,9.48254921 12.5,9.48254921 C12.2238576,9.48254921 12,9.25869158 12,8.98254921 L12,8 Z" fill="#6b5dae"/>
          <path d="M12.0583175,16 L16,16 C18.209139,16 20,14.209139 20,12 L20,11 C20,9.34314575 18.6568542,8 17,8 L17,6 C19.7614237,6 22,8.23857625 22,11 L22,12 C22,15.3137085 19.3137085,18 16,18 L12.0583175,18 L12.0583175,18.9825492 C12.0583175,19.2586916 11.8344599,19.4825492 11.5583175,19.4825492 C11.4509855,19.4825492 11.3465023,19.4480108 11.2603165,19.3840407 L8.40328311,17.263451 C8.18154548,17.0988696 8.13521119,16.7856962 8.29979258,16.5639585 C8.32872576,16.5249774 8.36318164,16.4904176 8.40207551,16.4613672 L11.2591089,14.3274051 C11.48035,14.1621567 11.7936615,14.2075478 11.9589099,14.4287888 C12.0234473,14.5151942 12.0583175,14.6201505 12.0583175,14.7279974 L12.0583175,16 Z" fill="#3aaed1"/>
        </svg>
      </div>
      <div class="pill">
        <span class="pill-dot"></span>
        <span id="pill-text">文章同步助手 · AI 工作流连接</span>
      </div>

      <!-- 状态 0：检测中 -->
      <div id="view-detecting">
        <h1>正在检测浏览器扩展…</h1>
        <p class="desc">正在确认当前浏览器是否已安装并启用「文章同步助手」扩展。</p>
      </div>

      <!-- 状态 1：已检测到新版扩展（一键连接） -->
      <div id="view-ready" class="hidden">
        <h1>连接文章同步助手</h1>
        <p class="desc">授权后，本机 WorkBuddy、Trae、Cursor、Claude 等 AI 助手可将文章直接存入你已登录的公众号、小红书、知乎等 30+ 平台草稿箱。</p>
        <button id="wechatsync-pair-approve-btn" class="btn btn-gradient">确认授权连接</button>
        <div id="ready-error" class="err hidden"></div>
        <div class="trust-note">开源免费 · 账号 Cookie 始终留在你的本地浏览器</div>
      </div>

      <!-- 状态 2：检测到旧版扩展（手动贴 Token 兜底） -->
      <div id="view-legacy" class="hidden">
        <h1>检测到旧版文章同步助手</h1>
        <p class="desc">当前浏览器中的扩展版本较旧（可能是未移除旧版商店包），可前往 <code style="background:#f3f4f6;padding:2px 5px;border-radius:4px;">chrome://extensions</code> 刷新至 v2.0.10，或在扩展「设置 → 同步桥接」开启后粘贴 Token：</p>
        <div class="url-row" style="margin-bottom:12px;">
          <input id="legacy-token-input" class="input" placeholder="粘贴扩展中的 Token..." />
        </div>
        <button id="legacy-submit-btn" class="btn btn-gradient">保存配对</button>
        <a href="https://www.wechatsync.com/#install" target="_blank" class="btn btn-outline">前往官网下载最新版</a>
        <div id="legacy-error" class="err hidden"></div>
      </div>

      <!-- 状态 3：未检测到扩展（引导安装 + 换浏览器提示） -->
      <div id="view-missing" class="hidden">
        <h1>尚未检测到「文章同步助手」扩展</h1>
        <p class="desc">请先在 Chrome 或 Edge 浏览器安装扩展（安装完成后切回本页将自动识别，无需重跑命令）：</p>
        <a href="https://chrome.google.com/webstore/detail/hchobocdmclopcbnibdnoafilagadion" target="_blank" class="btn btn-gradient">Chrome 商店安装</a>
        <a href="https://www.wechatsync.com/#install" target="_blank" class="btn btn-outline">无法访问商店？下载国内 ZIP 安装包</a>
        <div class="box">
          <strong>扩展安装在另一个浏览器（如 Chrome / Edge）？</strong><br/>
          复制下方本机配对链接，粘贴到装有「文章同步助手」的浏览器打开即可：
          <div class="url-row">
            <input id="pair-url-input" class="input" readonly value="${pairUrl}" />
            <button id="copy-url-btn" class="small-btn">复制链接</button>
          </div>
        </div>
      </div>

      <!-- 状态 4：配对成功 -->
      <div id="view-done" class="hidden">
        <div class="ok-badge">
          <svg width="26" height="26" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
            <path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7" />
          </svg>
        </div>
        <h1>已连接文章同步助手</h1>
        <p class="desc" style="margin-bottom:18px;">本机 CLI 与 AI 客户端已完成绑定（扩展设置中已开启「同步桥接」）。现在可关闭此页面，直接回到 AI 工具同步文章。</p>
        <div class="box" style="margin-top:0;text-align:center;">
          <div style="font-size:12px;color:#4b5563;margin-bottom:10px;">
            由独立开发者 <strong style="color:#111827;">fun</strong> 开源免费维护 · 如果帮到你了：
          </div>
          <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">
            <a href="https://github.com/wechatsync/Wechatsync" target="_blank" class="small-btn" style="text-decoration:none;">⭐ GitHub Star</a>
          </div>
        </div>
      </div>
    </div>
  </main>

  <footer class="footer">
    <a href="https://www.wechatsync.com" target="_blank">wechatsync.com</a> &nbsp;·&nbsp; 开源免费 · 数据不离开你的浏览器
  </footer>

  <script>
    (function() {
      var nonce = ${JSON.stringify(nonce)};
      var views = ['view-detecting', 'view-ready', 'view-legacy', 'view-missing', 'view-done'];
      var currentState = 'detecting';
      var pollTimer = null;

      function show(id) {
        views.forEach(function(v) {
          var el = document.getElementById(v);
          if (el) el.classList.toggle('hidden', v !== id);
        });
        var iconBox = document.getElementById('brand-icon-box');
        if (iconBox) iconBox.classList.toggle('hidden', id === 'view-done');
      }

      function markDone() {
        if (currentState === 'done') return;
        currentState = 'done';
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
        var pillText = document.getElementById('pill-text');
        if (pillText) pillText.textContent = '文章同步助手 · 配对已完成';
        show('view-done');
      }

      function setReady(ver) {
        if (currentState === 'done') return;
        currentState = 'ready';
        var pillText = document.getElementById('pill-text');
        if (pillText && ver) pillText.textContent = '文章同步助手 v' + ver + ' · 已就绪';
        show('view-ready');
      }

      function checkExtension() {
        if (currentState === 'done') return true;
        var extVer = document.documentElement.dataset.wechatsyncExtension;
        if (extVer) {
          setReady(extVer);
          return true;
        }
        if (window.$syncer || window.$poster) {
          currentState = 'legacy';
          show('view-legacy');
          return true;
        }
        return false;
      }

      // 接收扩展 Content Script 通过 postMessage 发送的跨隔离世界安全消息
      window.addEventListener('message', function(ev) {
        if (!ev || typeof ev.data !== 'string') return;
        try {
          var msg = JSON.parse(ev.data);
          if (!msg || !msg.__wechatsyncPair) return;
          if (msg.type === 'ready') {
            setReady(msg.version);
          } else if (msg.type === 'pending') {
            var btn = document.getElementById('wechatsync-pair-approve-btn');
            if (btn) { btn.disabled = true; btn.textContent = '正在授权连接…'; }
          } else if (msg.type === 'result') {
            if (msg.success) {
              markDone();
            } else {
              var btn2 = document.getElementById('wechatsync-pair-approve-btn');
              if (btn2) { btn2.disabled = false; btn2.textContent = '重试授权连接'; }
              var err = document.getElementById('ready-error');
              if (err) { err.textContent = msg.error || '配对失败，请重试'; err.classList.remove('hidden'); }
            }
          }
        } catch (e) {}
      });

      // 轮询本地配对状态作为双重兜底（一旦后台收到 /pair/confirm 立即切完成态）
      pollTimer = setInterval(function() {
        if (document.documentElement.dataset.wechatsyncPairState === 'done') {
          markDone();
          return;
        }
        fetch('/pair/status?nonce=' + encodeURIComponent(nonce))
          .then(function(r) { return r.json(); })
          .then(function(res) { if (res && res.paired) markDone(); })
          .catch(function() {});
      }, 800);

      setTimeout(function() {
        if (!checkExtension() && currentState === 'detecting') {
          currentState = 'missing';
          show('view-missing');
        }
      }, 650);

      document.addEventListener('visibilitychange', function() {
        if (document.visibilityState === 'visible' && currentState === 'missing') {
          location.reload();
        }
      });

      var copyBtn = document.getElementById('copy-url-btn');
      if (copyBtn) {
        copyBtn.addEventListener('click', function() {
          var inp = document.getElementById('pair-url-input');
          navigator.clipboard.writeText(inp.value);
          copyBtn.textContent = '已复制 ✓';
          setTimeout(function() { copyBtn.textContent = '复制链接'; }, 1500);
        });
      }

      var legacyBtn = document.getElementById('legacy-submit-btn');
      if (legacyBtn) {
        legacyBtn.addEventListener('click', function() {
          var val = (document.getElementById('legacy-token-input').value || '').trim();
          var err = document.getElementById('legacy-error');
          if (val.length < 8) {
            err.textContent = '请输入有效的 Token';
            err.classList.remove('hidden');
            return;
          }
          legacyBtn.disabled = true;
          fetch('/pair/confirm', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ nonce: nonce, token: val, version: 'legacy' })
          }).then(function(r) { return r.json(); }).then(function(res) {
            if (res.success) {
              markDone();
            } else {
              legacyBtn.disabled = false;
              err.textContent = res.error || '保存失败';
              err.classList.remove('hidden');
            }
          }).catch(function(e) {
            legacyBtn.disabled = false;
            err.textContent = e.message;
            err.classList.remove('hidden');
          });
        });
      }
    })();
  </script>
</body>
</html>`
}

export interface BrowserPairingOptions {
  timeoutMs?: number
  openBrowser?: boolean
  onListening?: (pairUrl: string) => void
}

let activePairingPromise: Promise<{ token: string; pairUrl: string }> | null = null

/**
 * 启动本地一次性配对页（127.0.0.1），等待浏览器扩展一键授权并将 Token 写入 ~/.wechatsync/config.json
 */
export function runBrowserPairing(
  options: BrowserPairingOptions = {}
): Promise<{ token: string; pairUrl: string }> {
  if (activePairingPromise) return activePairingPromise

  const { timeoutMs = 120000, openBrowser = true, onListening } = options
  const nonce = crypto.randomBytes(24).toString('base64url')

  activePairingPromise = new Promise<{ token: string; pairUrl: string }>((resolve, reject) => {
    let settled = false
    let pairUrl = ''

    const server = http.createServer((req, res) => {
      // 仅对扩展来源或本机回环页开放 CORS，防止任意网页跨域读取 /pair 页面中的 nonce
      const reqOrigin = req.headers.origin
      if (reqOrigin && (reqOrigin.startsWith('chrome-extension://') || reqOrigin.startsWith('http://127.0.0.1:'))) {
        res.setHeader('Access-Control-Allow-Origin', reqOrigin)
        res.setHeader('Vary', 'Origin')
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
      }

      if (req.method === 'OPTIONS') {
        res.writeHead(200)
        res.end()
        return
      }

      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')

      if (req.method === 'GET' && reqUrl.pathname === '/pair') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        })
        res.end(renderPairPageHtml(nonce, pairUrl))
        return
      }

      if (req.method === 'GET' && reqUrl.pathname === '/pair/status') {
        const qNonce = reqUrl.searchParams.get('nonce')
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ paired: qNonce === nonce && settled }))
        return
      }

      if (req.method === 'POST' && reqUrl.pathname === '/pair/confirm') {
        let body = ''
        req.on('data', (chunk) => {
          body += chunk
          if (body.length > 8192) req.destroy()
        })
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body) as { nonce?: string; token?: string; version?: string }
            if (parsed.nonce !== nonce) {
              res.writeHead(403, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, error: 'Invalid pairing nonce' }))
              return
            }
            const token = (parsed.token || '').trim()
            if (token.length < 8) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false, error: 'Invalid token' }))
              return
            }

            saveLocalConfig({
              token,
              pairedAt: new Date().toISOString(),
              extensionVersion: parsed.version,
            })

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true }))

            if (!settled) {
              settled = true
              clearTimeout(timer)
              setTimeout(() => server.close(), 400)
              resolve({ token, pairUrl })
            }
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: 'Malformed JSON' }))
          }
        })
        return
      }

      res.writeHead(404)
      res.end('Not Found')
    })

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        server.close()
        reject(new Error(`浏览器配对等待超时，请在装有「文章同步助手」扩展的浏览器中打开此链接重试: ${pairUrl}`))
      }
    }, timeoutMs)

    server.on('error', (err) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(err)
      }
    })

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      pairUrl = `http://127.0.0.1:${port}/pair?nonce=${nonce}`
      onListening?.(pairUrl)
      if (openBrowser) {
        openUrlInBrowser(pairUrl)
      }
    })
  }).finally(() => {
    activePairingPromise = null
  })

  return activePairingPromise
}
