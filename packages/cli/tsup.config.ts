import { defineConfig } from 'tsup'
import fs from 'fs'
import path from 'path'

export default defineConfig([
  {
    entry: ['src/index.ts'],
    format: ['cjs'],
    dts: true,
    clean: true,
    shims: true,
    banner: {
      js: '#!/usr/bin/env node',
    },
    // 把 mcp-server 的代码打包进来，不作为外部依赖
    noExternal: ['@wechatsync/mcp-server'],
    async onSuccess() {
      const rootSkill = path.resolve(__dirname, '../../SKILL.md')
      const distSkill = path.resolve(__dirname, 'dist/SKILL.md')
      if (fs.existsSync(rootSkill)) {
        fs.mkdirSync(path.dirname(distSkill), { recursive: true })
        fs.copyFileSync(rootSkill, distSkill)
      }
    },
  },
  // 面向无 npm 环境普通用户的零依赖单文件版本（供官网 /skill/wechatsync.cjs 静态托管）
  {
    entry: { 'wechatsync-standalone': 'src/index.ts' },
    format: ['cjs'],
    platform: 'node',
    target: 'node18',
    minify: true,
    shims: true,
    banner: {
      js: '#!/usr/bin/env node',
    },
    noExternal: [/.*/],
  },
])
