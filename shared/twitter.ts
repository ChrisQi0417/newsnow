import type { NewsItem } from "./types"

export const fixedXAccounts = [
  { displayName: "Tibo", handle: "thsottiaux", info: "Tibo @thsottiaux" },
  { displayName: "OpenAI 官方", handle: "OpenAI", info: "OpenAI 官方 @OpenAI" },
  { displayName: "@nolimitgains", handle: "nolimitgains", info: "@nolimitgains" },
] as const

export type XAccount = typeof fixedXAccounts[number]
export type XHandle = XAccount["handle"]

export function xPostHandle(url: string): XHandle | undefined {
  const handle = /^https:\/\/x\.com\/(\w+)\/status\/\d+$/i.exec(url)?.[1].toLowerCase()
  return fixedXAccounts.find(account => account.handle.toLowerCase() === handle)?.handle
}

// Inputs are already newest first. Reserve a share for quieter accounts,
// then fill any unused slots with the newest remaining posts in the same order.
export function limitXPosts(items: NewsItem[]): NewsItem[] {
  const limit = 30
  if (items.length <= limit) return items
  const share = Math.floor(limit / fixedXAccounts.length)
  const counts = new Map<XHandle, number>()
  const reserved = new Set<NewsItem>()
  for (const item of items) {
    const handle = xPostHandle(item.url)
    if (!handle) continue
    const count = counts.get(handle) ?? 0
    if (count >= share) continue
    counts.set(handle, count + 1)
    reserved.add(item)
  }
  let remaining = limit - reserved.size
  return items.filter(item => reserved.has(item) || remaining-- > 0)
}

const chinese = /[\u3400-\u9FFF]/

export function reuseXPostTranslation(item: NewsItem, previous?: NewsItem): NewsItem {
  if (!previous || chinese.test(item.title) || !chinese.test(previous.title)
    || !xPostHandle(item.url)
    || item.url.toLowerCase() !== previous.url.toLowerCase()) {
    return item
  }
  const original = item.title.replace(/\s+/g, " ").trim()
  const hover = previous.extra?.hover
  if (typeof hover !== "string" || hover.split("\n", 1)[0] !== `原文：${original}`) return item
  return { ...item, title: previous.title, extra: { ...item.extra, hover } }
}
