import type { NewsItem } from "./types"

const chinese = /[\u3400-\u9FFF]/

export function reuseXPostTranslation(item: NewsItem, previous?: NewsItem): NewsItem {
  if (!previous || chinese.test(item.title) || !chinese.test(previous.title)
    || !/^https:\/\/x\.com\/(?:openai|thsottiaux)\/status\/\d+$/i.test(item.url)
    || item.url.toLowerCase() !== previous.url.toLowerCase()) {
    return item
  }
  const original = item.title.replace(/\s+/g, " ").trim()
  const hover = previous.extra?.hover
  if (typeof hover !== "string" || hover.split("\n", 1)[0] !== `原文：${original}`) return item
  return { ...item, title: previous.title, extra: { ...item.extra, hover } }
}
