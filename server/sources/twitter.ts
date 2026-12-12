import process from "node:process"
import { load } from "cheerio"
import type { NewsItem } from "@shared/types"
import { fixedXAccounts, limitXPosts, reuseXPostTranslation } from "@shared/twitter"
import type { XAccount } from "@shared/twitter"
import { translateNewsItemsToChinese } from "../utils/translate"
import { getCacheTable } from "../database/cache"
import { SourceUnavailableError, sourceFailure } from "../utils/source-failure"
import { loadXAccount, xCitationRetryKey } from "../utils/twitter-account-cache"
import type { XAccountFetchResult } from "../utils/twitter-account-cache"
import { XRateLimitError, xRequestGuard } from "../utils/twitter-rate-limit"

export { fixedXAccounts }
export type { XAccount }

interface EmbeddedTweet {
  created_at?: string
  full_text?: string
  id_str?: string
  in_reply_to_screen_name?: string
  permalink?: string
  retweeted_status?: unknown
  text?: string
  user?: {
    screen_name?: string
  }
}

interface EmbeddedTimelineData {
  props?: {
    pageProps?: {
      timeline?: {
        entries?: Array<{
          content?: { tweet?: EmbeddedTweet }
          type?: string
        }>
      }
    }
  }
}

interface TiboFeedTweet {
  at?: string
  declared_at?: string
  id?: string
  is_reply?: boolean
  replying_to?: string | null
  text?: string
  url?: string
}

interface TiboFeedResponse {
  profile?: {
    handle?: string
  }
  source_scope?: string
  stale?: boolean
  tweets?: TiboFeedTweet[]
  version?: number
}

interface XOEmbedResponse {
  author_url?: string
  url?: string
  html?: string
  provider_name?: string
}

interface XTimeline {
  data?: {
    id?: string
    author_id?: string
    created_at?: string
    text?: string
    note_post?: { text?: string }
    note_tweet?: { text?: string }
  }[]
  includes?: { users?: { id?: string, username?: string }[] }
}

const browserHeaders = {
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/138.0.0.0 Safari/537.36",
}
const authorizedOpenAIInterval = 6 * 60 * 60_000

// The Pages compatibility date predates redirect: "error". Reject redirects
// explicitly so the Worker never follows an untrusted location or forwards auth.
const noRedirect = {
  redirect: "manual" as const,
  onResponse({ response }: { response: Response }) {
    if (response.status >= 300 && response.status < 400) {
      throw Object.assign(new Error("Unexpected X source redirect"), { status: response.status })
    }
  },
}

function normalizeText(value: string) {
  const entities: Record<string, string> = {
    amp: "&",
    apos: "'",
    gt: ">",
    lt: "<",
    quot: "\"",
  }
  return value
    .replace(/&(#x?[\da-f]+|amp|apos|gt|lt|quot);/gi, (match, entity: string) => {
      if (!entity.startsWith("#")) return entities[entity.toLocaleLowerCase()] ?? match
      const hexadecimal = entity[1]?.toLocaleLowerCase() === "x"
      const codePoint = Number.parseInt(entity.slice(hexadecimal ? 2 : 1), hexadecimal ? 16 : 10)
      return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : match
    })
    .replace(/\s+/g, " ")
    .trim()
}

function sameHandle(value: string | undefined, account: XAccount) {
  return value?.replace(/^@/, "").toLocaleLowerCase() === account.handle.toLocaleLowerCase()
}

function toTimestamp(value?: string) {
  if (!value) return
  const timestamp = new Date(value).getTime()
  return Number.isFinite(timestamp) ? timestamp : undefined
}

function normalizePostUrl(value: string | undefined, account: XAccount) {
  if (!value) return

  try {
    const url = new URL(value, `https://x.com/${account.handle}`)
    const match = url.pathname.match(/^\/([^/]+)\/status\/(\d+)\/?$/i)
    if (url.protocol !== "https:" || !["x.com", "www.x.com", "twitter.com", "www.twitter.com"].includes(url.hostname) || !match) return
    if (!sameHandle(match[1], account)) return
    return `https://x.com/${account.handle}/status/${match[2]}`
  } catch {
  }
}

