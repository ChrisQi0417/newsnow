import process from "node:process"
import type { NewsItem, SourceAccountStatus, SourceID } from "@shared/types"
import type { Database } from "db0"
import type { H3Event } from "h3"
import type { CacheInfo, CacheRow } from "../types"
import { parseSourceRetryState } from "../utils/source-retry"
import type { SourceRetryState } from "../utils/source-retry"
import { parseAccountStatus } from "../utils/account-status"
import { retainXAccounts } from "../utils/twitter-account-cache"
import { SharedXCache } from "./shared-x-cache"

const edgeCacheBaseUrl = "https://newsnow-1nq.pages.dev/__internal-cache/sources-v1"
const edgeCacheMaxAge = 7 * 24 * 60 * 60
const edgeRetryBaseUrl = "https://newsnow-1nq.pages.dev/__internal-cache/source-retry-v1"

function decodeCachedContent(raw: string) {
  const value = JSON.parse(raw)
  if (Array.isArray(value)) return { items: value as NewsItem[] }
  if (!value || !Array.isArray(value.items)) throw new Error("Invalid cached content")
  const accountStatus = parseAccountStatus(value.accountStatus)
  return { items: value.items as NewsItem[], ...(accountStatus ? { accountStatus } : {}) }
}

export interface EdgeRuntimeCache {
  delete: (request: Request) => Promise<boolean>
  match: (request: Request) => Promise<Response | undefined>
  put: (request: Request, response: Response) => Promise<void>
}

function getRuntimeCache() {
  const runtimeCaches = (globalThis as unknown as { caches?: { default?: EdgeRuntimeCache } }).caches
  return runtimeCaches?.default
}

function edgeCacheRequest(key: string) {
  return new Request(`${edgeCacheBaseUrl}/${encodeURIComponent(key)}`)
}

function edgeRetryRequest(key: string) {
  return new Request(`${edgeRetryBaseUrl}/${encodeURIComponent(key)}`)
}

export class EdgeCache {
  private cache

  constructor(cache: EdgeRuntimeCache, private sharedX?: SharedXCache) {
    this.cache = cache
  }

  async tryStartXCollection(now: number) {
    try {
      return this.sharedX ? await this.sharedX.tryStartCollection(now) : true
    } catch {
      return true
    }
  }

  async tryStartXTranslation(now: number) {
    try {
      return await this.sharedX?.tryStartTranslation(now)
    } catch { /* The existing regional repair marker remains available during outages. */ }
  }

  private async write(key: string, primary: (store: SharedXCache) => Promise<boolean>, mirror: () => Promise<unknown>) {
    if (this.sharedX?.handles(key)) {
      try {
        if (!await primary(this.sharedX)) return
      } catch {
        await mirror()
        return
      }
      // D1 has accepted the write. Keep the regional cache warm for outages.
      try {
        await mirror()
      } catch { /* The shared record remains available. */ }
      return
    }
    await mirror()
  }

  async set(key: string, value: NewsItem[], accountStatus?: SourceAccountStatus[], updated = Date.now()) {
    const data: CacheInfo = {
      id: key as SourceID,
      updated,
      items: value,
      ...(accountStatus ? { accountStatus: parseAccountStatus(accountStatus) } : {}),
    }
    await this.write(key, db => db.set(key, value, accountStatus, updated), () => this.cache.put(edgeCacheRequest(key), new Response(JSON.stringify(data), {
      headers: {
        "Cache-Control": `public, max-age=${edgeCacheMaxAge}`,
        "Content-Type": "application/json; charset=utf-8",
      },
    })))
    logger.success(`set ${key} edge cache`)
  }

  async get(key: string): Promise<CacheInfo | undefined> {
    if (this.sharedX?.handles(key)) {
      try {
        return await this.sharedX.get(key)
      } catch { /* Fall through to the regional copy. */ }
    }
    try {
      const response = await this.cache.match(edgeCacheRequest(key))
      if (!response?.ok) return
      const data = await response.json() as Partial<CacheInfo>
      if (data.id !== key || !Number.isFinite(data.updated) || !Array.isArray(data.items)) return
      logger.success(`get ${key} edge cache`)
      const cache = {
        id: key as SourceID,
        updated: data.updated as number,
        items: data.items,
        ...(data.accountStatus ? { accountStatus: parseAccountStatus(data.accountStatus) } : {}),
      }
      return key === "twitter" && this.sharedX ? retainXAccounts(cache) : cache
    } catch {}
  }

  async getEntire(keys: string[]): Promise<CacheInfo[]> {
    const results: Array<CacheInfo | undefined> = []
    for (let index = 0; index < keys.length; index += 4) {
      results.push(...await Promise.all(keys.slice(index, index + 4).map(key => this.get(key))))
    }
    return results.filter((cache): cache is CacheInfo => Boolean(cache))
  }

