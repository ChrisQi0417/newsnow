import process from "node:process"
import { load } from "cheerio"
import type { NewsItem } from "@shared/types"
import { reuseXPostTranslation } from "@shared/twitter"
import { translateNewsItemsToChinese } from "../utils/translate"
import { getCacheTable } from "../database/cache"
import { SourceUnavailableError, sourceFailure } from "../utils/source-failure"
import { loadXAccount } from "../utils/twitter-account-cache"
import type { XAccountFetchResult } from "../utils/twitter-account-cache"

export interface XAccount {
  displayName: string
  handle: "OpenAI" | "thsottiaux"
  info: string
}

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

export const fixedXAccounts: readonly XAccount[] = [
  {
    displayName: "Tibo",
    handle: "thsottiaux",
    info: "Tibo @thsottiaux",
  },
  {
    displayName: "OpenAI 官方",
    handle: "OpenAI",
    info: "OpenAI 官方 @OpenAI",
  },
]

const browserHeaders = {
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/138.0.0.0 Safari/537.36",
}
const authorizedOpenAIInterval = 6 * 60 * 60_000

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
      hover: `来源：X 官方账号 ${account.displayName}（@${account.handle}）`,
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
  if (!title || !url || (candidate?.url && candidate.url !== url)) return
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

async function fetchVerifiedTiboPosts(account: XAccount) {
  const feed = await myFetch<TiboFeedResponse>("https://codex-reset.com/api/feed", {
    headers: {
      "Accept": "application/json",
      "User-Agent": "NewsNow Tibo timeline",
    },
    timeout: 6000,
  })
  const candidates = parseTiboFeedCandidates(feed, account)
  // Keep the previous two six-second verification waves as a total budget,
  // while limiting the burst to two requests and stopping after rate limiting.
  const deadline = Date.now() + 12000
  let rateLimitError: unknown
  const verified = await mapConcurrent(candidates, 2, async (candidate) => {
    const remaining = deadline - Date.now()
    if (rateLimitError || remaining <= 0) return undefined
    try {
      const url = new URL("https://publish.x.com/oembed")
      url.searchParams.set("url", candidate.url)
      url.searchParams.set("omit_script", "1")
      url.searchParams.set("dnt", "true")
      const data = await myFetch<XOEmbedResponse>(url.toString(), {
        headers: {
          "Accept": "application/json",
          "User-Agent": "NewsNow X verification",
        },
        timeout: Math.min(6000, remaining),
      })
      return parseXOEmbedPost(data, account, candidate)
    } catch (error) {
      if (isRateLimited(error)) rateLimitError = error
      return undefined
    }
  })
  const items = curateFixedXPosts(verified.filter((item): item is NewsItem => Boolean(item)), candidates.length)
  if (!items.length && rateLimitError) throw rateLimitError
  return { items, rateLimitError }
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
      redirect: "error",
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

async function fetchAccountPosts(account: XAccount): Promise<XAccountFetchResult> {
  const stage = `x-${account.handle.toLowerCase()}`
  const issues: string[] = []
  if (account.handle === "thsottiaux") {
    try {
      const verified = await fetchVerifiedTiboPosts(account)
      if (verified.items.length) return { items: verified.items, issues: verified.rateLimitError ? [sourceFailure(stage, verified.rateLimitError)] : [] }
      issues.push(sourceFailure(`${stage}-verified`))
    } catch (error) {
      logger.warn("failed to fetch verified Tibo timeline", error)
      issues.push(sourceFailure(`${stage}-verified`, error))
      if (isRateLimited(error)) throw new SourceUnavailableError(issues)
    }
  }

  try {
    const embedded = await fetchEmbeddedAccountPosts(account)
    if (embedded.length) return { items: embedded }
    issues.push(sourceFailure(`${stage}-embed`))
  } catch (error) {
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
  const env = event?.context?.cloudflare?.env
  const token = String(env?.NEWSNOW_X_BEARER_TOKEN ?? process.env.NEWSNOW_X_BEARER_TOKEN ?? "").trim()
  const userId = String(env?.NEWSNOW_X_OPENAI_USER_ID ?? process.env.NEWSNOW_X_OPENAI_USER_ID ?? "").trim()
  let legacyCache: Promise<Awaited<ReturnType<NonNullable<typeof store>["get"]>>> | undefined
  const loadLegacyContent = () => legacyCache ??= store?.get("twitter").catch(() => undefined) ?? Promise.resolve(undefined)
  const results: Awaited<ReturnType<typeof loadXAccount>>[] = []
  for (const account of fixedXAccounts) {
    const usesAuthorizedApi = account.handle === "OpenAI" && token.length > 0 && /^\d{1,19}$/.test(userId)
    const fetchPosts = () => usesAuthorizedApi ? fetchOpenAIWithXApi(account, token, userId) : fetchAccountPosts(account)
    // Manual refreshes cannot shorten the interval for paid reads.
    const force = !usesAuthorizedApi && event?.context?.newsnowManualRefresh === true
    results.push(await loadXAccount(account.handle, store, fetchPosts, force, async () => {
      const legacy = await loadLegacyContent()
      const accountTime = legacy?.accountStatus?.find(status => status.handle === account.handle)?.updatedTime
      return legacy ? { items: legacy.items, updated: accountTime ?? legacy.updated } : undefined
    }, usesAuthorizedApi ? authorizedOpenAIInterval : undefined))
  }

  if (event?.context) event.context.newsnowAccountStatus = results.map(result => result.status)
  const items = curateFixedXPosts(results.flatMap(result => result.items), 30)
  if (!items.length) throw new SourceUnavailableError(results.flatMap(result => result.status.issues))
  const previous = await loadLegacyContent()
  const translations = new Map(previous?.items.map(item => [item.url, item]))
  return translateNewsItemsToChinese(items.map(item => reuseXPostTranslation(item, translations.get(item.url))), "twitter")
})
