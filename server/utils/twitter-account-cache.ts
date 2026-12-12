import type { NewsItem, SourceAccountStatus } from "@shared/types"
import { ManualRefreshCooldown } from "@shared/consts"
import { fixedXAccounts, limitXPosts, xPostHandle } from "@shared/twitter"
import type { CacheInfo } from "../types"
import { SourceUnavailableError, sourceFailure } from "./source-failure"
import { SourceRetryBaseDelay, SourceRetryMaxDelay, parseSourceRetryState, safeSourceIssues } from "./source-retry"
import type { SourceRetryState } from "./source-retry"
import { XRateLimitError, resetXLimits } from "./twitter-rate-limit"

export type CachedXHandle = SourceAccountStatus["handle"]
export type XAccountStatus = SourceAccountStatus
interface AccountContent {
  items: NewsItem[]
  updated: number
}
export interface XAccountStore {
  get: (key: string) => Promise<AccountContent | undefined>
  set: (key: string, items: NewsItem[], accountStatus?: undefined, updated?: number) => Promise<unknown>
  getRetry?: (key: string) => Promise<SourceRetryState | undefined>
  setRetry?: (key: string, state: SourceRetryState, asOf?: number) => Promise<unknown>
  clearRetry?: (key: string, asOf?: number) => Promise<unknown>
}
export interface XAccountFetchResult {
  items: NewsItem[]
  issues?: string[]
  nextRetryAt?: number
}
interface AccountResult {
  items: NewsItem[]
  status: XAccountStatus
}
interface AccountMemory {
  content?: AccountContent
  contentPersisted?: boolean
  retry?: SourceRetryState
  retryPersisted?: boolean
  retryKey?: string
}

const interval = 30 * 60_000
const retention = 7 * 24 * 60 * 60_000
// Only the fixed handles can occupy these maps. Bound retained content too.
const memory = new Map<CachedXHandle, AccountMemory>()
const pending = new Map<CachedXHandle, Promise<AccountResult>>()
export const xAccountCacheKey = (handle: CachedXHandle) => `twitter-account:${handle}`
export const xCitationRetryKey = (handle: CachedXHandle) => `twitter-citations:${handle}`

export function validXAccountContent(value: AccountContent | undefined, handle: CachedXHandle, now: number): AccountContent | undefined {
  if (!value || !Number.isFinite(value.updated) || value.updated < now - retention || value.updated > now + 60_000 || !Array.isArray(value.items)) return
  const items = value.items.filter(item => xPostHandle(item?.url) === handle
    && typeof item.title === "string" && Boolean(item.title.trim())).slice(0, 15)
  if (!items.length || JSON.stringify(items).length > 64 * 1024) return
  return { updated: value.updated, items }
}

export function retainXAccounts(cache: CacheInfo, now = Date.now()): CacheInfo | undefined {
  if (cache.updated < now - retention || cache.updated > now + 60_000) return
  const items: NewsItem[] = []
  const accountStatus: SourceAccountStatus[] = []
  for (const { handle } of fixedXAccounts) {
    const state = cache.accountStatus?.find(entry => entry.handle === handle)
    const updated = state?.updatedTime ?? (state && state.status !== "success" ? Number.NaN : cache.updated)
    const content = validXAccountContent({ items: cache.items, updated }, handle, now)
    items.push(...(content?.items ?? []))
    accountStatus.push({
      handle,
      status: content ? state?.status === "unavailable" ? "stale" : state?.status ?? "success" : "unavailable",
      ...(content ? { updatedTime: content.updated } : {}),
      ...(state?.nextRetryAt === undefined ? {} : { nextRetryAt: state.nextRetryAt }),
      issues: state?.issues ?? [],
    })
  }
  const retained = new Set(items.map(item => item.url))
  return items.length ? { ...cache, items: limitXPosts(cache.items.filter(item => retained.has(item.url))), accountStatus } : undefined
}

export function resetXAccountMemory() {
  resetXLimits()
  memory.clear()
  pending.clear()
}

function mergeAccountItems(fresh: NewsItem[], previous: NewsItem[]) {
  const seen = new Set<string>()
  return [...fresh, ...previous].filter((item) => {
    if (seen.has(item.url)) return false
    seen.add(item.url)
    return true
  }).sort((a, b) => Number(b.pubDate ?? 0) - Number(a.pubDate ?? 0)).slice(0, 15)
}