  async delete(key: string) {
    return this.cache.delete(edgeCacheRequest(key))
  }

  async getRetry(key: string): Promise<SourceRetryState | undefined> {
    if (this.sharedX?.handles(key)) {
      try {
        return await this.sharedX.getRetry(key)
      } catch { /* Fall through during a D1 outage. */ }
    }
    const response = await this.cache.match(edgeRetryRequest(key))
    if (!response?.ok) return
    const value = await response.json() as { id?: unknown, state?: unknown }
    return value.id === key ? parseSourceRetryState(value.state) : undefined
  }

  async setRetry(key: string, state: SourceRetryState, asOf = state.lastAttemptAt) {
    await this.write(key, db => db.setRetry(key, state, asOf), () => this.cache.put(edgeRetryRequest(key), new Response(JSON.stringify({ id: key, state }), {
      headers: {
        "Cache-Control": `public, max-age=${edgeCacheMaxAge}`,
        "Content-Type": "application/json; charset=utf-8",
      },
    })))
  }

  async clearRetry(key: string, asOf = Date.now()) {
    await this.write(key, db => db.clearRetry(key, asOf), () => this.cache.delete(edgeRetryRequest(key)))
  }
}

export class Cache {
  private db
  constructor(db: Database) {
    this.db = db
  }

  async init() {
    await this.db.prepare(`
      CREATE TABLE IF NOT EXISTS cache (
        id TEXT PRIMARY KEY,
        updated INTEGER,
        data TEXT
      );
    `).run()
    await this.db.prepare(`
      CREATE TABLE IF NOT EXISTS source_retry (
        id TEXT PRIMARY KEY,
        data TEXT
      );
    `).run()
    logger.success(`init cache table`)
  }

  async set(key: string, value: NewsItem[], accountStatus?: SourceAccountStatus[], updated = Date.now()) {
    await this.db.prepare(
      `INSERT OR REPLACE INTO cache (id, data, updated) VALUES (?, ?, ?)`,
    ).run(key, JSON.stringify(accountStatus ? { items: value, accountStatus: parseAccountStatus(accountStatus) } : value), updated)
    logger.success(`set ${key} cache`)
  }

  async get(key: string): Promise<CacheInfo | undefined > {
    const row = (await this.db.prepare(`SELECT id, data, updated FROM cache WHERE id = ?`).get(key)) as CacheRow | undefined
    if (row) {
      logger.success(`get ${key} cache`)
      return {
        id: row.id,
        updated: row.updated,
        ...decodeCachedContent(row.data),
      }
    }
  }

  async getEntire(keys: string[]): Promise<CacheInfo[]> {
    const keysStr = keys.map(k => `id = '${k}'`).join(" or ")
    const res = await this.db.prepare(`SELECT id, data, updated FROM cache WHERE ${keysStr}`).all() as any
    const rows = (res.results ?? res) as CacheRow[]

    /**
     * https://developers.cloudflare.com/d1/build-with-d1/d1-client-api/#return-object
     * cloudflare d1 .all() will return
     * {
     *   success: boolean
     *   meta:
     *   results:
     * }
     */
    if (rows?.length) {
      logger.success(`get entire (...) cache`)
      return rows.map(row => ({
        id: row.id,
        updated: row.updated,
        ...decodeCachedContent(row.data),
      }))
    } else {
      return []
    }
  }

  async delete(key: string) {
    return await this.db.prepare(`DELETE FROM cache WHERE id = ?`).run(key)
  }

  async getRetry(key: string): Promise<SourceRetryState | undefined> {
    const row = await this.db.prepare(`SELECT data FROM source_retry WHERE id = ?`).get(key) as { data: string } | undefined
    return row ? parseSourceRetryState(JSON.parse(row.data)) : undefined
  }

  async setRetry(key: string, state: SourceRetryState) {
    await this.db.prepare(`INSERT OR REPLACE INTO source_retry (id, data) VALUES (?, ?)`).run(key, JSON.stringify(state))
  }

  async clearRetry(key: string) {
    return this.db.prepare(`DELETE FROM source_retry WHERE id = ?`).run(key)
  }
}

export async function getCacheTable(event?: H3Event) {
  if (process.env.ENABLE_CACHE === "false") return

  const runtimeCache = getRuntimeCache()
  if (runtimeCache) {
    const binding = event?.context?.cloudflare?.env?.NEWSNOW_X_DB
    return new EdgeCache(runtimeCache, binding && typeof binding.prepare === "function" ? new SharedXCache(binding) : undefined)
  }

  try {
    const db = useDatabase()
    logger.info("db: ", db.getInstance())
    const cacheTable = new Cache(db)
    if (process.env.INIT_TABLE !== "false") await cacheTable.init()
    return cacheTable
  } catch (e) {
    logger.error("failed to init database ", e)
  }
}
