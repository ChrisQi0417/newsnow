import { XMLParser } from "fast-xml-parser"
import type { NewsItem } from "@shared/types"
import { translateNewsItemsToChinese } from "../utils/translate"
import { SourceUnavailableError, sourceFailure } from "../utils/source-failure"
import { officialBlueskyFeedUrl, parseOfficialBluesky } from "../utils/official-bluesky"

const routes = {
  "apnews-top": "https://apnews.com/",
  "apnews-world": "https://apnews.com/world-news",
  "apnews-business": "https://apnews.com/business",
  "apnews-fact-check": "https://apnews.com/ap-fact-check",
}
const newsSitemapUrl = "https://apnews.com/news-sitemap-content.xml"
const apPublisher = {
  handle: "apnews.com",
  did: "did:plc:a67zdrt4nl2tv2qojpngogbq",
  publisher: "美联社",
  note: "非官网头条排序。",
}

const indexQueries: Record<string, string> = {
  "https://apnews.com/": "when:7d",
  "https://apnews.com/world-news": "(world OR international OR diplomacy OR war) when:7d",
  "https://apnews.com/business": "(business OR economy OR markets OR finance) when:7d",
  "https://apnews.com/ap-fact-check": "\"fact check\" when:30d",
}

// Conservative topic selection from AP's own posts, not AP's editorial section order.
const internationalPlace = new RegExp(`\\b(?:${[
  "Afghanistan|Afghan|Algeria|Algerian|Argentina|Argentinian|Australia|Australian|Austria|Austrian|Bangladesh|Bangladeshi|Belgium|Belgian|Brazil|Brazilian|Britain|British",
  "Canada|Canadian|Chile|Chilean|China|Chinese|Colombia|Colombian|Congo|Cuban?|Denmark|Danish|Ecuador|Ecuadorian|Egypt|Egyptian|Ethiopia|Ethiopian|Finland|Finnish",
  "France|French|Germany|German|Ghana|Ghanaian|Greece|Greek|Haiti|Haitian|India|Indian|Indonesia|Indonesian|Iran|Iranian|Iraq|Iraqi|Ireland|Irish|Israel|Israeli|Italy|Italian",
  "Japan|Japanese|Jordanian|Kenya|Kenyan|Korea|Korean|Lebanon|Lebanese|Libya|Libyan|Malaysia|Malaysian|Mexico|Mexican|Morocco|Moroccan|Myanmar|Nepal|Nepalese|Netherlands|Dutch",
  "New Zealand|Nigeria|Nigerian|Norway|Norwegian|Pakistan|Pakistani|Palestin\\w*|Peru|Peruvian|Philippines?|Poland|Polish|Portugal|Portuguese|Qatar|Qatari",
  "Romania|Romanian|Russia|Russian|Saudi Arabia|Saudi|Senegal|Senegalese|Serbia|Serbian|Somalia|Somali|South Africa|South African|Spain|Spanish|Sri Lanka|Sudan|Sudanese",
  "Sweden|Swedish|Switzerland|Swiss|Syria|Syrian|Taiwan|Taiwanese|Thailand|Thai|Tunisia|Tunisian|Turkey|Turkish|Ukraine|Ukrainian|Venezuela|Venezuelan|Vietnam|Vietnamese|Yemen|Yemeni|Zimbabwe|Zimbabwean",
  "Africa|Europe|Asia|Middle East|Latin America|Caribbean|Gaza|West Bank|United Nations|NATO|European Union|International Criminal Court|International Court of Justice",
].join("|")})\\b`, "i")
const internationalEvent = new RegExp(`\\b(?:${[
  "president|prime minister|government|parliament|elections?|voters?|votes?|voting|ballots?|legislation|coalition|coup|treason|diplomac\\w*|diplomats?|foreign minister|summit|treaty|sanctions?|ceasefire|peace talks",
  "military|war|missiles?|drones?|airstrikes?|attacks?|bomb\\w*|gunmen|ambush\\w*|kill(?:s|ed|ing)?|earthquake|tsunami|flood\\w*|typhoon|hurricane|landslide|wildfire|crash(?:es|ed)?|collision",
  "rescu\\w*|police|arrest\\w*|criminal|shooting|prosecutors?|refugees?|migrants?|evacuat\\w*|outbreak|epidemic|cholera|ebola",
].join("|")})\\b`, "i")
const nonWorldTopic = new RegExp(`\\b(?:${[
  "NFL|NBA|MLB|NHL|NCAA|CFP|FIFA|UEFA|Olympic\\w*|World Cup|Formula One|Formula 1|F1|Grand Prix|Ferrari|football|soccer|basketball|baseball|hockey|tennis|golf|cricket|rugby|quarterback|touchdowns?|playoffs?|postgame|league|championships?|champions?",
  "actor|actress|singer|musician|album|concert|movie|film|Hollywood|Grammy|Oscars?|box office|celebrity|entertainment|fashion",
  "stocks?|shares?|earnings|quarterly|Wall Street|stock market|interest rates?|inflation|profits?|revenue|cryptocurrency|bitcoin|artificial intelligence",
].join("|")})\\b`, "i")

