import type { SourceID, SourceResponse } from "@shared/types"
import { defineEventHandler, readBody } from "h3"
import { sources } from "@shared/sources"
import { getCacheTable } from "#/database/cache"
import { isChineseOutput } from "#/utils/translate"
import { accountStatusFields } from "#/utils/account-status"
import { readCachedTranslation } from "#/utils/cached-translation-repair"

export default defineEventHandler(async (event) => {
  try {
    const { sources: _ }: { sources: SourceID[] } = await readBody(event)
    const cacheTable = await getCacheTable(event)
    const ids = Array.isArray(_) ? [...new Set(_.filter(k => sources[k] && k !== "weather"))] : []
    if (ids?.length && cacheTable) {
      const caches = await cacheTable.getEntire(ids)
      // Reuse repairs made after the initial collection, including on a fresh device.
      // Keep the same small cache-read batches as EdgeCache.getEntire.
      for (let index = 0; index < caches.length; index += 4) {
        const batch = caches.slice(index, index + 4)
        await Promise.all(batch.map(async (cache, offset) => {
          caches[index + offset] = await readCachedTranslation(cache, cacheTable)
        }))
      }
      return caches.map(cache => ({
        status: "cache",
        id: cache.id,
        // Hydration never fans out to upstream feeds or translation providers.
        items: cache.items,
        translationComplete: isChineseOutput(cache.items),
        updatedTime: cache.updated,
        ...accountStatusFields(cache.accountStatus),
      })) as SourceResponse[]
    }
  } catch {
    //
  }
})
