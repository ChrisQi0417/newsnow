import type { SourceID, SourceResponse } from "@shared/types"
import { reconcileTwitterSnapshot, twitterSnapshotRetention } from "./twitter-snapshot"

export function parseSourceSnapshot(raw: string | null, id: SourceID, now = Date.now()): SourceResponse | undefined {
  if (!raw || id === "weather") return
  try {
    const entry = JSON.parse(raw)
    const updated = new Date(entry.updatedTime).getTime()
    const retention = id === "twitter" ? twitterSnapshotRetention : 24 * 60 * 60_000
    if (entry.id !== id || !Number.isFinite(updated) || updated > now || now - updated > retention || !Array.isArray(entry.items)) return
    const items = entry.items.filter((item: any) => item && typeof item.title === "string"
      && typeof item.url === "string" && /^https?:\/\//.test(item.url)
      && ["string", "number"].includes(typeof item.id)).slice(0, 30)
    const snapshot: SourceResponse = {
      id,
      status: "cache",
      updatedTime: updated,
      items,
      ...(typeof entry.translationComplete === "boolean" ? { translationComplete: entry.translationComplete } : {}),
    }
    if (id !== "twitter") return snapshot
    const restored = reconcileTwitterSnapshot({
      ...snapshot,
      accountStatus: entry.accountStatus,
      ...(entry.refreshError === true ? { refreshError: true } : {}),
      ...(Number.isFinite(entry.nextRetryAt) ? { nextRetryAt: entry.nextRetryAt } : {}),
    }, undefined, now)
    return restored.items.length ? restored : undefined
  } catch {
    return undefined
  }
}

export function readSourceSnapshot(id: SourceID) {
  try {
    return parseSourceSnapshot(localStorage.getItem(`newsnow-source-v1-${id}`), id)
  } catch {
    return undefined
  }
}

function saveSourceSnapshot(response: SourceResponse) {
  if (response.id === "weather" || (response.refreshError && response.id !== "twitter") || !response.items.length) return
  try {
    const raw = JSON.stringify({ ...response, items: response.items.slice(0, 30) })
    if (raw.length < 60_000) localStorage.setItem(`newsnow-source-v1-${response.id}`, raw)
  } catch { /* Reading still works when browser storage is unavailable or full. */ }
}

export function rememberSourceResponse(response: SourceResponse, previous?: SourceResponse) {
  let retained = response
  if (response.id === "twitter") {
    const stored = readSourceSnapshot("twitter")
    const available = previous && stored ? reconcileTwitterSnapshot(previous, stored) : previous ?? stored
    retained = reconcileTwitterSnapshot(response, available)
  }
  saveSourceSnapshot(retained)
  return retained
}
