import type { NewsItem, SourceAccountStatus } from "@shared/types"
import { CachedTranslationRepairInterval, ManualRefreshCooldown } from "@shared/consts"
import { fixedXAccounts, xPostHandle } from "@shared/twitter"
import type { CacheInfo, CacheRow } from "../types"
import { parseAccountStatus } from "../utils/account-status"
import { parseSourceRetryState } from "../utils/source-retry"
import type { SourceRetryState } from "../utils/source-retry"
import { retainXAccounts, validXAccountContent, xAccountCacheKey, xCitationRetryKey } from "../utils/twitter-account-cache"
import { xLimitKeys } from "../utils/twitter-rate-limit"

interface BoundQuery {
  first: <T>() => Promise<T | null>
  run: () => Promise<{ meta: { changes: number } }>
}

interface XDatabase {
  prepare: (sql: string) => { bind: (...params: (string | number)[]) => BoundQuery }
}

const sharedKeys = new Set([
  "twitter",
  "translation-result:twitter",
  "translation-repair:twitter",
  ...fixedXAccounts.flatMap(({ handle }) => [xAccountCacheKey(handle), xCitationRetryKey(handle)]),
  ...Object.values(xLimitKeys),
])

function decodeRow(row: CacheRow): CacheInfo {
  const data = JSON.parse(row.data)
  const items = Array.isArray(data) ? data : data.items
  if (!Array.isArray(items)) throw new Error("Invalid X cache data")
  return { id: row.id, updated: row.updated, items, accountStatus: parseAccountStatus(data.accountStatus) }
}

/** Only the fixed X accounts and their collection/translation metadata share D1. */
export class SharedXCache {
  constructor(private db: XDatabase) {}

  private async claim(key: string, now: number, interval: number) {
    // Only one region starts the operation within its cooldown. Crashes expire automatically.
    const result = await this.db.prepare(`
      INSERT INTO cache (id, updated, data) VALUES (?, ?, '[]')
      ON CONFLICT(id) DO UPDATE SET updated=excluded.updated
      WHERE cache.updated <= ?
    `).bind(key, now, now - interval).run()
    return result.meta.changes === 1
  }

  tryStartCollection(now: number) {
    return this.claim("lease:twitter", now, ManualRefreshCooldown)
  }

  tryStartTranslation(now: number) {
    return this.claim("translation-repair:twitter", now, CachedTranslationRepairInterval)
  }

  handles(key: string) {
    return sharedKeys.has(key)
  }

  private async row(key: string) {
    return this.db.prepare("SELECT id, updated, data FROM cache WHERE id = ?").bind(key).first<CacheRow>()
  }

  private async upsert(key: string, updated: number, json: string) {
    const result = await this.db.prepare(`
      INSERT INTO cache (id, updated, data) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET updated=excluded.updated, data=excluded.data
      WHERE excluded.updated >= cache.updated
    `).bind(key, updated, json).run()
    return result.meta.changes > 0
  }

  async get(key: string): Promise<CacheInfo | undefined> {
    if (key !== "twitter") {
      const row = await this.row(key)
      return row ? decodeRow(row) : undefined
    }
    // One primary read serves both the homepage and individual X requests.
    const row = await this.db.prepare(`
      SELECT c.id, c.updated, c.data, o.data AS overlay FROM cache AS c
      LEFT JOIN cache AS o ON o.id = 'translation-result:twitter' AND o.updated = c.updated
      WHERE c.id = ?
    `).bind(key).first<CacheRow & { overlay: string | null }>()
    if (!row) return
    const cache = decodeRow(row)
    if (row.overlay) {
      const overlay: NewsItem[] = JSON.parse(row.overlay)
      if (Array.isArray(overlay) && overlay.length === cache.items.length
        && overlay.every((item, index) => item.id === cache.items[index].id && item.url === cache.items[index].url)) {
        cache.items = overlay
      }
    }
    // An aggregate may predate a new account or a recovery in another region.
    const statuses = cache.accountStatus ??= []
    for (const { handle } of fixedXAccounts) {
      const status = statuses.find(entry => entry.handle === handle)
      if (status ? status.status !== "unavailable" : cache.items.some(item => xPostHandle(item.url) === handle)) continue
      const stored = await this.row(xAccountCacheKey(handle))
      const previous = validXAccountContent(stored ? decodeRow(stored) : undefined, handle, Date.now())
      if (!previous) continue
      const urls = new Set(cache.items.map(item => item.url))
      cache.items = [...cache.items, ...previous.items.filter(item => !urls.has(item.url))]
        .sort((a, b) => Number(b.pubDate ?? 0) - Number(a.pubDate ?? 0))
      if (status) {
        status.status = "stale"
        status.updatedTime = previous.updated
      } else {
        statuses.push({ handle, status: "stale", updatedTime: previous.updated, issues: [] })
      }
    }
    return retainXAccounts(cache)
  }

  set(key: string, items: NewsItem[], accountStatus?: SourceAccountStatus[], updated = Date.now()) {
    return this.upsert(key, updated, JSON.stringify(accountStatus ? { items, accountStatus: parseAccountStatus(accountStatus) } : items))
  }

  async getRetry(key: string) {
    const row = await this.row(`retry:${key}`)
    return row ? parseSourceRetryState(JSON.parse(row.data)) : undefined
  }

  setRetry(key: string, state: SourceRetryState, asOf: number) {
    return this.upsert(`retry:${key}`, asOf, JSON.stringify(state))
  }

  clearRetry(key: string, asOf: number) {
    // Keep a success watermark so an earlier failed attempt arriving late cannot
    // reinstate a cooldown that a more recent successful collection cleared.
    return this.upsert(`retry:${key}`, asOf, "null")
  }
}
