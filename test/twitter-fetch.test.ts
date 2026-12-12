import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import twitter, { citedXPosts, fixedXAccounts } from "../server/sources/twitter"
import { resetXAccountMemory } from "../server/utils/twitter-account-cache"

const { fetchMock, cacheMock } = vi.hoisted(() => ({ fetchMock: vi.fn(), cacheMock: vi.fn() }))
vi.mock("../server/utils/fetch", () => ({ myFetch: fetchMock }))
vi.mock("../server/utils/translate", () => ({ translateNewsItemsToChinese: async (items: unknown) => items }))
vi.mock("../server/utils/logger", () => ({ logger: { warn: vi.fn() } }))
vi.mock("../server/database/cache", () => ({ getCacheTable: cacheMock }))

function tiboFeed(count = 1) {
  return {
    version: 1,
    source_scope: "timeline",
    stale: false,
    profile: { handle: "thsottiaux" },
    tweets: Array.from({ length: count }, (_, i) => ({
      id: String(1000 + i),
      url: `https://x.com/thsottiaux/status/${1000 + i}`,
      text: "Candidate Tibo post",
      at: "2026-10-21T10:00:00Z",
    })),
  }
}

function oEmbed(requestUrl: string) {
  const url = new URL(requestUrl).searchParams.get("url")!
  return {
    provider_name: "X",
    author_url: "https://x.com/thsottiaux",
    html: `<blockquote class="twitter-tweet"><p>Verified Tibo content</p><a href="${url}">October 21, 2026</a></blockquote>`,
  }
}

const gainsTimeline = "https://syndication.twitter.com/srv/timeline-profile/screen-name/nolimitgains"
const gainsPost = "https://x.com/nolimitgains/status/5000"

function embedded(handle = "OpenAI") {
  return `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: { pageProps: { timeline: { entries: [{ type: "tweet", content: { tweet: {
      id_str: handle.toLowerCase() === "nolimitgains" ? "5000" : "2000",
      created_at: "2026-10-21T10:00:00Z",
      full_text: `Post by @${handle}`,
      user: { screen_name: handle },
    } } }] } } },
  })}</script>`
}

const requestedUrls = () => fetchMock.mock.calls.map(([url]) => String(url))

beforeEach(() => {
  fetchMock.mockReset()
  cacheMock.mockReset().mockResolvedValue(undefined)
  resetXAccountMemory()
})
afterEach(() => vi.restoreAllMocks())

