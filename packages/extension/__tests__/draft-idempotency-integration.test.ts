import { describe, expect, it, vi } from 'vitest'

vi.unmock('@wechatsync/core')
import { adapterRegistry, type PlatformAdapter, type Article, type SyncResult } from '@wechatsync/core'
import { syncToPlatform } from '../src/adapters/index.ts'

describe('shared extension sync route', () => {
  it('calls the Zhihu adapter exactly once for identical consecutive drafts', async () => {
    const checkAuth = vi.fn(async () => ({ isAuthenticated: true, userId: 'offline-test-account' }))
    const publish = vi.fn(async (): Promise<SyncResult> => ({
      platform: 'zhihu', success: true, draftOnly: true, postId: '1234567890123456789', timestamp: 1,
    }))
    const fake = { checkAuth, publish } as unknown as PlatformAdapter
    const lookup = vi.spyOn(adapterRegistry, 'get').mockResolvedValue(fake)
    try {
      const article: Article = { title: 'Offline integration fixture', markdown: 'body', html: '<p>body</p>' }
      const first = await syncToPlatform('zhihu', article)
      const second = await syncToPlatform('zhihu', article)
      expect(first).toMatchObject({ success: true, postId: '1234567890123456789' })
      expect(second).toMatchObject({ success: true, postId: first.postId, message: expect.stringContaining('DRAFT_SKIPPED') })
      expect(publish).toHaveBeenCalledTimes(1)
      expect(publish).toHaveBeenCalledWith(article, expect.objectContaining({ draftOnly: true }))
      expect(checkAuth).toHaveBeenCalledTimes(2)
    } finally {
      lookup.mockRestore()
    }
  })
})
