import type { SourceID, SourceResponse } from "@shared/types"
import { type H3Event, createError, defineEventHandler, getQuery, isError, setHeader } from "h3"
import { sources } from "@shared/sources"
import { ManualRefreshCooldown, TTL } from "@shared/consts"
import { logger } from "#/utils/logger"
import { getGetter, hasGetter, resolveSourceID } from "#/getters"
import { getCacheTable } from "#/database/cache"
import type { CacheInfo } from "#/types"
import { getTranslationIssues, isChineseOutput, translateNewsItemsForOutput } from "#/utils/translate"
import { SourceUnavailableError, sourceFailure } from "#/utils/source-failure"
import { SourceRefreshFailure, clearSourceRetry, getSourceRetry, recordSourceFailure, sourceRetryKey } from "#/utils/source-retry"
import type { SourceRetryState } from "#/utils/source-retry"
import { forgetSourceSuccess, readSourceSuccess, rememberSourceSuccess } from "#/utils/source-memory-cache"
import { accountStatusFields, parseAccountStatus } from "#/utils/account-status"
import { repairCachedTranslation } from "#/utils/cached-translation-repair"

const inFlightRefreshes = new Map<SourceID, Promise<CacheInfo>>()

class XCollectionInProgress extends Error {}

async function readableItems(id: SourceID, items: CacheInfo["items"], event: H3Event) {
  const binding = event.context.cloudflare?.env?.AI
  const ai = typeof binding?.run === "function" ? binding : undefined
  const translatedItems = await translateNewsItemsForOutput(items, id, ai)
  return {
    items: translatedItems,
    translationComplete: isChineseOutput(translatedItems),
  }
}

function cachedItems(items: CacheInfo["items"]) {
  return {
    items,
    translationComplete: isChineseOutput(items),
    translationIssues: getTranslationIssues(items),
  }
}

async function repairCacheForOutput(cache: CacheInfo | undefined, event: H3Event, store: Awaited<ReturnType<typeof getCacheTable>>) {
  if (!cache) return cache
  const binding = event.context.cloudflare?.env?.AI
  return repairCachedTranslation(cache, typeof binding?.run === "function" ? binding : undefined, store)
}

async function refreshSource(id: SourceID, event: H3Event, cacheTable: Awaited<ReturnType<typeof getCacheTable>>, previousRetry?: SourceRetryState) {
  const load = async () => {
    const startedAt = Date.now()
    if (id === "twitter" && cacheTable && "tryStartXCollection" in cacheTable
      && !await cacheTable.tryStartXCollection(startedAt)) {
      throw new XCollectionInProgress()
    }
    let readable: Awaited<ReturnType<typeof readableItems>>
    try {
      const getter = await getGetter(id)
      if (!getter) throw new Error("Invalid source id")
      const fetchedItems = (await getter(event)).slice(0, 30)
      if (!fetchedItems.length) throw new SourceUnavailableError(["source:empty"])
      readable = await readableItems(id, fetchedItems, event)
      if (!readable.items.length) throw new SourceUnavailableError(["source:empty"])
    } catch (error) {
      if (id === "weather") throw error
      const issues = error instanceof SourceUnavailableError ? error.issues : [sourceFailure("source", error)]
      // Record once inside the coalesced fetch, not once per waiting request.
      throw new SourceRefreshFailure(await recordSourceFailure(sourceRetryKey(id), previousRetry, issues, cacheTable, Date.now(), startedAt))
    }
    const accountStatus = parseAccountStatus(event.context.newsnowAccountStatus)
    const result: CacheInfo = { id, items: readable.items, updated: id === "twitter" ? startedAt : Date.now(), ...(accountStatus ? { accountStatus } : {}) }
    if (id !== "weather") await clearSourceRetry(sourceRetryKey(id), cacheTable, startedAt)
    if (cacheTable && id !== "weather") {
      try {
        if (id === "twitter") await cacheTable.set(id, readable.items, accountStatus, result.updated)
        else if (accountStatus) await cacheTable.set(id, readable.items, accountStatus)
        else await cacheTable.set(id, readable.items)
        forgetSourceSuccess(id)
      } catch {
        // A persistence outage must not discard successfully collected content.
        rememberSourceSuccess(result)
        logger.warn(`failed to persist ${id} cache`)
      }
    } else if (id !== "weather") {
      rememberSourceSuccess(result)
    }
    logger.success(`fetch ${id} latest`)
    return result
  }

  if (id === "weather") return load()
  const existing = inFlightRefreshes.get(id)
  if (existing) return existing

  const pending = load()
  inFlightRefreshes.set(id, pending)
  try {
    return await pending
  } finally {
    if (inFlightRefreshes.get(id) === pending) inFlightRefreshes.delete(id)
  }
}