function sameProfileUrl(value: string | undefined, account: XAccount) {
  if (!value) return false
  try {
    const url = new URL(value)
    const match = url.pathname.match(/^\/([^/]+)\/?$/)
    return url.protocol === "https:"
      && ["x.com", "www.x.com", "twitter.com", "www.twitter.com"].includes(url.hostname)
      && Boolean(match && sameHandle(match[1], account))
  } catch {
    return false
  }
}

function createXPost(account: XAccount, title: string, url: string, pubDate?: number): NewsItem {
  const displayTitle = /^https?:\/\/\S+$/i.test(title) ? `链接内容：${title}` : title
  return {
    id: url,
    title: displayTitle,
    url,
    pubDate,
    extra: {
      info: account.info,
      hover: `来源：X 账号 ${account.info}`,
    },
  }
}

export function curateFixedXPosts(items: NewsItem[], limit = 40) {
  const seen = new Set<string>()
  return items
    .filter(item => item.url && normalizeText(String(item.title)).length >= 2)
    .sort((a, b) => Number(b.pubDate ?? 0) - Number(a.pubDate ?? 0))
    .filter((item) => {
      if (seen.has(item.url)) return false
      seen.add(item.url)
      return true
    })
    .slice(0, limit)
}

export function parseXProfilePage(html: string, account: XAccount) {
  const $ = load(html)
  const items: NewsItem[] = []

  $("article").each((_, element) => {
    const article = $(element)
    const author = article.find("meta[itemprop='alternateName']").first().attr("content")
    const title = normalizeText(article.find("meta[itemprop='articleBody']").first().attr("content") ?? "")
    const url = normalizePostUrl(article.find("meta[itemprop='url']").first().attr("content"), account)
    const pubDate = toTimestamp(article.find("meta[itemprop='datePublished']").first().attr("content"))
    if (!sameHandle(author, account) || !title || !url) return
    items.push(createXPost(account, title, url, pubDate))
  })

  return curateFixedXPosts(items)
}

export function parseXEmbeddedProfile(html: string, account: XAccount) {
  const $ = load(html)
  const raw = $("script#__NEXT_DATA__[type='application/json']").first().text()
  if (!raw) return []

  let data: EmbeddedTimelineData
  try {
    data = JSON.parse(raw)
  } catch {
    return []
  }

  const entries = data.props?.pageProps?.timeline?.entries ?? []
  const items = entries.flatMap(({ content, type }): NewsItem[] => {
    const tweet = content?.tweet
    const title = normalizeText(tweet?.full_text ?? tweet?.text ?? "")
    const url = normalizePostUrl(tweet?.permalink || (tweet?.id_str ? `/${account.handle}/status/${tweet.id_str}` : undefined), account)
    const isOwnPost = sameHandle(tweet?.user?.screen_name, account) && !tweet?.retweeted_status
    const isOwnThread = !tweet?.in_reply_to_screen_name || sameHandle(tweet.in_reply_to_screen_name, account)
    if (type !== "tweet" || !isOwnPost || !isOwnThread || !title || !url) return []
    return [createXPost(account, title, url, toTimestamp(tweet?.created_at))]
  })

  return curateFixedXPosts(items)
}

export function parseTiboFeedCandidates(data: unknown, account: XAccount, limit = 10) {
  const feed = data as TiboFeedResponse
  if (account.handle !== "thsottiaux"
    || feed?.version !== 1
    || feed.source_scope !== "timeline"
    || feed.stale !== false
    || !sameHandle(feed.profile?.handle, account)
    || !Array.isArray(feed.tweets)) {
    return []
  }

  const items = feed.tweets.flatMap((tweet): NewsItem[] => {
    const id = String(tweet.id ?? "")
    const title = normalizeText(String(tweet.text ?? ""))
    const url = normalizePostUrl(tweet.url, account)
    const isOwnThread = !tweet.is_reply || sameHandle(tweet.replying_to ?? undefined, account)
    const pubDate = toTimestamp(tweet.at ?? tweet.declared_at)
    if (!/^\d+$/.test(id) || !title || !url || !url.endsWith(`/status/${id}`) || !isOwnThread || !pubDate) return []
    return [createXPost(account, title, url, pubDate)]
  })

  return curateFixedXPosts(items, limit)
}

