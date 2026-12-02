import type { NewsItem, SourceAccountStatus, SourceResponse } from "@shared/types"
import { reuseXPostTranslation } from "@shared/twitter"
import { articleTime } from "./desk"

export const twitterSnapshotRetention = 7 * 24 * 60 * 60_000
const handles = ["thsottiaux", "OpenAI"] as const
const chinese = /[\u3400-\u9FFF]/

function accountItems(response: SourceResponse | undefined, handle: SourceAccountStatus["handle"], now: number) {
  const status = Array.isArray(response?.accountStatus) ? response.accountStatus.find(entry => entry?.handle === handle) : undefined
  const legacyTime = response && (!status || status.status === "success") ? new Date(response.updatedTime).getTime() : Number.NaN
  const updated = status?.updatedTime ?? legacyTime
  const path = new RegExp(`^https://x\\.com/${handle}/status/\\d+$`, "i")
  const items = Number.isFinite(updated) && updated <= now + 60_000 && now - updated <= twitterSnapshotRetention
    ? response?.items.filter(item => path.test(item.url)).slice(0, 15) ?? []
    : []
  return { items, status, updated }
}

// The newest response describes the last fetch attempt. Only a dated, genuine
// post from the same account can fill a gap, and it keeps its own retrieval time.
export function reconcileTwitterSnapshot(incoming: SourceResponse, previous?: SourceResponse, now = Date.now()): SourceResponse {
  if (previous && new Date(previous.updatedTime).getTime() > new Date(incoming.updatedTime).getTime()) {
    return reconcileTwitterSnapshot(previous, incoming, now)
  }
  const items: NewsItem[] = []
  const accountStatus = handles.map((handle): SourceAccountStatus => {
    const current = accountItems(incoming, handle, now)
    const old = accountItems(previous, handle, now)
    const useOld = old.items.length > 0 && (!current.items.length || old.updated > current.updated)
    const selected = useOld ? old : current
    const translations = new Map((useOld ? current : old).items.map(item => [item.url.toLowerCase(), item]))
    for (const item of selected.items) {
      items.push(reuseXPostTranslation(item, translations.get(item.url.toLowerCase())))
    }
    const status = current.status
    return {
      handle,
      status: !selected.items.length ? "unavailable" : useOld || status?.status === "stale" || status?.status === "unavailable" ? "stale" : "success",
      ...(selected.items.length ? { updatedTime: selected.updated } : {}),
      ...(Number.isFinite(status?.nextRetryAt) ? { nextRetryAt: status!.nextRetryAt } : {}),
      issues: Array.isArray(status?.issues) ? status.issues.filter(issue => typeof issue === "string").slice(0, 8) : [],
    }
  })
  return {
    ...incoming,
    items: items.sort((a, b) => articleTime(b) - articleTime(a)),
    accountStatus,
    partial: accountStatus.some(account => account.status !== "success"),
    translationComplete: items.every(item => chinese.test(item.title) || !/[a-z]/i.test(item.title)),
  }
}