function deferSourceRefresh(event: H3Event, id: SourceID, retry: SourceRetryState, cache?: CacheInfo): SourceResponse & { nextRetryAt: number } {
  setHeader(event, "Retry-After", Math.max(1, Math.ceil((retry.nextRetryAt - Date.now()) / 1000)))
  // Nitro's production error renderer omits custom error data on a 503.
  // Keep the already-sanitized diagnostic codes available without raw errors.
  setHeader(event, "X-NewsNow-Source-Issues", retry.issues.join(","))
  if (cache?.items.length) {
    return {
      status: "cache",
      refreshError: true,
      sourceIssues: retry.issues,
      nextRetryAt: retry.nextRetryAt,
      id,
      updatedTime: cache.updated,
      ...cachedItems(cache.items),
      ...accountStatusFields(cache.accountStatus),
    }
  }
  throw createError({
    statusCode: 503,
    message: "数据源暂时不可用，请稍后重试",
    data: { nextRetryAt: retry.nextRetryAt, sourceIssues: retry.issues },
  })
}

export default defineEventHandler(async (event): Promise<SourceResponse> => {
  try {
    const query = getQuery(event)
    const latest = query.latest !== undefined && query.latest !== "false"
    const requestedID = query.id as SourceID
    const id = resolveSourceID(requestedID)
    if (!requestedID || !sources[requestedID] || !sources[id] || !hasGetter(id)) throw createError({ statusCode: 400, message: "无效的数据源" })

    const requestScoped = id === "weather"
    if (requestScoped) setHeader(event, "Cache-Control", "private, no-store")
    const cacheTable = requestScoped ? undefined : await getCacheTable(event)
    // Date.now() in Cloudflare Worker will not update throughout the entire runtime.
    const now = Date.now()
    let cache: CacheInfo | undefined
    if (cacheTable) {
      try {
        cache = await cacheTable.get(id)
      } catch {
        logger.warn(`failed to read ${id} cache`)
      }
    }
    const recent = requestScoped ? undefined : readSourceSuccess(id, now)
    if (recent && (!cache || recent.updated > cache.updated)) cache = recent
    const retry = requestScoped ? undefined : await getSourceRetry(sourceRetryKey(id), cacheTable)
    // Translation recovery must never trigger collection, even for an expired
    // cache or a request that also includes the manual-refresh parameter.
    if (query.repair === "translation") {
      cache = await repairCacheForOutput(cache, event, cacheTable)
      if (retry && now < retry.nextRetryAt) return deferSourceRefresh(event, id, retry, cache)
      if (!cache?.items.length) throw createError({ statusCode: 503, message: "暂无可补译的缓存，请稍后刷新来源" })
      return {
        status: "cache",
        id,
        updatedTime: cache.updated,
        ...cachedItems(cache.items),
        ...accountStatusFields(cache.accountStatus),
      }
    }
    // Even explicit manual refreshes respect an upstream failure's cooldown.
    if (retry && now < retry.nextRetryAt) {
      cache = await repairCacheForOutput(cache, event, cacheTable)
      return deferSourceRefresh(event, id, retry, cache)
    }
    if (cache?.items.length) {
      // Manual refresh bypasses the ordinary cadence, but repeated clicks
      // within a minute reuse the completed fetch across users of this cache.
      if (!latest || now - cache.updated < ManualRefreshCooldown) {
        // Respect each source's collection cadence before contacting its upstream.
        if (now - cache.updated < sources[id].interval) {
          cache = (await repairCacheForOutput(cache, event, cacheTable))!
          return {
            status: "success",
            id,
            updatedTime: cache.updated,
            ...cachedItems(cache.items),
            ...accountStatusFields(cache.accountStatus),
          }
        }

        // Keep recently cached content available during the short cache grace period.
        if (now - cache.updated < TTL) {
          cache = (await repairCacheForOutput(cache, event, cacheTable))!
          return {
            status: "cache",
            id,
            updatedTime: cache.updated,
            ...cachedItems(cache.items),
            ...accountStatusFields(cache.accountStatus),
          }
        }
      }
    }

    try {
      event.context.newsnowManualRefresh = latest
      const refreshed = await refreshSource(id, event, cacheTable, retry)
      return {
        status: "success",
        id,
        updatedTime: refreshed.updated,
        items: refreshed.items,
        translationComplete: isChineseOutput(refreshed.items),
        translationIssues: getTranslationIssues(refreshed.items),
        ...accountStatusFields(refreshed.accountStatus),
      }
    } catch (e) {
      if (e instanceof XCollectionInProgress) {
        setHeader(event, "Retry-After", Math.ceil(ManualRefreshCooldown / 1000))
        if (!cache?.items.length) throw createError({ statusCode: 503, message: "X 账号正在更新，请稍后再试" })
        return { status: "cache", id, updatedTime: cache.updated, ...cachedItems(cache.items), ...accountStatusFields(cache.accountStatus) }
      }
      cache = await repairCacheForOutput(cache, event, cacheTable)
      if (e instanceof SourceRefreshFailure) return deferSourceRefresh(event, id, e.retry, cache)
      if (cache!) {
        return {
          status: "cache",
          refreshError: true,
          sourceIssues: e instanceof SourceUnavailableError ? e.issues : undefined,
          id,
          updatedTime: cache.updated,
          ...cachedItems(cache.items),
          ...accountStatusFields(cache.accountStatus),
        }
      } else {
        throw e
      }
    }
  } catch (e: any) {
    if (isError(e)) throw e
    logger.error("source request failed")
    throw createError({
      statusCode: 500,
      message: "数据源请求失败，请稍后重试",
    })
  }
})