export function parseXOEmbedPost(data: XOEmbedResponse, account: XAccount, candidate?: NewsItem) {
  if (!/^(?:X|Twitter)$/i.test(String(data?.provider_name ?? "")) || !sameProfileUrl(data?.author_url, account) || !data?.html) return

  const $ = load(data.html)
  const paragraph = $("blockquote.twitter-tweet p").first()
  paragraph.find("br").replaceWith(" ")
  const title = normalizeText(paragraph.text() || String(candidate?.title ?? ""))
  const url = normalizePostUrl($("blockquote.twitter-tweet a[href*='/status/']").last().attr("href"), account)
  if (!title || !url || (candidate?.url && candidate.url !== url) || (data.url && normalizePostUrl(data.url, account) !== url)) return
  return createXPost(account, title, url, candidate?.pubDate as number | undefined)
}

async function mapConcurrent<T, R>(items: T[], concurrency: number, mapper: (item: T) => Promise<R>) {
  const results: R[] = []
  let cursor = 0
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await mapper(items[index])
    }
  }))
  return results
}

function isRateLimited(error: unknown) {
  const failure = error as { statusCode?: number, status?: number, response?: { status?: number } } | undefined
  return (failure?.statusCode ?? failure?.status ?? failure?.response?.status) === 429
}

type Guard = ReturnType<typeof xRequestGuard>

async function fetchVerifiedTiboPosts(account: XAccount, guard: Guard) {
  const feed = await myFetch<TiboFeedResponse>("https://codex-reset.com/api/feed", {
    headers: {
      "Accept": "application/json",
      "User-Agent": "NewsNow Tibo timeline",
    },
    timeout: 6000,
  })
  const candidates = parseTiboFeedCandidates(feed, account)
  return verifyXPosts(account, candidates, guard)
}

async function verifyXPosts(account: XAccount, candidates: NewsItem[], guard: Guard, concurrency = 2) {
  // Keep the previous two six-second verification waves as a total budget,
  // while limiting the burst to two requests and stopping after rate limiting.
  const deadline = Date.now() + 12000
  let rateLimitError: XRateLimitError | undefined
  const verified = await mapConcurrent(candidates, concurrency, async (candidate) => {
    const remaining = deadline - Date.now()
    if (rateLimitError || remaining <= 0) return undefined
    try {
      const url = new URL("https://publish.x.com/oembed")
      url.searchParams.set("url", candidate.url)
      url.searchParams.set("omit_script", "1")
      url.searchParams.set("dnt", "true")
      const data = await guard("publish", `x-${account.handle.toLowerCase()}-publish`, async () => {
        const timeout = Math.min(6000, deadline - Date.now())
        if (timeout <= 0) return
        return myFetch<XOEmbedResponse>(url.toString(), {
          headers: {
            "Accept": "application/json",
            "User-Agent": "NewsNow X verification",
          },
          timeout,
        })
      })
      return data && parseXOEmbedPost(data, account, candidate)
    } catch (error) {
      if (error instanceof XRateLimitError) rateLimitError = error
      return undefined
    }
  })
  const items = curateFixedXPosts(verified.filter((item): item is NewsItem => Boolean(item)), candidates.length)
  if (!items.length && rateLimitError) throw rateLimitError
  return { items, rateLimitError }
}

// These public reports supply links only. Never copy third-party text or dates.
const citationPages = {
  OpenAI: ["https://www.techmeme.com/", "https://offmedian.com/kol/openai"],
  nolimitgains: ["https://offmedian.com/kol/intheassembly", "https://offmedian.com/kol/djtradar"],
}
const citationLabel = "公开引用 · X 单帖核验"
const citationInterval = 2 * 60 * 60_000

export function citedXPosts(html: string, account: XAccount, now = Date.now()) {
  const candidates = new Map<string, NewsItem>()
  for (const match of html.matchAll(/https:\/\/(?:x|twitter)\.com\/(\w+)\/status\/(\d{19})(?![\w-])/gi)) {
    if (!sameHandle(match[1], account)) continue
    const url = `https://x.com/${account.handle}/status/${match[2]}`
    // X Snowflake IDs encode UTC milliseconds above the low 22 bits.
    const pubDate = Number(BigInt(match[2]) >> BigInt(22)) + 1288834974657
    if (pubDate < now - 7 * 24 * 60 * 60_000 || pubDate > now + 60_000) continue
    candidates.set(url, { id: url, url, title: "", pubDate })
  }
  return [...candidates.values()].sort((a, b) => Number(b.pubDate) - Number(a.pubDate)).slice(0, 3)
}

