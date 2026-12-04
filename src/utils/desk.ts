import type { NewsItem, SourceAccountStatus, SourceID } from "@shared/types"
import { sources } from "@shared/sources"
import { fixedXAccounts, xPostHandle } from "@shared/twitter"

export type DeskCategory = "all" | "world" | "tech" | "finance" | "weather" | "china" | "saved"
export interface DeskArticle {
  sourceId: SourceID
  item: NewsItem
}
export interface DeskSourceGroup {
  id: SourceID
  ids: SourceID[]
  name: string
}

export function sourcePublisherName(id: SourceID) {
  if (id === "bbc" || id.startsWith("bbcnews-")) return "BBC"
  return sources[id].name
}

export function sourceCategoryLabel(id: SourceID) {
  if (id === "bbc") return "中文"
  return sources[id].title || sourceKind(id)
}

export function groupSourcesByPublisher(ids: SourceID[]): DeskSourceGroup[] {
  const groups = new Map<string, DeskSourceGroup>()
  for (const id of ids) {
    const name = sourcePublisherName(id)
    const group = groups.get(name)
    if (group) group.ids.push(id)
    else groups.set(name, { id, ids: [id], name })
  }
  return [...groups.values()]
}

export function sourceCategory(id: SourceID): DeskCategory {
  if (/^(?:govcn|people|xinhua|chinanews|scmp)(?:-|$)/.test(id)) return "china"
  if (id === "weather") return "weather"
  return sources[id].column || "world"
}

export function articleKey(article: DeskArticle) {
  return `${article.sourceId}:${article.item.id}`
}

export function articleTime(item: NewsItem) {
  const value = item.pubDate || item.extra?.date
  const time = typeof value === "number" ? value : Date.parse(value || "")
  return Number.isFinite(time) ? time : 0
}

export function matchesArticle(article: DeskArticle, search: string) {
  const source = sources[article.sourceId]
  const haystack = `${source.name} ${source.title || ""} ${article.item.title} ${article.item.extra?.info || ""} ${article.item.extra?.hover || ""}`.toLocaleLowerCase()
  return search.trim().toLocaleLowerCase().split(/\s+/).every(word => haystack.includes(word))
}

export function uniqueArticles(articles: DeskArticle[]) {
  const seen = new Set<string>()
  return articles.filter(({ item, sourceId }) => {
    // Only merge exact article URLs, never infer that similar headlines are the same event.
    let key = item.url
    if (["weather", "markets", "fed"].includes(sourceId)) {
      key = `${sourceId}:${item.id}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    }
    try {
      const url = new URL(key)
      url.hash = ""
      for (const param of [...url.searchParams.keys()]) {
        if (param.startsWith("utm_")) url.searchParams.delete(param)
      }
      key = url.toString()
    } catch { /* Keep the original identity for nonstandard URLs. */ }
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function sourceKind(id: SourceID) {
  if (id === "truthsocial" || id === "twitter") return "账号原文"
  if (id === "weather" || id === "markets") return "数据汇总"
  if (id === "fed" || id === "govcn" || id === "github") return "官方发布"
  if (id === "ai" || id === "pi" || id === "apple") return "多源汇总"
  return "媒体报道"
}

function accountName(handle: SourceAccountStatus["handle"]) {
  if (handle === "OpenAI") return handle
  return fixedXAccounts.find(account => account.handle === handle)?.displayName ?? `@${handle}`
}

export function sourceWarning(id: SourceID, items: NewsItem[], now = Date.now(), accountStatus?: SourceAccountStatus[]) {
  if (id === "nhk" && items.length) {
    const newest = Math.max(...items.map(articleTime))
    if (newest && now - newest > 48 * 60 * 60_000) return "NHK 上游最新消息已超过 48 小时，接口连通不代表新闻已更新"
  }
  if (id === "twitter") {
    const failed = accountStatus?.filter(entry => entry.status !== "success")
    if (failed?.length) {
      return failed.map((entry) => {
        const name = accountName(entry.handle)
        const content = entry.status === "stale" && entry.updatedTime !== undefined
          ? `显示 ${new Date(entry.updatedTime).toLocaleString("zh-CN")} 采集的旧内容`
          : "暂未取得消息"
        const retry = entry.nextRetryAt && entry.nextRetryAt > now
          ? `，${new Date(entry.nextRetryAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })} 后可重试`
          : ""
        const limited = entry.issues?.some(issue => issue.endsWith(":http-429")) ? "，X 已限流" : ""
        return `${name} ${content}${limited}${retry}`
      }).join("；")
    }
    const present = new Set(items.map(item => xPostHandle(item.url)))
    const missing = fixedXAccounts.filter(({ handle }) => !present.has(handle))
    if (missing.length) return `${missing.map(({ handle }) => accountName(handle)).join("、")} 暂未返回消息`
  }
  if (id === "weather" && items.some(item => String(item.id).endsWith("-unavailable"))) return "部分天气数据暂不可用"
  return undefined
}
