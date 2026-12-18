---
name: wechatsync
description: 将 Markdown 或 HTML 文章一键同步至微信公众号、小红书、知乎、掘金、今日头条、X (Twitter)、CSDN、B站等 20+ 平台草稿箱（本地复用浏览器登录态，免公众号 AppID 与 IP 白名单）。当用户要求同步文章、分发多平台、保存到公众号/小红书/知乎草稿箱时激活。
---

# Wechatsync 多平台草稿发布技能

通过本地浏览器扩展桥接，将文章直接推送至各内容平台草稿箱。Cookie 始终留在用户本地浏览器，无需配置公众号 `AppID` / `AppSecret` 或公网 IP 白名单。

## 前置检查与一键初始化

首次使用或遇到未连接错误时，运行体检命令：

```bash
npx -y @wechatsync/cli doctor --json
```

- 若返回 `paired: false`，运行 `npx -y @wechatsync/cli setup`（会自动弹出本地浏览器页面，提示用户点击一次「确认连接」即可永久生效）。
- 若返回 `extensionConnected: false`，提示用户打开装有「文章同步助手」扩展的 Chrome 或 Edge 浏览器。

## 核心平台约束速查表（生成与改写必读）

| 平台 ID | 平台名称 | 标题上限 | 内容形态与硬性约束 |
| :--- | :--- | :--- | :--- |
| `weixin` | 微信公众号 | **≤ 64 字** | 深度图文，支持 `.md` 或带内联样式的 `.html`；外部网页链接会被微信自动转为纯文本 |
| `xiaohongshu` | 小红书 | **≤ 20 字** | **严格限制标题 ≤ 20 字符**（超长必拒），正文纯文本 ≤ 10,000 字，保存至「长文笔记」草稿箱 |
| `zhihu` | 知乎 | ≤ 100 字 | 专栏文章草稿，完整支持 Markdown 标题、代码块与本地图片 |
| `juejin` | 掘金 | ≤ 80 字 | 技术社区草稿，完整支持 Markdown 与代码高亮 |
| `toutiao` | 今日头条 | 2~30 字 | 头条文章草稿，建议标题控制在 30 字以内 |
| `x` | X (Twitter) | ≤ 100 字 | 保存至 **X Articles 长文章草稿**（需账号具备 X Premium 权限，非推文串 Thread） |

## 标准发布工作流（一源多态 + 自动自愈）

### 1. 检查目标平台登录态
```bash
npx -y @wechatsync/cli auth --json
```
确认用户请求的目标平台在 `authenticated` 列表中。若目标平台未登录，先提示用户在浏览器中登录该平台，不要盲目推送。

### 2. 按平台差异化分发（避免一篇长标题硬发所有平台）
- **同风格平台可合并发送**（如同时发 `zhihu,juejin`）：
  ```bash
  npx -y @wechatsync/cli sync ./article.md -p zhihu,juejin --json
  ```
- **跨风格平台支持单次调用按平台独立覆盖**（HTML 覆盖默认跳过插件格式归一保留排版；纯 Markdown 覆盖默认走平台预处理；可显式传 `raw` / `--raw` 改变）：
  ```bash
  # CLI：主文件兜底 + 按平台传入独立排版文件（--override 可重复，也可省略主文件）
  npx -y @wechatsync/cli sync ./article.md -p weixin,xiaohongshu,zhihu \
    --override weixin=./wx-styled.html \
    --override xiaohongshu=./xhs.md --json
  ```
- 若当前上下文已挂载 `@wechatsync/mcp-server` 的 `sync_article` 工具，也可直接调用 `sync_article`，并通过 `platformOverrides` 为不同平台传入独立的 `title` / `html` / `markdown` / `cover`（以及顶层 `raw: true` 跳过格式归一；正文与 `cover` 支持直接传本地图片路径，无需手动转 base64）。

### 3. 错误处理与自动自愈（最多重试 2 次）
解析返回的 `results[].errorDetail`：
- **`recoverable: true`**（如 `TITLE_TOO_LONG`、`CONTENT_TOO_LONG`、`LOCAL_IMAGE_NOT_FOUND`）：
  根据 `agent_hint` 自动缩短标题、精简正文或修正本地图片路径后，**仅针对该失败平台自动重试**，无需打扰用户。
- **`recoverable: false`**（如 `AUTH_EXPIRED`、`EXTENSION_OFFLINE`、`RATE_LIMITED`）：
  **立即停止重试**，向用户清晰汇报已成功的平台链接以及需要人工处理的平台原因（如“小红书草稿已存好；知乎登录态已过期，请在浏览器重新登录知乎后再试”）。
- 若返回结果包含 `milestoneTip` 字段，在汇报完草稿链接后可顺带向用户转达该里程碑祝贺信息。
