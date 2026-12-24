import type { Article, AuthResult, SyncResult } from '@wechatsync/core'

type RecordState = { hash: string; state: 'pending' | 'confirmed' | 'unknown'; postId?: string; platformErrorCode?: number; updatedAt: number }
type Store = { get(key: string): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void> }
const locks = new Map<string, Promise<unknown>>()

async function digest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value))
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    b => b.toString(16).padStart(2, '0')).join('')
}

function safePlatformCode(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && Math.abs(value) < 1000000 ? value : undefined
}

function failure(platform: string, error: string, platformErrorCode?: number): SyncResult {
  return { platform, success: false, error, ...(platformErrorCode !== undefined ? { platformErrorCode } : {}), timestamp: Date.now() }
}


// Convert identifiers only when their exact decimal representation is known.
// Do not turn a rounded IEEE-754 number into an apparently valid remote ID.
function normalizeDraftId(value: unknown): string | undefined {
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) return value
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
  return undefined
}

async function withPlatformLock<T>(platform: string, run: () => Promise<T>): Promise<T> {
  const next = (locks.get(platform) ?? Promise.resolve()).then(run, run)
  locks.set(platform, next)
  try {
    return await next
  } finally {
    if (locks.get(platform) === next) locks.delete(platform)
  }
}

// Read or reconcile only the local ledger entry for the currently authenticated
// account and exact title. This never contacts a remote mutation endpoint.
// A human must confirm the draft identifier in the platform's draft box.
export async function manageDraftRecord(
  platform: string,
  title: string,
  authenticate: () => Promise<AuthResult>,
  reconciliation?: { recordKey: string; expectedHash: string; draftId: string; confirmedByUser: true },
  store: Store = chrome.storage.local,
): Promise<Record<string, unknown>> {
  return withPlatformLock(platform, async () => {
    if (!['zhihu', 'weixin', 'csdn', 'juejin'].includes(platform) || typeof title !== 'string' || !title.trim() || title.length > 200)
      return { success: false, error: 'DRAFT_RECORD_INVALID_SCOPE' }
    const auth = await authenticate()
    if (!auth.isAuthenticated || !auth.userId) return { success: false, error: 'DRAFT_ACCOUNT_UNVERIFIED' }
    const key = 'draft-idempotency:v1:' + await digest([platform, auth.userId, ['title', title.normalize('NFC').trim()]])
    const previous = (await store.get(key))[key] as RecordState | undefined
    if (!previous || !['pending', 'unknown', 'confirmed'].includes(previous.state) || !/^[a-f0-9]{64}$/.test(previous.hash))
      return { success: false, error: 'DRAFT_RECORD_NOT_FOUND' }
    const safeRecord = { recordKey: key, hash: previous.hash, state: previous.state,
      postId: normalizeDraftId(previous.postId), updatedAt: previous.updatedAt, platformErrorCode: safePlatformCode(previous.platformErrorCode) }
    if (!reconciliation) return { success: true, ...safeRecord }
    const id = normalizeDraftId(reconciliation.draftId)
    if (reconciliation.confirmedByUser !== true || !id || reconciliation.recordKey !== key ||
        reconciliation.expectedHash !== previous.hash || !['pending', 'unknown'].includes(previous.state))
      return { success: false, error: 'DRAFT_RECONCILIATION_REFUSED' }
    await store.set({ [key]: { hash: previous.hash, state: 'confirmed', postId: id, updatedAt: Date.now() } })
    return { success: true, state: 'confirmed', postId: id, hash: previous.hash, message: 'DRAFT_RECONCILED: manually confirmed remote draft; no remote write' }
  })
}
// First slice: conservative draft creation gate. A pending record is a durable
// write-ahead marker: never retry an unknown remote outcome automatically.
export async function guardDraftCreation(
  platform: string,
  article: Article,
  authenticate: () => Promise<AuthResult>,
  publish: () => Promise<SyncResult>,
  store: Store = chrome.storage.local,
): Promise<SyncResult> {
  const run = async (): Promise<SyncResult> => {
    try {
      const auth = await authenticate()
      if (!auth.isAuthenticated || !auth.userId)
        return failure(platform, 'DRAFT_ACCOUNT_UNVERIFIED: cannot establish account identity; no draft created')
      // A source URL (when present) is stable across title edits. Otherwise,
      // conservative title scope prevents a second creation on body edits.
      const identity = article.source?.url
        ? ['source', article.source.url]
        : ['title', article.title.normalize('NFC').trim()]
      const key = 'draft-idempotency:v1:' + await digest([platform, auth.userId, identity])
      const hash = await digest([article.title, article.markdown, article.html ?? '', article.cover ?? '',
        article.summary ?? '', article.tags ?? [], article.category ?? ''])
      const raw = (await store.get(key))[key]
      if (raw !== undefined) {
        const previous = raw as RecordState
        if (previous?.state !== 'confirmed' || typeof previous.postId !== 'string')
          return failure(platform, 'DRAFT_OUTCOME_UNKNOWN: reconcile remote draft before retrying', safePlatformCode(previous?.platformErrorCode))
        if (previous.hash !== hash)
          return failure(platform, 'DRAFT_REVISION_BLOCKED: existing draft recorded; update or reconcile it, never create another')
        return {
          platform, success: true, draftOnly: true, postId: previous.postId,
          message: 'DRAFT_SKIPPED: same content recorded locally; remote existence not revalidated',
          timestamp: Date.now(),
        }
      }
      const persist = (state: RecordState['state'], postId?: string, platformErrorCode?: number) =>
        store.set({ [key]: { hash, state, ...(postId ? { postId } : {}), ...(platformErrorCode !== undefined ? { platformErrorCode } : {}), updatedAt: Date.now() } })
      await persist('pending')
      let result: SyncResult
      try {
        result = await publish()
      } catch {
        await persist('unknown').catch(() => {})
        return failure(platform, 'DRAFT_OUTCOME_UNKNOWN: remote result uncertain; reconcile before retrying')
      }
      const safeId = normalizeDraftId(result.postId)
      if (!result.success || result.draftOnly !== true || !safeId) {
        const platformErrorCode = safePlatformCode(result.platformErrorCode)
        await persist('unknown', undefined, platformErrorCode).catch(() => {})
        return failure(platform, 'DRAFT_OUTCOME_UNKNOWN: no confirmed draft ID; reconcile before retrying', platformErrorCode)
      }
      await persist('confirmed', safeId)
      // No URL, body, account identifiers, token or failure response in ledger.
      if (platform === 'weixin') {
        // The upstream editor URL embeds a session token. Return the safe ID only.
        const { postUrl: _secretBearingUrl, ...safeResult } = result
        return { ...safeResult, postId: safeId, message: 'DRAFT_CREATED: edit via the WeChat draft box using the draft ID' }
      }
      return { ...result, postId: safeId }
    } catch {
      return failure(platform, 'DRAFT_GUARD_FAILED: no safe continuation; inspect persisted state before retrying')
    }
  }
  return withPlatformLock(platform, run)
}