describe("x source request budget", () => {
  it("accepts only recent, unique links to the requested account and never takes report text as content", () => {
    const now = Date.parse("2026-12-12T00:00:00Z")
    const url = "https://x.com/NoLimitGains/status/2131020280898134505"
    const links = [
      url,
      url.toLowerCase(),
      url.replace("NoLimitGains", "OpenAI"),
      url.replace("x.com", "x.com.invalid"),
      url.replace("2131020280898134505", "2128399798982136167"),
      url.replace("2131020280898134505", "3131020280898134505"),
      `${url}123`,
      "https://x.com/NoLimitGains/status/2130599841050808761",
    ]
    const items = citedXPosts(links.join(" misleading story "), fixedXAccounts[2], now)
    expect(items.map(item => item.url)).toEqual([url.toLowerCase(), links.at(-1)!.toLowerCase()])
    expect(items[0].pubDate).toBe(Date.parse("2026-12-10T13:36:42.065Z"))
    expect(items.every(item => !item.title)).toBe(true)
  })

  it.each(["timeline", "links"])("checks published links after a previous %s failure, without clearing profile cooldowns", async (stage) => {
    const now = Date.parse("2026-12-12T00:00:00Z")
    const clock = vi.spyOn(Date, "now").mockReturnValue(now)
    const first = "https://x.com/OpenAI/status/2131466959531442389"
    const second = "https://x.com/nolimitgains/status/2131020280898134505"
    let openLink = first
    let gainsLink = second
    const previous = { id: "twitter", items: [], updated: now - 1800_000, accountStatus: [
      { handle: "OpenAI", status: "unavailable", issues: [stage === "links" ? "x-openai-links:request-failed" : "x-openai-embed:http-429"], nextRetryAt: stage === "links" ? now - 1 : now + 3600_000 },
      { handle: "nolimitgains", status: "unavailable", issues: [stage === "links" ? "x-nolimitgains-links:request-failed" : "x-timeline:http-429"], nextRetryAt: stage === "links" ? now - 1 : now + 3600_000 },
    ] }
    const clearRetry = vi.fn()
    cacheMock.mockResolvedValue({
      get: async (key: string) => key === "twitter" ? previous : undefined,
      set: vi.fn(),
      clearRetry,
    })
    fetchMock.mockImplementation(async (input: string, options: { redirect?: string, onResponse?: (arg: { response: Response }) => void }) => {
      const url = new URL(input)
      if (["www.techmeme.com", "offmedian.com"].includes(url.hostname)) {
        expect(options.redirect).toBe("manual")
        expect(() => options.onResponse!({ response: new Response(null, { status: 302 }) })).toThrow()
        expect(() => options.onResponse!({ response: new Response("ok") })).not.toThrow()
      }
      if (url.hostname === "codex-reset.com") return tiboFeed()
      if (url.hostname === "www.techmeme.com") return openLink
      if (url.hostname === "offmedian.com") return `${gainsLink} https://x.com/nolimitgains/status/2130708744694632482`
      if (url.hostname !== "publish.x.com") throw new Error("Unexpected timeline call")
      const target = url.searchParams.get("url")!
      if (target.includes("thsottiaux")) return oEmbed(input)
      const author = target === openLink ? "OpenAI" : "NoLimitGains"
      return {
        author_url: `https://x.com/${author}`,
        provider_name: "X",
        html: `<blockquote class="twitter-tweet"><p>${target.endsWith("2482") ? "https://t.co/example" : "Verified content"}</p><a href="${target}">date</a></blockquote>`,
      }
    })
    const event = { context: {} as Record<string, unknown> }
    const items = await twitter(event as never)
    expect(items.map(item => item.url)).toEqual([first, second, "https://x.com/thsottiaux/status/1000"])
    expect(items[1]).toMatchObject({ title: "Verified content", extra: { info: expect.stringContaining("单帖核验") } })
    expect(requestedUrls().some(url => url.includes("timeline-profile") || url.includes("api.x.com"))).toBe(false)
    expect(clearRetry.mock.calls.map(([key]) => key)).toEqual(["twitter-account:thsottiaux", "twitter-citations:OpenAI", "twitter-citations:nolimitgains"])
    expect(event.context.newsnowAccountStatus).toEqual(fixedXAccounts.map(account => expect.objectContaining({ handle: account.handle, status: "success" })))
    Object.assign(previous, { updated: now, items, accountStatus: event.context.newsnowAccountStatus })
    fetchMock.mockClear()
    await twitter({ context: { newsnowManualRefresh: true } } as never)
    expect(fetchMock).not.toHaveBeenCalled()
    clock.mockReturnValue(now + 119 * 60_000)
    await twitter({ context: { newsnowManualRefresh: true } } as never)
    expect(requestedUrls().every(url => url.includes("codex-reset") || url.includes("thsottiaux"))).toBe(true)
    fetchMock.mockClear()
    clock.mockReturnValue(now + 121 * 60_000)
    const postId = (time: number) => String(BigInt(time - 1288834974657) << BigInt(22))
    openLink = `https://x.com/OpenAI/status/${postId(now + 90 * 60_000)}`
    gainsLink = `https://x.com/nolimitgains/status/${postId(now + 60 * 60_000)}`
    const updated = await twitter(event as never)
    expect(updated.map(item => item.url)).toEqual([openLink, gainsLink, first, second, "https://x.com/thsottiaux/status/1000"])
    expect(requestedUrls().some(url => url.includes("timeline-profile") || url.includes("api.x.com"))).toBe(false)
  })

  it("keeps verified Tibo posts and uses at most two verifications concurrently without redundant fallbacks", async () => {
    let active = 0
    let maximum = 0
    fetchMock.mockImplementation(async (url: string) => {
      const target = new URL(url)
      if (target.hostname === "codex-reset.com") return tiboFeed(10)
      if (target.hostname === "publish.x.com") {
        maximum = Math.max(maximum, ++active)
        await Promise.resolve()
        active--
        return oEmbed(url)
      }
      expect(active).toBe(0)
      if (url === gainsTimeline) return embedded("NoLimitGains")
      expect(url).toBe("https://syndication.twitter.com/srv/timeline-profile/screen-name/OpenAI")
      return embedded()
    })

    const results = await twitter({} as never)
    expect(results).toHaveLength(12)
    expect(results).toContainEqual(expect.objectContaining({ url: gainsPost, title: "Post by @NoLimitGains" }))
    expect(maximum).toBe(2)
    expect(fetchMock).toHaveBeenCalledTimes(13)
    expect(requestedUrls().filter(url => url.includes("timeline-profile"))).toHaveLength(2)
    expect(requestedUrls().some(url => url.startsWith("https://x.com/"))).toBe(false)
  })

  it("stops the entire public timeline on HTTP 429 and retains the other account's last posts", async () => {
    const updated = Date.now() - 31 * 60_000
    cacheMock.mockResolvedValue({
      get: async (key: string) => key === "twitter-account:nolimitgains" ? { items: [{ id: gainsPost, title: "已有中文帖子", url: gainsPost, pubDate: Date.parse("2026-10-21T09:00:00Z") }], updated } : undefined,
    })
    fetchMock.mockImplementation(async (url: string) => {
      const target = new URL(url)
      if (target.hostname === "codex-reset.com") return tiboFeed()
      if (target.hostname === "publish.x.com") return oEmbed(url)
      if (url === gainsTimeline) return embedded("nolimitgains")
      throw Object.assign(new Error("Rate limit exceeded"), { statusCode: 429, response: { headers: new Headers({ "retry-after": "7200" }) } })
    })

    const event = { context: {} as Record<string, unknown> }
    expect(await twitter(event as never)).toEqual([
      expect.objectContaining({ url: "https://x.com/thsottiaux/status/1000" }),
      expect.objectContaining({ url: gainsPost }),
    ])
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(requestedUrls().at(-1)).toContain("timeline-profile/screen-name/OpenAI")
    expect(requestedUrls()).not.toContain(gainsTimeline)
    expect(requestedUrls()).not.toContain("https://x.com/OpenAI")
    expect(event.context.newsnowAccountStatus).toEqual([
      expect.objectContaining({ handle: "thsottiaux", status: "success", issues: [] }),
      expect.objectContaining({ handle: "OpenAI", status: "unavailable", issues: ["x-openai-embed:http-429"], nextRetryAt: expect.any(Number) }),
      expect.objectContaining({ handle: "nolimitgains", status: "stale", updatedTime: updated, issues: ["x-timeline:http-429"] }),
    ])
    const statuses = event.context.newsnowAccountStatus as Array<{ nextRetryAt: number }>
    expect(statuses[1].nextRetryAt).toBeGreaterThanOrEqual(Date.now() + 7199_000)
    expect(statuses[2].nextRetryAt).toBe(statuses[1].nextRetryAt)
    fetchMock.mockClear()
    expect(await twitter({ context: { newsnowManualRefresh: true } } as never)).toHaveLength(2)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("rejects another author's posts on the nolimitgains timeline and profile", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("codex-reset.com")) return tiboFeed()
      if (url.includes("publish.x.com")) return oEmbed(url)
      if (url === "https://x.com/nolimitgains") {
        return `<article><meta itemprop="alternateName" content="@OpenAI"><meta itemprop="articleBody" content="Wrong author"><meta itemprop="url" content="${gainsPost}"></article>`
      }
      return embedded("OpenAI")
    })
    const event = { context: {} as Record<string, unknown> }
    const items = await twitter(event as never)
    expect(items).toHaveLength(2)
    expect(items.some(item => item.url.includes("/nolimitgains/"))).toBe(false)
    expect(requestedUrls().slice(-2)).toEqual([gainsTimeline, "https://x.com/nolimitgains"])
    expect(event.context.newsnowAccountStatus).toContainEqual(expect.objectContaining({ handle: "nolimitgains", status: "unavailable" }))
  })

  it("keeps the last nolimitgains post and honors its own 429 cooldown even on manual refresh", async () => {
    const previousTime = Date.now() - 31 * 60_000
    const previous = { id: "5000", title: "上次采集的帖子", url: gainsPost, pubDate: previousTime - 60_000 }
    cacheMock.mockResolvedValue({
      get: async (key: string) => key === "twitter-account:nolimitgains" ? { items: [previous], updated: previousTime } : undefined,
    })
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("codex-reset.com")) return tiboFeed()
      if (url.includes("publish.x.com")) return oEmbed(url)
      if (url === gainsTimeline) throw Object.assign(new Error("Rate limit exceeded"), { statusCode: 429 })
      return embedded()
    })
    const event = { context: {} as Record<string, unknown> }
    expect(await twitter(event as never)).toContainEqual(previous)
    expect(requestedUrls()).toHaveLength(4)
    expect(requestedUrls().at(-1)).toBe(gainsTimeline)
    expect(event.context.newsnowAccountStatus).toContainEqual(expect.objectContaining({
      handle: "nolimitgains",
      status: "stale",
      issues: ["x-nolimitgains-embed:http-429"],
      updatedTime: previousTime,
      nextRetryAt: expect.any(Number),
    }))
    fetchMock.mockClear()
    expect(await twitter({ context: { newsnowManualRefresh: true } } as never)).toContainEqual(previous)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("preserves diagnostic codes for each account when all upstreams are rate limited", async () => {
    fetchMock.mockRejectedValue(Object.assign(new Error("Rate limit exceeded"), { statusCode: 429 }))
    const event = { context: {} as Record<string, unknown> }
    await expect(twitter(event as never)).rejects.toMatchObject({ issues: ["x-thsottiaux-verified:http-429", "x-openai-embed:http-429", "x-timeline:http-429"] })
    expect(event.context.newsnowAccountStatus).toEqual([
      expect.objectContaining({ handle: "thsottiaux", status: "unavailable" }),
      expect.objectContaining({ handle: "OpenAI", status: "unavailable" }),
      expect.objectContaining({ handle: "nolimitgains", status: "unavailable" }),
    ])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("uses a single authenticated timeline read for the configured OpenAI account", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-30T12:00:00Z"))
    const env = { NEWSNOW_X_BEARER_TOKEN: "test-credential", NEWSNOW_X_OPENAI_USER_ID: "123" }
    fetchMock.mockImplementation(async (url: string, options: { headers: Record<string, string>, redirect: string, retry: number }) => {
      const target = new URL(url)
      if (target.hostname === "codex-reset.com") return tiboFeed()
      if (target.hostname === "publish.x.com") return oEmbed(url)
      if (url === gainsTimeline) return embedded("nolimitgains")
      expect(target.origin).toBe("https://api.x.com")
      expect(target.pathname).toBe("/2/users/123/tweets")
      expect(target.searchParams.get("max_results")).toBe("5")
      expect(target.searchParams.get("exclude")).toBe("replies,retweets")
      expect(options).toMatchObject({ headers: { Authorization: "Bearer test-credential" }, redirect: "manual", retry: 0, onResponse: expect.any(Function) })
      return {
        includes: { users: [{ id: "123", username: "OpenAI" }] },
        data: [
          { id: "4000", author_id: "123", text: "Short preview", note_post: { text: "Actual text from the authorized OpenAI timeline" }, created_at: "2026-11-30T11:00:00Z" },
          { id: "4001", author_id: "other", text: "Wrong author", created_at: "2026-11-30T11:01:00Z" },
          { id: "4002", author_id: "123", text: "Invalid date", created_at: "invalid" },
        ],
      }
    })
    const context = { cloudflare: { env } }
    expect(await twitter({ context } as never)).toEqual([
      expect.objectContaining({ url: "https://x.com/OpenAI/status/4000", title: "Actual text from the authorized OpenAI timeline", pubDate: Date.parse("2026-11-30T11:00:00Z") }),
      expect.objectContaining({ url: "https://x.com/thsottiaux/status/1000" }),
      expect.objectContaining({ url: gainsPost }),
    ])
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(fetchMock.mock.calls.find(([url]) => url === gainsTimeline)?.[1].headers).not.toHaveProperty("Authorization")
    now.mockReturnValue(Date.parse("2026-11-30T12:31:01Z"))
    fetchMock.mockClear()
    await twitter({ context: { ...context, newsnowManualRefresh: true } } as never)
    expect(requestedUrls().some(url => url.includes("api.x.com"))).toBe(false)
  })

  it("does not switch endpoints when the authorized API is rate limited", async () => {
    const event = { context: { cloudflare: { env: { NEWSNOW_X_BEARER_TOKEN: "test-credential", NEWSNOW_X_OPENAI_USER_ID: "123" } } } } as { context: Record<string, unknown> }
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("codex-reset.com")) return tiboFeed()
      if (url.includes("publish.x.com")) return oEmbed(url)
      if (url === gainsTimeline) return embedded("nolimitgains")
      throw Object.assign(new Error("unpublished error details"), { statusCode: 429 })
    })
    expect(await twitter(event as never)).toHaveLength(2)
    expect(requestedUrls()).toHaveLength(4)
    expect(requestedUrls().at(-2)).toMatch(/^https:\/\/api\.x\.com\//)
    expect(requestedUrls().at(-1)).toBe(gainsTimeline)
    expect(event.context.newsnowAccountStatus).toContainEqual(expect.objectContaining({ handle: "OpenAI", status: "unavailable", issues: ["x-openai-api:http-429"] }))
    fetchMock.mockClear()
    await twitter({ context: { ...event.context, newsnowManualRefresh: true } } as never)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([false, true])("reads the combined cache once and preserves account collection time during migration (metadata: %s)", async (withMetadata) => {
    const previousTime = Date.now() - 31 * 60_000
    const previousOpenAI = { id: "old", title: "旧版真实 OpenAI 帖子", url: "https://x.com/OpenAI/status/3000", pubDate: previousTime - 60_000 }
    const get = vi.fn(async (key: string) => key === "twitter"
      ? {
          items: [previousOpenAI, { id: gainsPost, url: gainsPost, title: "旧版真实帖子", pubDate: previousTime }],
          updated: withMetadata ? Date.now() : previousTime,
          ...(withMetadata ? { accountStatus: [{ handle: "OpenAI", status: "stale", updatedTime: previousTime, issues: [] }] } : {}),
        }
      : undefined)
    const set = vi.fn()
    cacheMock.mockResolvedValue({ get, set })
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("codex-reset.com")) return tiboFeed()
      if (url.includes("publish.x.com")) return oEmbed(url)
      if (url === gainsTimeline) return embedded("nolimitgains")
      throw Object.assign(new Error("Rate limit exceeded"), { statusCode: 429 })
    })
    const event = { context: {} as Record<string, unknown> }
    expect(await twitter(event as never)).toEqual(expect.arrayContaining([
      previousOpenAI,
      expect.objectContaining({ url: gainsPost }),
      expect.objectContaining({ url: "https://x.com/thsottiaux/status/1000" }),
    ]))
    expect(get.mock.calls.filter(([key]) => key === "twitter")).toHaveLength(1)
    expect(set).toHaveBeenCalledWith("twitter-account:OpenAI", [previousOpenAI], undefined, previousTime)
    expect(event.context.newsnowAccountStatus).toEqual(expect.arrayContaining([
      expect.objectContaining({ handle: "OpenAI", status: "stale", updatedTime: previousTime }),
    ]))
  })

  it("retains the embedded Tibo fallback when its verified feed is unavailable", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("codex-reset.com")) throw Object.assign(new Error("unavailable"), { status: 503 })
      if (url === gainsTimeline) return embedded("nolimitgains")
      return embedded(url.endsWith("thsottiaux") ? "thsottiaux" : "OpenAI")
    })

    expect(await twitter({} as never)).toHaveLength(3)
    expect(requestedUrls()).toEqual([
      "https://codex-reset.com/api/feed",
      "https://syndication.twitter.com/srv/timeline-profile/screen-name/thsottiaux",
      "https://syndication.twitter.com/srv/timeline-profile/screen-name/OpenAI",
      gainsTimeline,
    ])
  })

  it("stops unstarted verification and same-account fallbacks after oEmbed rate limiting", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("codex-reset.com")) return tiboFeed(10)
      if (url.includes("publish.x.com")) throw Object.assign(new Error("rate limited"), { response: { status: 429 } })
      if (url === gainsTimeline) return embedded("nolimitgains")
      expect(url).toContain("screen-name/OpenAI")
      return embedded()
    })

    expect(await twitter({} as never)).toEqual([
      expect.objectContaining({ url: "https://x.com/OpenAI/status/2000" }),
      expect.objectContaining({ url: gainsPost }),
    ])
    expect(fetchMock).toHaveBeenCalledTimes(5)
    expect(requestedUrls().filter(url => url.includes("publish.x.com"))).toHaveLength(2)
    expect(requestedUrls()).not.toContain("https://x.com/thsottiaux")
  })

  it("preserves already verified posts when another verification is rate limited", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("codex-reset.com")) return tiboFeed(10)
      if (url.includes("publish.x.com")) {
        if (url.includes("1000")) throw Object.assign(new Error("rate limited"), { status: 429 })
        return oEmbed(url)
      }
      if (url === gainsTimeline) return embedded("nolimitgains")
      return embedded()
    })

    expect(await twitter({} as never)).toEqual(expect.arrayContaining([
      expect.objectContaining({ url: "https://x.com/thsottiaux/status/1001" }),
      expect.objectContaining({ url: "https://x.com/OpenAI/status/2000" }),
      expect.objectContaining({ url: gainsPost }),
    ]))
    expect(fetchMock).toHaveBeenCalledTimes(5)
  })

  it("does not extend the verification time budget when reducing concurrency", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1000)
    fetchMock.mockImplementation(async (url: string, options: { timeout: number }) => {
      if (url.includes("codex-reset.com")) return tiboFeed(10)
      if (url.includes("publish.x.com")) {
        expect(options.timeout).toBeLessThanOrEqual(6000)
        now.mockReturnValue(13000)
        return oEmbed(url)
      }
      if (url === gainsTimeline) return embedded("nolimitgains")
      return embedded()
    })

    expect(await twitter({} as never)).toHaveLength(3)
    expect(requestedUrls().filter(url => url.includes("publish.x.com"))).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })
})