async function fetchCitedPosts(account: XAccount, guard: Guard): Promise<XAccountFetchResult> {
  if (account.handle === "thsottiaux") throw new SourceUnavailableError(["x-links:empty"])
  const stage = `x-${account.handle.toLowerCase()}-links`
  const issues: string[] = []
  const candidates = new Map<string, NewsItem>()
  for (const page of citationPages[account.handle]) {
    try {
      const html = await myFetch<string, "text">(page, {
        headers: { "Accept": "text/html", "User-Agent": "NewsNow public citations" },
        responseType: "text",
        timeout: 5000,
        retry: 0,
        ...noRedirect,
      })
      for (const item of citedXPosts(html, account)) candidates.set(item.url, item)
      if (candidates.size >= 3) break
    } catch (error) {
      issues.push(sourceFailure(stage, error))
      if (isRateLimited(error)) break
    }
  }
  const latest = [...candidates.values()].sort((a, b) => Number(b.pubDate) - Number(a.pubDate)).slice(0, 3)
  if (!latest.length) throw new SourceUnavailableError(issues.length ? issues : [sourceFailure(stage)])
  const verified = await verifyXPosts(account, latest, guard, 1)
  const items = verified.items.filter(item => !item.title.startsWith("链接内容：") && !/^RT @/i.test(item.title))
    .map(item => ({ ...item, extra: { ...item.extra, info: `${account.info} · ${citationLabel}` } }))
  if (!items.length && verified.rateLimitError) throw verified.rateLimitError
  if (!items.length) throw new SourceUnavailableError([sourceFailure(`${stage}-verify`)])
  return { items, issues: verified.rateLimitError?.issues, nextRetryAt: verified.rateLimitError?.nextRetryAt }
}

async function fetchEmbeddedAccountPosts(account: XAccount) {
  const embedUrl = `https://syndication.twitter.com/srv/timeline-profile/screen-name/${account.handle}`
  const html = await myFetch<string, "text">(embedUrl, {
    responseType: "text",
    headers: browserHeaders,
    timeout: 8000,
  })
  return parseXEmbeddedProfile(html, account)
}

async function fetchOpenAIWithXApi(account: XAccount, token: string, userId: string): Promise<XAccountFetchResult> {
  const stage = "x-openai-api"
  try {
    const url = new URL(`https://api.x.com/2/users/${userId}/tweets`)
    url.searchParams.set("max_results", "5")
    url.searchParams.set("exclude", "replies,retweets")
    url.searchParams.set("post.fields", "created_at,note_post")
    url.searchParams.set("expansions", "author_id")
    const response = await myFetch<XTimeline>(url.href, {
      headers: { Authorization: `Bearer ${token}` },
      ...noRedirect,
      timeout: 5000,
      retry: 0,
    })
    const users = response?.includes?.users
    if (!Array.isArray(users) || !users.some(user => user?.id === userId && sameHandle(user.username, account))) {
      throw new SourceUnavailableError([sourceFailure(stage)])
    }
    const now = Date.now()
    const items = (Array.isArray(response.data) ? response.data.slice(0, 5) : []).flatMap((entry) => {
      const text = entry?.note_post?.text ?? entry?.note_tweet?.text ?? entry?.text
      const title = typeof text === "string" ? normalizeText(text) : ""
      const date = entry?.created_at ? toTimestamp(entry.created_at) : undefined
      if (entry?.author_id !== userId || !/^\d{1,19}$/.test(entry.id ?? "") || !title || date === undefined || date > now + 300_000) return []
      return [createXPost(account, title, `https://x.com/${account.handle}/status/${entry.id}`, date)]
    })
    if (!items.length) throw new SourceUnavailableError([sourceFailure(stage)])
    return { items: curateFixedXPosts(items, 5) }
  } catch (error) {
    // Report only a safe status code. An upstream error can contain credentials.
    throw error instanceof SourceUnavailableError ? error : new SourceUnavailableError([sourceFailure(stage, error)])
  }
}

