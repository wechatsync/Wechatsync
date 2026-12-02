import assert from 'node:assert/strict'
import net from 'node:net'
import os from 'node:os'
import { test } from 'node:test'
import { WebSocket } from 'ws'
import { ExtensionBridge } from '../dist/exports.js'

const TEST_PORT = 19527
const TOKEN = 'test-token-0123456789abcdef'
process.env.WECHATSYNC_TOKEN = TOKEN

function waitForOpen(ws) {
  return new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
}

function connectAuthed(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`)
  return waitForOpen(ws).then(() => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('auth timeout')), 2000)
    ws.once('message', (data) => {
      clearTimeout(timer)
      const msg = JSON.parse(data.toString())
      if (msg.result?.ok) resolve(ws)
      else reject(new Error('auth failed'))
    })
    ws.send(JSON.stringify({ id: 'auth', method: 'auth', token: TOKEN }))
  }))
}

function canConnect(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: 400 })
    const done = (value) => {
      socket.destroy()
      resolve(value)
    }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    socket.once('timeout', () => done(false))
  })
}

function lanAddress() {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address
    }
  }
  return null
}

test('status exposes primary diagnostics', async () => {
  const bridge = new ExtensionBridge(TEST_PORT, { silent: true })
  await bridge.start()

  try {
    const response = await fetch(`http://127.0.0.1:${TEST_PORT + 1}/status`)
    const status = await response.json()

    assert.equal(status.mode, 'primary')
    assert.equal(status.connected, false)
    assert.equal(status.pid, process.pid)
    assert.equal(typeof status.startedAt, 'number')
    assert.equal(typeof status.uptimeMs, 'number')
  } finally {
    bridge.stop()
  }
})

test('bridge accepts loopback clients and rejects other interfaces', async () => {
  const port = TEST_PORT + 10
  const bridge = new ExtensionBridge(port, { silent: true })
  await bridge.start()

  try {
    assert.equal(await canConnect('127.0.0.1', port), true)
    const lan = lanAddress()
    if (lan) assert.equal(await canConnect(lan, port), false)
  } finally {
    bridge.stop()
  }
})

test('websocket and http forwarding require the local token', async () => {
  const port = TEST_PORT + 12
  const bridge = new ExtensionBridge(port, { silent: true })
  await bridge.start()
  const ws = new WebSocket(`ws://127.0.0.1:${port}`)
  await waitForOpen(ws)
  ws.send(JSON.stringify({ id: 'auth', method: 'auth', token: 'wrong-token' }))

  try {
    const code = await new Promise((resolve) => ws.once('close', (closeCode) => resolve(closeCode)))
    assert.equal(code, 1008)

    const denied = await fetch(`http://127.0.0.1:${port + 1}/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'listPlatforms' }),
    })
    assert.equal(denied.status, 401)

    const authed = await fetch(`http://127.0.0.1:${port + 1}/request`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Wechatsync-Token': TOKEN,
      },
      body: JSON.stringify({ method: 'listPlatforms' }),
    })
    assert.equal(authed.status, 500)
    const body = await authed.json()
    assert.match(body.error, /Extension not connected/)
  } finally {
    bridge.stop()
  }
})

test('image upload requests use the bounded upload timeout', async () => {
  process.env.WECHATSYNC_UPLOAD_TIMEOUT = '50'
  const bridge = new ExtensionBridge(TEST_PORT + 2, { silent: true })
  await bridge.start()
  const ws = await connectAuthed(TEST_PORT + 2)

  try {
    await assert.rejects(
      bridge.request('uploadImage', { imageData: 'AA==', mimeType: 'image/png' }),
      /Request timeout: uploadImage/
    )
  } finally {
    ws.close()
    bridge.stop()
    delete process.env.WECHATSYNC_UPLOAD_TIMEOUT
  }
})

test('stopping the bridge rejects pending requests', async () => {
  const bridge = new ExtensionBridge(TEST_PORT + 4, { silent: true })
  await bridge.start()
  const ws = await connectAuthed(TEST_PORT + 4)

  const pending = bridge.request('syncArticle', { article: { title: 'test' } })
  await new Promise((resolve) => setImmediate(resolve))
  bridge.stop()
  ws.close()

  await assert.rejects(pending, /Bridge stopped before the request completed/)
})

test('rejects web page websocket origins and allows legacy extension loopback fallback', async () => {
  const port = TEST_PORT + 14
  const bridge = new ExtensionBridge(port, { silent: true })
  await bridge.start()

  try {
    // 1. 普通网页 Origin 必须在 upgrade 阶段被 403 拒绝
    const webWs = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { Origin: 'https://evil.example' },
    })
    const err = await new Promise((resolve) => webWs.once('error', resolve))
    assert.match(err.message, /403/)

    // 2. 旧版扩展（chrome-extension:// + 本机回环）无 auth 握手时 300ms 后兼容接入
    const legacyWs = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { Origin: 'chrome-extension://hchobocdmclopcbnibdnoafilagadion' },
    })
    await waitForOpen(legacyWs)
    await new Promise((resolve) => setTimeout(resolve, 360))
    assert.equal(bridge.isConnected(), true)
    legacyWs.close()
  } finally {
    bridge.stop()
  }
})