interface APBlueskyEntry {
  post?: {
    record?: {
      text?: unknown
      embed?: {
        $type?: unknown
        external?: { uri?: unknown, title?: unknown, description?: unknown }
      }
    }
  }
}

const businessTopic = /\b(?:wall street|S&P 500|nasdaq|dow jones|stock markets?|stocks?|share prices?|earnings|profits?|revenues?|quarterly sales|layoffs?|bankruptc\w*|antitrust|mergers?|acquisitions?|trade tariffs?|trade deficit|global trade|interest rates?|mortgage rates?|central banks?|federal reserve|rate (?:hikes?|cuts?)|inflation|consumer prices?|unemployment (?:rates?|claims|figures|rises|falls|drops)|jobless claims|jobs report|oil prices?|broadcast rights|streaming rights|export compliance|credit card debt|(?:products?|vehicles?|cars?|blenders?|trucks?|batteries|toys?) (?:are )?recalled)\b/i

export function parseAPWorldBluesky(data: unknown, now = Date.now()): NewsItem[] {
  return selectAPPosts(data, "world", now)
}

export function parseAPBusinessBluesky(data: unknown, now = Date.now()): NewsItem[] {
  return selectAPPosts(data, "business", now)
}

function selectAPPosts(data: unknown, section: "world" | "business", now: number): NewsItem[] {
  const feed = (data as { feed?: APBlueskyEntry[] } | null)?.feed
  if (!Array.isArray(feed)) return []
  const seen = new Set<string>()
  const items = feed.flatMap((entry): NewsItem[] => {
    const item = parseOfficialBluesky({ feed: [entry] }, apPublisher, now)[0]
    if (!item || seen.has(String(item.id))) return []
    const record = entry.post?.record
    const card = record?.embed?.$type === "app.bsky.embed.external" ? record.embed.external : undefined
    const title = typeof card?.title === "string" ? card.title.replace(/\s+/g, " ").trim() : ""
    if (!title || title.length > 350 || typeof card?.uri !== "string") return []
    let link: URL
    try {
      link = new URL(card.uri)
    } catch {
      return []
    }
    if (link.protocol !== "https:" || link.port || link.username || link.password || !["apnews.com", "bit.ly"].includes(link.hostname)) return []
    const text = `${title} ${item.title} ${typeof card.description === "string" ? card.description : ""}`
    if (section === "world") {
      if (nonWorldTopic.test(text)) return []
      const worldSection = link.hostname === "apnews.com" && /^\/(?:hub\/)?world-news\/?$/.test(link.pathname)
      if (!worldSection && !(internationalPlace.test(text) && internationalEvent.test(text))) return []
    } else if (!businessTopic.test(title) || Number(item.pubDate) < now - 7 * 24 * 60 * 60_000) {
      return []
    }
    const label = section === "world" ? "国际" : "商业"
    seen.add(String(item.id))
    return [{ ...item, title, extra: {
      info: `美联社官方 · ${label}筛选`,
      hover: `来源：美联社官方 Bluesky 账号 apnews.com。依据原帖筛选${label}议题，非官网${label}栏目排序。发布时间为原帖时间。`,
    } }]
  }).sort((a, b) => Number(b.pubDate) - Number(a.pubDate))
  const titles = new Set<string>()
  return items.filter((item) => {
    const title = item.title.normalize("NFKC").toLowerCase()
    if (titles.has(title)) return false
    titles.add(title)
    return true
  }).slice(0, 30)
}

export function parseAPNewsIndex(raw: string): NewsItem[] {
  const document = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "" }).parse(raw)
  const entries = document?.rss?.channel?.item
  const seen = new Set<string>()
  return (Array.isArray(entries) ? entries : entries ? [entries] : []).flatMap((entry): NewsItem[] => {
    try {
      const publisher = new URL(entry.source?.url)
      const url = new URL(entry.link)
      const title = typeof entry.title === "string" ? entry.title.replace(/\s+-\s+AP News$/, "").trim() : ""
      const pubDate = Date.parse(entry.pubDate)
      if (publisher.protocol !== "https:" || publisher.hostname !== "apnews.com"
        || url.protocol !== "https:" || url.hostname !== "news.google.com" || !url.pathname.startsWith("/rss/articles/")
        || !title || !Number.isFinite(pubDate) || seen.has(url.href)) {
        return []
      }
      seen.add(url.href)
      return [{ id: url.href, title, url: url.href, pubDate, extra: { info: "美联社 · Google News 索引" } }]
    } catch {
      return []
    }
  }).sort((a, b) => Number(b.pubDate) - Number(a.pubDate)).slice(0, 30)
}