async function fetchAccountPosts(account: XAccount, guard: Guard): Promise<XAccountFetchResult> {
  const stage = `x-${account.handle.toLowerCase()}`
  const issues: string[] = []
  if (account.handle === "thsottiaux") {
    try {
      const verified = await fetchVerifiedTiboPosts(account, guard)
      if (verified.items.length) return { items: verified.items, issues: verified.rateLimitError?.issues, nextRetryAt: verified.rateLimitError?.nextRetryAt }
      issues.push(sourceFailure(`${stage}-verified`))
    } catch (error) {
      if (error instanceof XRateLimitError) throw error
      logger.warn("failed to fetch verified Tibo timeline", error)
      issues.push(sourceFailure(`${stage}-verified`, error))
      if (isRateLimited(error)) throw new SourceUnavailableError(issues)
    }
  }

  try {
    const embedded = await guard("timeline", `${stage}-embed`, () => fetchEmbeddedAccountPosts(account))
    if (embedded.length) return { items: embedded }
    issues.push(sourceFailure(`${stage}-embed`))
  } catch (error) {
    if (error instanceof XRateLimitError) throw error
    logger.warn(`failed to fetch embedded X timeline @${account.handle}`, error)
    issues.push(sourceFailure(`${stage}-embed`, error))
    if (isRateLimited(error)) throw new SourceUnavailableError(issues)
  }

  const profileUrl = `https://x.com/${account.handle}`
  try {
    const html = await myFetch<string, "text">(profileUrl, {
      responseType: "text",
      headers: browserHeaders,
      timeout: 8000,
    })
    const items = parseXProfilePage(html, account)
    if (items.length) return { items }
    issues.push(sourceFailure(`${stage}-profile`))
  } catch (error) {
    issues.push(sourceFailure(`${stage}-profile`, error))
  }
  throw new SourceUnavailableError(issues)
}

export default defineSource(async (event) => {
  const store = await getCacheTable(event)
  const guard = xRequestGuard(store)
  const env = event?.context?.cloudflare?.env
  const token = String(env?.NEWSNOW_X_BEARER_TOKEN ?? process.env.NEWSNOW_X_BEARER_TOKEN ?? "").trim()
  const userId = String(env?.NEWSNOW_X_OPENAI_USER_ID ?? process.env.NEWSNOW_X_OPENAI_USER_ID ?? "").trim()
  const results: Awaited<ReturnType<typeof loadXAccount>>[] = []
  const previous = await store?.get("twitter").catch(() => undefined)
  for (const account of fixedXAccounts) {
    const usesAuthorizedApi = account.handle === "OpenAI" && token.length > 0 && /^\d{1,19}$/.test(userId)
    const last = previous?.accountStatus?.find(entry => entry.handle === account.handle)
    // Decide before fetching. Prefer the profile again once referenced posts
    // stop advancing for two days. The profile's own cooldown still applies.
    const useCitations = !usesAuthorizedApi && account.handle !== "thsottiaux" && (
      last?.issues.some(issue => /(?:-embed|x-timeline):http-429$|-links(?:-verify)?:|(?:-publish|x-publish):http-429$/.test(issue))
      || previous?.items.some(item => item.extra?.info === `${account.info} · ${citationLabel}`
        && Number(item.pubDate) >= Date.now() - 48 * 60 * 60_000)
    )
    const fetchPosts = () => usesAuthorizedApi
      ? fetchOpenAIWithXApi(account, token, userId)
      : useCitations ? fetchCitedPosts(account, guard) : fetchAccountPosts(account, guard)
    // Manual refreshes cannot shorten the interval for paid or multi-post reads.
    const force = !usesAuthorizedApi && !useCitations && event?.context?.newsnowManualRefresh === true
    const loadLegacyContent = async () => previous ? { items: previous.items, updated: last?.updatedTime ?? previous.updated } : undefined
    const minimumInterval = usesAuthorizedApi ? authorizedOpenAIInterval : useCitations ? citationInterval : undefined
    const retryKey = useCitations ? xCitationRetryKey(account.handle) : undefined
    results.push(await loadXAccount(account.handle, store, fetchPosts, force, loadLegacyContent, minimumInterval, retryKey))
  }

  if (event?.context) event.context.newsnowAccountStatus = results.map(result => result.status)
  const items = limitXPosts(curateFixedXPosts(results.flatMap(result => result.items), Infinity))
  if (!items.length) throw new SourceUnavailableError(results.flatMap(result => result.status.issues))
  const translations = new Map(previous?.items.map(item => [item.url, item]))
  return translateNewsItemsToChinese(items.map(item => reuseXPostTranslation(item, translations.get(item.url))), "twitter")
})
