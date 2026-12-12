import type { SourceID, SourceResponse } from "@shared/types"
import { CachedTranslationRepairInterval } from "@shared/consts"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { cacheSources, completeSourceRefresh, failSourceRefresh, refetchSources, scheduleSourceAutoRefresh, scheduleSourceTranslationRepair, shouldRepairCachedTranslation, sourceNeedsRefresh, sourceRefreshInterval, withSourceRequestLimit } from "~/utils/data"
import { myFetch, safeParseString } from "~/utils"
import { readSourceSnapshot, rememberSourceResponse } from "~/utils/snapshots"
import { isSourceResponse } from "~/utils/source-response"

export function useDeskCache(ids: SourceID[]) {
  const queryClient = useQueryClient()
  return useQuery({
    queryKey: ["desk-cache", ids],
    enabled: ids.some(id => id !== "weather" && !cacheSources.has(id)),
    queryFn: async ({ signal }) => {
      const cached = await myFetch<SourceResponse[] | undefined>("/s/entire", {
        method: "POST",
        body: { sources: ids.filter(id => id !== "weather") },
        timeout: 2000,
        signal,
      })
      if (!Array.isArray(cached)) throw new Error("Invalid desk cache response")
      for (const entry of cached) {
        if (!entry || !ids.includes(entry.id) || !isSourceResponse(entry, entry.id)) continue
        const previous = cacheSources.get(entry.id)
        if (entry.id === "twitter") {
          const retained = rememberSourceResponse(entry, previous)
          cacheSources.set(entry.id, retained)
          queryClient.setQueryData(["source", entry.id], retained)
        } else if (previous?.translationComplete === false && entry.translationComplete === true
          && new Date(previous.updatedTime).getTime() === new Date(entry.updatedTime).getTime()
          && entry.items.length === previous.items.length
          && entry.items.every((item, index) => item.id === previous.items[index].id && item.url === previous.items[index].url)) {
          const translated = rememberSourceResponse({ ...previous, items: entry.items, translationComplete: true })
          cacheSources.set(entry.id, translated)
          queryClient.setQueryData(["source", entry.id], translated)
        } else if (!previous || new Date(previous.updatedTime).getTime() < new Date(entry.updatedTime).getTime()) {
          cacheSources.set(entry.id, entry)
        }
      }
      return cached || []
    },
    retry: false,
    staleTime: 3 * 60_000,
    refetchOnWindowFocus: false,
  })
}

export function useSourceFeed(id: SourceID) {
  const query = useQuery<SourceResponse>({
    queryKey: ["source", id],
    queryFn: async ({ signal }) => {
      const latest = refetchSources.has(id)
      const localCache = cacheSources.get(id)
      const repair = !latest && shouldRepairCachedTranslation(localCache)
      if (!latest && !repair && localCache && !sourceNeedsRefresh(id, localCache.updatedTime)) return localCache
      const headers: Record<string, string> = {}
      const jwt = safeParseString(localStorage.getItem("jwt"))
      if (latest && jwt) headers.Authorization = `Bearer ${jwt}`
      const data = await withSourceRequestLimit(() => {
        signal.throwIfAborted()
        const mode = latest ? "&latest" : repair ? "&repair=translation" : ""
        return myFetch<SourceResponse>(`/s?id=${id}${mode}`, { headers, signal })
      }).catch((error) => {
        if (signal.aborted && latest) failSourceRefresh(id)
        if (repair && localCache && !signal.aborted) return localCache
        throw error
      })
      if (!isSourceResponse(data, id)) {
        if (repair && localCache) return localCache
        throw new Error("Invalid news source response")
      }
      if (repair && id !== "twitter" && localCache && new Date(data.updatedTime).getTime() < new Date(localCache.updatedTime).getTime()) return localCache
      if (latest) completeSourceRefresh(id)
      const retained = rememberSourceResponse(data, cacheSources.get(id))
      cacheSources.set(id, retained)
      return retained
    },
    initialData: () => {
      const snapshot = cacheSources.get(id) || readSourceSnapshot(id)
      if (snapshot) cacheSources.set(id, snapshot)
      return snapshot
    },
    staleTime: Infinity,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  })
  const { data, isFetching, isError, refetch } = query
  const refreshLatest = useCallback((recoverMissing = false) => {
    if (document.visibilityState !== "visible" || !navigator.onLine || isFetching) return
    // A manual click can be queued before this loader mounts during hydration.
    // Consume that intent even when the restored content is still fresh.
    if (refetchSources.has(id)) {
      void refetch()
      return
    }
    if (!data && !recoverMissing) return
    if (sourceNeedsRefresh(id, data?.updatedTime) && scheduleSourceAutoRefresh(id)) {
      void refetch()
    } else if (shouldRepairCachedTranslation(data) && scheduleSourceTranslationRepair(id)) {
      void refetch()
    }
  }, [id, data, isFetching, refetch])

  useEffect(() => {
    if (isError && !isFetching) failSourceRefresh(id)
  }, [id, isError, isFetching])

  useEffect(() => {
    if (data) refreshLatest()
  }, [data, refreshLatest])

  useEffect(() => {
    const onVisible = () => refreshLatest()
    const onRecovery = () => refreshLatest(true)
    const cadence = sourceRefreshInterval(id)
    const interval = window.setInterval(onRecovery, data?.translationComplete === false ? Math.min(cadence, CachedTranslationRepairInterval) : cadence)
    document.addEventListener("visibilitychange", onVisible)
    window.addEventListener("pageshow", onVisible)
    window.addEventListener("online", onRecovery)
    return () => {
      clearInterval(interval)
      document.removeEventListener("visibilitychange", onVisible)
      window.removeEventListener("pageshow", onVisible)
      window.removeEventListener("online", onRecovery)
    }
  }, [id, data?.translationComplete, refreshLatest])
  return query
}