export function parseAPNewsBing(raw: string, section: string): NewsItem[] {
  const document = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "" }).parse(raw)
  const entries = document?.rss?.channel?.item
  const seen = new Set<string>()
  return (Array.isArray(entries) ? entries : entries ? [entries] : []).flatMap((item): NewsItem[] => {
    try {
      const link = new URL(item.link)
      const url = link.hostname === "www.bing.com" && link.pathname === "/news/apiclick.aspx"
        ? new URL(link.searchParams.get("url") || "")
        : link
      if (url.protocol !== "https:" || url.hostname !== "apnews.com" || !url.pathname.startsWith("/article/")) return []
      const pubDate = Date.parse(item.pubDate)
      const title = typeof item.title === "string" ? item.title.trim() : ""
      if (!title || !Number.isFinite(pubDate) || seen.has(url.href)) return []
      if (section === routes["apnews-fact-check"] && !/\bfact[ -](?:focus|check)\b/i.test(`${title} ${url.pathname}`)) return []
      seen.add(url.href)
      return [{ id: url.href, title, url: url.href, pubDate, extra: {
        info: "美联社 · Bing 新闻索引",
        hover: "美联社原文链接；经 Bing 按主题检索，非官网栏目排序。",
      } }]
    } catch {
      return []
    }
  }).sort((a: NewsItem, b: NewsItem) => Number(b.pubDate) - Number(a.pubDate)).slice(0, 30)
}

export function parseAPNewsSitemap(xml: string) {
  const parser = new XMLParser({
    attributeNamePrefix: "",
    ignoreAttributes: false,
  })
  const document = parser.parse(xml)
  const entries = document?.urlset?.url
  const urls = Array.isArray(entries) ? entries : entries ? [entries] : []

  return urls.flatMap((entry: any): NewsItem[] => {
    const url = typeof entry?.loc === "string" ? entry.loc.trim() : ""
    const title = typeof entry?.["news:news"]?.["news:title"] === "string"
      ? entry["news:news"]["news:title"].replace(/\s+/g, " ").trim()
      : ""
    const published = entry?.["news:news"]?.["news:publication_date"]
    const pubDate = typeof published === "string" ? Date.parse(published) : Number.NaN
    if (!url || !title || !Number.isFinite(pubDate)) return []

    let articleUrl: URL
    try {
      articleUrl = new URL(url)
    } catch {
      return []
    }
    if (articleUrl.hostname !== "apnews.com" || !articleUrl.pathname.startsWith("/article/")) return []
    return [{ id: articleUrl.href, title, url: articleUrl.href, pubDate }]
  })
}

function decodeAPText(value: string) {
  return value
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
}

