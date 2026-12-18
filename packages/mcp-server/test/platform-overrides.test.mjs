import test from 'node:test'
import assert from 'node:assert/strict'
import { splitPlatformsByPreflight, checkExtensionSupportsOverrides } from '../dist/exports.js'

test('splitPlatformsByPreflight validates per-platform override title instead of top-level title', () => {
  const longTitle = '这是一个超过二十个字的长标题用于测试小红书规则校验是否生效'
  const { validPlatforms, rejectedResults } = splitPlatformsByPreflight(
    ['weixin', 'xiaohongshu'],
    {
      title: longTitle,
      platformOverrides: {
        xiaohongshu: { title: '20字以内短标题', markdown: '小红书正文' },
      },
    }
  )

  assert.deepEqual(validPlatforms, ['weixin', 'xiaohongshu'])
  assert.equal(rejectedResults.length, 0)
})

test('splitPlatformsByPreflight still rejects xiaohongshu when override title exceeds 20 chars', () => {
  const { validPlatforms, rejectedResults } = splitPlatformsByPreflight(
    ['weixin', 'xiaohongshu'],
    {
      title: '短标题',
      platformOverrides: {
        xiaohongshu: { title: '小红书专属覆盖标题但是不小心写了超过二十个字的长度' },
      },
    }
  )

  assert.deepEqual(validPlatforms, ['weixin'])
  assert.equal(rejectedResults.length, 1)
  assert.equal(rejectedResults[0].platform, 'xiaohongshu')
  assert.equal(rejectedResults[0].errorDetail?.code, 'TITLE_TOO_LONG')
})

test('splitPlatformsByPreflight ignores Object.prototype keys like constructor', () => {
  const { validPlatforms, rejectedResults } = splitPlatformsByPreflight(
    ['constructor', 'weixin'],
    {
      title: 'Normal Title',
      platformOverrides: {},
    }
  )

  assert.deepEqual(validPlatforms, ['constructor', 'weixin'])
  assert.equal(rejectedResults.length, 0)
})

test('checkExtensionSupportsOverrides relies solely on capabilities and treats ping failure as recoverable offline', () => {
  const pingFailed = checkExtensionSupportsOverrides(null)
  assert.equal(pingFailed.supported, false)
  assert.equal(pingFailed.errorDetail?.code, 'EXTENSION_OFFLINE')
  assert.equal(pingFailed.errorDetail?.recoverable, true)

  const oldExt = checkExtensionSupportsOverrides({ version: '2.0.12' })
  assert.equal(oldExt.supported, false)
  assert.equal(oldExt.errorDetail?.code, 'EXTENSION_OUTDATED')
  assert.equal(oldExt.errorDetail?.recoverable, false)

  const capExt = checkExtensionSupportsOverrides({ version: '2.0.11', capabilities: ['platformOverrides', 'raw'] })
  assert.equal(capExt.supported, true)
})