export async function loadXAccount(
  handle: CachedXHandle,
  store: XAccountStore | undefined,
  fetchPosts: () => Promise<XAccountFetchResult>,
  force = false,
  loadLegacyContent?: () => Promise<AccountContent | undefined>,
  minimumInterval = interval,
  retryKey = xAccountCacheKey(handle),
): Promise<AccountResult> {
  const inFlight = pending.get(handle)
  if (inFlight) return inFlight
  const task = load()
  pending.set(handle, task)
  try {
    return await task
  } finally {
    if (pending.get(handle) === task) pending.delete(handle)
  }

  async function load(): Promise<AccountResult> {
    const key = xAccountCacheKey(handle)
    const now = Date.now()
    const state = memory.get(handle) ?? {}
    memory.set(handle, state)
    // Profile and published-link retries share content but have separate clocks.
    if (state.retryKey !== retryKey) {
      state.retryKey = retryKey
      state.retry = undefined
      state.retryPersisted = false
    }
    let content = validXAccountContent(state.content, handle, now)
    try {
      const persisted = validXAccountContent(await store?.get(key), handle, now)
      if (persisted && (!content || persisted.updated > content.updated || (persisted.updated === content.updated && state.contentPersisted))) {
        content = persisted
        state.contentPersisted = true
      }
    } catch { /* Retain valid instance content during storage failures. */ }
    state.content = content
    if (!content && loadLegacyContent) {
      try {
        content = validXAccountContent(await loadLegacyContent(), handle, now)
        if (content) await persistContent()
      } catch { /* Missing legacy content must not prevent a fresh account fetch. */ }
    }
    let retry = state.retry
    if (store?.getRetry) {
      try {
        const persisted = parseSourceRetryState(await store.getRetry(retryKey))
        if (persisted && (!retry || persisted.lastAttemptAt >= retry.lastAttemptAt)) {
          retry = persisted
          state.retryPersisted = true
        } else if (!persisted && state.retryPersisted) {
          retry = undefined
          state.retryPersisted = false
        }
      } catch { /* Retain instance cooldown while persistence is unavailable. */ }
    }
    // A successful content write can outlive a failed deletion of an older retry.
    if (content && retry && content.updated > retry.lastAttemptAt && now >= retry.nextRetryAt) retry = undefined
    state.retry = retry
    if (retry && now < retry.nextRetryAt) return result(retry)
    if (!retry && content && now - content.updated < (force ? ManualRefreshCooldown : minimumInterval)) return result()

    try {
      const fetched = await fetchPosts()
      const fresh = validXAccountContent({ items: fetched.items, updated: now }, handle, Date.now())
      if (!fresh) throw new SourceUnavailableError([sourceFailure(`x-${handle.toLowerCase()}`)])
      const issues = safeSourceIssues(fetched.issues)
      // A link can rotate off a front page while it is still newer than other
      // citations. Preserve recent verified posts without extending their dates.
      if (retryKey === xCitationRetryKey(handle) && content && !issues.length) {
        fresh.items = mergeAccountItems(fresh.items, content.items.filter(item => Number(item.pubDate) >= now - retention))
      }
      content = issues.length && content
        ? { items: mergeAccountItems(fresh.items, content.items), updated: content.updated }
        : fresh
      await persistContent()
      if (issues.length) return await failed(issues, fetched.nextRetryAt)
      state.retry = undefined
      state.retryPersisted = false
      try {
        await store?.clearRetry?.(retryKey, now)
      } catch { /* Newer content suppresses a stale persisted retry. */ }
      return result()
    } catch (error) {
      if (error instanceof XRateLimitError) return failed(error.issues, error.nextRetryAt)
      return failed(error instanceof SourceUnavailableError ? error.issues : [sourceFailure(`x-${handle.toLowerCase()}`, error)])
    }

    async function persistContent() {
      state.content = content
      state.contentPersisted = false
      try {
        if (store && content) {
          await store.set(key, content.items, undefined, content.updated)
          state.contentPersisted = true
        }
      } catch { /* The bounded local copy retains its original collection time. */ }
    }

    function result(failure?: SourceRetryState): AccountResult {
      return {
        items: content?.items ?? [],
        status: {
          handle,
          status: failure ? content ? "stale" : "unavailable" : "success",
          ...(content ? { updatedTime: content.updated } : {}),
          ...(failure ? { nextRetryAt: failure.nextRetryAt } : {}),
          issues: failure?.issues ?? [],
        },
      }
    }

    async function failed(issues: string[], minimumRetryAt = 0): Promise<AccountResult> {
      const failures = Math.min(6, (retry?.failures ?? 0) + 1)
      const lastAttemptAt = Date.now()
      const failure: SourceRetryState = {
        failures,
        lastAttemptAt,
        nextRetryAt: Math.max(minimumRetryAt, lastAttemptAt + Math.min(SourceRetryMaxDelay, SourceRetryBaseDelay * 2 ** (failures - 1))),
        issues: safeSourceIssues(issues),
      }
      state.retry = failure
      state.retryPersisted = false
      try {
        if (store?.setRetry) {
          await store.setRetry(retryKey, failure, now)
          state.retryPersisted = true
        }
      } catch { /* Keep local failure protection when storage is unavailable. */ }
      return result(failure)
    }
  }
}