export function parseAPNewsPage(html: string, url: string) {
  const itemIndexes = new Map<string, number>()
  const items: NewsItem[] = []

  const timestampPattern = /data-posted-date-timestamp\s*=\s*["'](\d+)["']/gi
  const timestamps = [...html.matchAll(timestampPattern)]
  const fragments = timestamps.length
    ? timestamps.map((match, index) => ({
        html: html.slice((match.index ?? 0) + match[0].length, timestamps[index + 1]?.index ?? html.length),
        pubDate: Number(match[1]),
      }))
    : [{ html, pubDate: undefined }]
  const anchorPattern = /<a[^>]*href\s*=\s*["']([^"']*\/article\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi

  for (const fragment of fragments) {
    anchorPattern.lastIndex = 0
    for (const match of fragment.html.matchAll(anchorPattern)) {
      const href = match[1]
      const title = decodeAPText(match[2]).replace(/\s+/g, " ").trim()
      if (!href || !title || title.length < 12) continue

      let articleUrl: URL
      try {
        articleUrl = new URL(href, url)
      } catch {
        continue
      }
      if (articleUrl.hostname !== "apnews.com") continue
      const normalizedUrl = articleUrl.href
      const existingIndex = itemIndexes.get(normalizedUrl)
      if (existingIndex !== undefined) {
        if (title.length > items[existingIndex].title.length) items[existingIndex].title = title
        continue
      }
      itemIndexes.set(normalizedUrl, items.length)
      items.push({
        id: normalizedUrl,
        title,
        url: normalizedUrl,
        pubDate: typeof fragment.pubDate === "number" && Number.isFinite(fragment.pubDate) && fragment.pubDate > 0 ? fragment.pubDate : undefined,
      })
    }
  }
  return items.slice(0, 50)
}

function defineAPNewsSource(url: string) {
  return defineSource(async () => {
    const issues: string[] = []
    const isWorld = url === routes["apnews-world"]
    const isBusiness = url === routes["apnews-business"]
    if (url === routes["apnews-top"] || isWorld || isBusiness) {
      const stage = isWorld ? "ap-world-public" : isBusiness ? "ap-business-public" : "ap-public"
      try {
        const feed = new URL(officialBlueskyFeedUrl(apPublisher.handle))
        if (isBusiness) feed.searchParams.set("limit", "100")
        const data = await myFetch<unknown>(feed.href, { retry: 0, timeout: 4500 })
        const items = isWorld ? parseAPWorldBluesky(data) : isBusiness ? parseAPBusinessBluesky(data) : parseOfficialBluesky(data, apPublisher)
        if (items.length) return translateNewsItemsToChinese(items, `apnews:${url}`)
        issues.push(sourceFailure(stage))
      } catch (error) {
        issues.push(sourceFailure(stage, error))
      }
    }
    let pageResult: PromiseSettledResult<string>
    let sitemapResult: PromiseSettledResult<string> | undefined
    if (isWorld || isBusiness) {
      [pageResult] = await Promise.allSettled([
        myFetch<string, "text">(url, { responseType: "text", timeout: 8000, retry: 0 }),
      ])
    } else {
      [pageResult, sitemapResult] = await Promise.allSettled([
        myFetch<string, "text">(url, { responseType: "text", timeout: 8000, retry: 0 }),
        myFetch<string, "text">(newsSitemapUrl, { responseType: "text", timeout: 8000, retry: 0 }),
      ])
    }
    let pageItems: NewsItem[] = []
    let sitemapItems: NewsItem[] = []
    try {
      if (pageResult.status === "rejected") throw pageResult.reason
      pageItems = parseAPNewsPage(pageResult.value, url)
      if (!pageItems.length) issues.push(sourceFailure("ap-page"))
    } catch (error) {
      issues.push(sourceFailure("ap-page", error))
    }
    if ((isWorld || isBusiness) && pageItems.some(item => !item.pubDate)) {
      [sitemapResult] = await Promise.allSettled([
        myFetch<string, "text">(newsSitemapUrl, { responseType: "text", timeout: 8000, retry: 0 }),
      ])
    }
    if (sitemapResult) {
      try {
        if (sitemapResult.status === "rejected") throw sitemapResult.reason
        sitemapItems = parseAPNewsSitemap(sitemapResult.value)
        if (!sitemapItems.length) issues.push(sourceFailure("ap-sitemap"))
      } catch (error) {
        issues.push(sourceFailure("ap-sitemap", error))
      }
    }
    const metadata = new Map(sitemapItems.map(item => [item.url, item]))
    // A general sitemap must not replace a specific editorial section.
    let items = (pageItems.length ? pageItems : url === routes["apnews-top"] ? sitemapItems.slice(0, 30) : []).map((item) => {
      const official = metadata.get(item.url)
      return official ? { ...item, title: official.title, pubDate: official.pubDate } : item
    })

    if (!items.length) {
      const topic = url === routes["apnews-world"]
        ? "(international OR diplomacy OR war OR summit) -sports -basketball -football -baseball"
        : url === routes["apnews-business"]
          ? "business"
          : url === routes["apnews-fact-check"] ? "\"FACT FOCUS\"" : ""
      const bing = `https://www.bing.com/news/search?q=${encodeURIComponent(`site:apnews.com ${topic}`.trim())}&format=rss&sortbydate=1&count=30`
      try {
        items = parseAPNewsBing(await myFetch<string, "text">(bing, { responseType: "text", timeout: 4500, retry: 0 }), url)
        if (!items.length) issues.push(sourceFailure("bing-index"))
      } catch (error) {
        issues.push(sourceFailure("bing-index", error))
        // Try the independent Google index when Bing is unavailable.
      }
    }
    if (!items.length) {
      const feed = new URL("https://news.google.com/rss/search")
      feed.searchParams.set("q", `site:apnews.com/article ${indexQueries[url]}`)
      feed.searchParams.set("hl", "en-US")
      feed.searchParams.set("gl", "US")
      feed.searchParams.set("ceid", "US:en")
      const feedUrl = feed.href.replace(/\+/g, "%20")
      try {
        items = parseAPNewsIndex(await myFetch<string, "text">(feedUrl, { responseType: "text", timeout: 4500, retry: 0 }))
        if (!items.length) issues.push(sourceFailure("google-index"))
      } catch (error) {
        issues.push(sourceFailure("google-index", error))
        // The public index can return 503 from some Cloudflare regions.
      }
    }
    if (!items.length) throw new SourceUnavailableError(issues)
    return translateNewsItemsToChinese(items.slice(0, 30), `apnews:${url}`)
  })
}

export default defineSource(Object.fromEntries(
  Object.entries(routes).map(([id, url]) => [id, defineAPNewsSource(url)]),
))
