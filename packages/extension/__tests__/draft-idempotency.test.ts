import { describe, expect, it, vi } from 'vitest'
import type { Article, SyncResult } from '@wechatsync/core'
import { guardDraftCreation, manageDraftRecord } from '../src/lib/draft-idempotency.ts'

const article: Article = { title: 'Test', markdown: 'test', html: '<p>test</p>' }
const auth = (userId = 'synthetic-account') => async () => ({ isAuthenticated: true, userId })
const result = (postId = '123'): SyncResult => ({ platform: 'zhihu', success: true, draftOnly: true, postId, timestamp: 1, postUrl: 'https://example.invalid/?token=synthetic-secret' })
function fixture() {
  const data: Record<string, unknown> = {}
  const store = {
    get: vi.fn(async (key: string) => ({ [key]: data[key] })),
    set: vi.fn(async (value: Record<string, unknown>) => { Object.assign(data, value) }),
  }
  return { data, store }
}

describe('draft creation idempotency', () => {
  it('creates once and skips a later identical request with same ID', async () => {
    const { store, data } = fixture()
    const publish = vi.fn(async () => result())
    expect(await guardDraftCreation('zhihu', article, auth(), publish, store)).toMatchObject({ postId: '123' })
    expect(await guardDraftCreation('zhihu', article, auth(), publish, store)).toMatchObject({ postId: '123', message: expect.stringContaining('DRAFT_SKIPPED') })
    expect(publish).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(data)).not.toMatch(/synthetic-secret|synthetic-account|example.invalid|<p>test/)
  })
  it('serializes concurrent calls', async () => {
    const { store } = fixture()
    const publish = vi.fn(async () => result())
    await Promise.all(Array.from({ length: 5 }, () => guardDraftCreation('zhihu', article, auth(), publish, store)))
    expect(publish).toHaveBeenCalledTimes(1)
  })
  it('blocks changed body for existing title instead of creating a second draft', async () => {
    const { store } = fixture()
    const publish = vi.fn(async () => result())
    await guardDraftCreation('zhihu', article, auth(), publish, store)
    expect(await guardDraftCreation('zhihu', { ...article, markdown: 'edited' }, auth(), publish, store)).toMatchObject({ success: false, error: expect.stringContaining('DRAFT_REVISION_BLOCKED') })
    expect(publish).toHaveBeenCalledTimes(1)
  })
  it('isolates accounts and article identities', async () => {
    const { store } = fixture()
    const publish = vi.fn(async () => result())
    await guardDraftCreation('zhihu', article, auth('a'), publish, store)
    await guardDraftCreation('zhihu', article, auth('b'), publish, store)
    await guardDraftCreation('zhihu', { ...article, title: 'Different' }, auth('a'), publish, store)
    expect(publish).toHaveBeenCalledTimes(3)
  })
  it('blocks ambiguous timeout and subsequent replay', async () => {
    const { store } = fixture()
    const publish = vi.fn(async () => { throw Error('network timeout') })
    for (let i = 0; i < 2; i++)
      expect(await guardDraftCreation('zhihu', article, auth(), publish, store)).toMatchObject({ success: false, error: expect.stringContaining('DRAFT_OUTCOME_UNKNOWN') })
    expect(publish).toHaveBeenCalledTimes(1)
  })
  it('blocks absent ID from failed result and retries', async () => {
    const { store } = fixture()
    const publish = vi.fn(async (): Promise<SyncResult> => ({ platform: 'zhihu', success: false, timestamp: 1 }))
    for (let i = 0; i < 2; i++)
      expect(await guardDraftCreation('zhihu', article, auth(), publish, store)).toMatchObject({ success: false, error: expect.stringContaining('DRAFT_OUTCOME_UNKNOWN') })
    expect(publish).toHaveBeenCalledTimes(1)
  })
  it('fails closed when stable account identity is missing', async () => {
    const { store } = fixture()
    const publish = vi.fn(async () => result())
    expect(await guardDraftCreation('zhihu', article, async () => ({ isAuthenticated: true }), publish, store)).toMatchObject({ success: false })
    expect(publish).not.toHaveBeenCalled()
  })
  it('fails closed if the durable pending marker cannot be saved', async () => {
    const { store } = fixture()
    store.set.mockRejectedValueOnce(new Error('quota'))
    const publish = vi.fn(async () => result())
    expect(await guardDraftCreation('zhihu', article, auth(), publish, store)).toMatchObject({ success: false })
    expect(publish).not.toHaveBeenCalled()
  })
  it('does not create if completed marker cannot be saved after remote creation', async () => {
    const { store } = fixture()
    const publish = vi.fn(async () => { store.set.mockRejectedValueOnce(new Error('quota')); return result() })
    expect(await guardDraftCreation('zhihu', article, auth(), publish, store)).toMatchObject({ success: false })
    expect(await guardDraftCreation('zhihu', article, auth(), publish, store)).toMatchObject({ success: false, error: expect.stringContaining('DRAFT_OUTCOME_UNKNOWN') })
    expect(publish).toHaveBeenCalledTimes(1)
  })
  it('preserves only the numeric upstream error code across safe refusal and replay', async () => {
    const { store, data } = fixture()
    const publish = vi.fn(async (): Promise<SyncResult> => ({
      platform: 'weixin', success: false, timestamp: 1,
      platformErrorCode: 200004, error: 'private detail token=synthetic-secret',
    }))
    for (let i = 0; i < 2; i++) {
      const response = await guardDraftCreation('weixin', article, auth(), publish, store)
      expect(response).toMatchObject({ success: false, platformErrorCode: 200004, error: expect.stringContaining('DRAFT_OUTCOME_UNKNOWN') })
      expect(JSON.stringify(response)).not.toContain('synthetic-secret')
    }
    expect(publish).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(data)).not.toContain('synthetic-secret')
  })
  it('normalizes a safe numeric receipt but rejects an unsafe numeric receipt', async () => {
    const { store } = fixture()
    const numeric = vi.fn(async () => ({ ...result(), postId: 1234567 }) as unknown as SyncResult)
    expect(await guardDraftCreation('weixin', article, auth(), numeric, store)).toMatchObject({ success: true, postId: '1234567' })
    expect(await guardDraftCreation('weixin', article, auth(), numeric, store)).toMatchObject({ success: true, postId: '1234567', message: expect.stringContaining('DRAFT_SKIPPED') })
    expect(numeric).toHaveBeenCalledTimes(1)
    const unsafe = vi.fn(async () => ({ ...result(), postId: Number.MAX_SAFE_INTEGER + 1 }) as unknown as SyncResult)
    expect(await guardDraftCreation('weixin', { ...article, title: 'unsafe' }, auth(), unsafe, store)).toMatchObject({ success: false, error: expect.stringContaining('DRAFT_OUTCOME_UNKNOWN') })
  })
  it('reconciles a manually verified unknown draft without another create; refuses wrong hash or account', async () => {
    const { store } = fixture()
    const publish = vi.fn(async () => { throw Error('lost reply after creation') })
    await guardDraftCreation('weixin', article, auth(), publish, store)
    const record = await manageDraftRecord('weixin', article.title, auth(), undefined, store)
    expect(record).toMatchObject({ success: true, state: 'unknown' })
    const confirmation = { recordKey: String(record.recordKey), expectedHash: String(record.hash), draftId: '22334455', confirmedByUser: true as const }
    expect(await manageDraftRecord('weixin', article.title, auth('different'), confirmation, store)).toMatchObject({ success: false })
    expect(await manageDraftRecord('weixin', article.title, auth(), { ...confirmation, expectedHash: 'wrong' }, store)).toMatchObject({ success: false })
    expect(await manageDraftRecord('weixin', article.title, auth(), confirmation, store)).toMatchObject({ success: true, state: 'confirmed', postId: '22334455' })
    expect(await guardDraftCreation('weixin', article, auth(), publish, store)).toMatchObject({ success: true, postId: '22334455', message: expect.stringContaining('DRAFT_SKIPPED') })
    expect(await manageDraftRecord('weixin', article.title, auth(), { ...confirmation, draftId: '999' }, store)).toMatchObject({ success: false })
    expect(publish).toHaveBeenCalledTimes(1)
  })

})
