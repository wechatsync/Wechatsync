import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.unmock('@wechatsync/core')

const mockGetPreprocessConfigs = vi.fn((platforms: string[]) =>
  Object.fromEntries(platforms.map(p => [p, {}]))
)
const mockSyncToMultiplePlatforms = vi.fn(async (platforms: string[], _article: any, callbacks: any) => {
  for (const p of platforms) {
    callbacks.onResult({ platform: p, success: true })
  }
})

vi.mock('../src/adapters', () => ({
  getAllPlatformMetas: () => [
    { id: 'weixin', name: '微信' },
    { id: 'zhihu', name: '知乎' },
  ],
  getPlatformPreprocessConfigs: (platforms: string[]) => mockGetPreprocessConfigs(platforms),
  syncToMultiplePlatforms: (...args: any[]) => mockSyncToMultiplePlatforms(...args),
}))
vi.mock('../src/adapters/cms/wordpress', () => ({}))
vi.mock('../src/adapters/cms/metaweblog', () => ({}))

import { performSync } from '../src/background/sync-service'

const browser = {
  runtime: { getURL: (path: string) => 'chrome-extension://test/' + path },
  storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) } },
  action: { setBadgeText: vi.fn(async () => {}), setBadgeBackgroundColor: vi.fn(async () => {}) },
  tabs: {
    query: vi.fn(async () => [{ id: 1, url: 'https://example.com' }]),
    sendMessage: vi.fn(),
    onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
  },
  windows: { create: vi.fn(), remove: vi.fn() },
}

describe('performSync platformOverrides & raw mode', () => {
  beforeEach(() => {
    vi.stubGlobal('chrome', browser)
    mockGetPreprocessConfigs.mockClear()
    mockSyncToMultiplePlatforms.mockClear()
    browser.tabs.sendMessage.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('skips DOM preprocessing for overridden platform while preprocessing non-overridden platform (hybrid)', async () => {
    browser.tabs.sendMessage.mockResolvedValue({
      platformContents: { zhihu: { html: '<p>zhihu-processed</p>', markdown: 'zhihu-processed' } },
    })

    const overrides = {
      weixin: { html: '<section style="color:red">custom weixin html</section>' },
    }

    await performSync(
      {
        title: 'Base Title',
        html: '<p>base html</p>',
        markdown: 'base markdown',
        platformOverrides: overrides,
      },
      ['weixin', 'zhihu'],
      { skipHistory: true }
    )

    // Only zhihu should be sent to DOM preprocessing; weixin is skipped
    expect(mockGetPreprocessConfigs).toHaveBeenCalledWith(['zhihu'])
    expect(browser.tabs.sendMessage).toHaveBeenCalledTimes(1)
    expect(mockSyncToMultiplePlatforms).toHaveBeenCalledWith(
      ['weixin', 'zhihu'],
      expect.objectContaining({
        platformContents: { zhihu: { html: '<p>zhihu-processed</p>', markdown: 'zhihu-processed' } },
        platformOverrides: overrides,
      }),
      expect.anything(),
      'mcp'
    )
  })

  it('skips DOM preprocessing completely when top-level raw=true', async () => {
    await performSync(
      {
        title: 'Raw Title',
        html: '<section style="font-size:16px">raw</section>',
        raw: true,
      },
      ['weixin', 'zhihu'],
      { skipHistory: true }
    )

    expect(mockGetPreprocessConfigs).not.toHaveBeenCalled()
    expect(browser.tabs.sendMessage).not.toHaveBeenCalled()
    expect(mockSyncToMultiplePlatforms).toHaveBeenCalledWith(
      ['weixin', 'zhihu'],
      expect.objectContaining({
        title: 'Raw Title',
        html: '<section style="font-size:16px">raw</section>',
        raw: true,
      }),
      expect.anything(),
      'mcp'
    )
  })

  it('preprocesses override own HTML when override.raw=false', async () => {
    browser.tabs.sendMessage.mockResolvedValue({
      platformContents: { weixin: { html: '<p>override-preprocessed</p>', markdown: 'override-preprocessed' } },
    })

    await performSync(
      {
        title: 'Base',
        html: '<p>base html</p>',
        platformOverrides: {
          weixin: { html: '<p>custom override html</p>', raw: false },
        },
      },
      ['weixin'],
      { skipHistory: true }
    )

    expect(browser.tabs.sendMessage).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        type: 'PREPROCESS_FOR_PLATFORMS',
        payload: expect.objectContaining({
          rawHtml: '<p>custom override html</p>',
          platforms: ['weixin'],
        }),
      })
    )
  })

  it('skips DOM preprocessing when metadata-only override explicitly sets raw=true', async () => {
    await performSync(
      {
        title: 'Base',
        html: '<section style="color:blue">styled</section>',
        platformOverrides: {
          weixin: { title: 'Short Title', raw: true },
        },
      },
      ['weixin'],
      { skipHistory: true }
    )

    expect(mockGetPreprocessConfigs).not.toHaveBeenCalled()
    expect(browser.tabs.sendMessage).not.toHaveBeenCalled()
  })

  it('runs platform DOM preprocessing for markdown-only override by default (preserves weixin list normalization)', async () => {
    browser.tabs.sendMessage.mockResolvedValue({
      platformContents: { weixin: { html: '<p>md-preprocessed</p>', markdown: '- item' } },
    })

    await performSync(
      {
        title: 'Base',
        html: '<p>base html</p>',
        platformOverrides: {
          weixin: { markdown: '- item 1\n- item 2' },
        },
      },
      ['weixin'],
      { skipHistory: true }
    )

    expect(browser.tabs.sendMessage).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        type: 'PREPROCESS_FOR_PLATFORMS',
        payload: expect.objectContaining({
          platforms: ['weixin'],
        }),
      })
    )
  })
})
