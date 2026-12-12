import { beforeEach, describe, expect, it, vi } from "vitest"
import apnews, { parseAPWorldBluesky } from "../server/sources/apnews"

const { fetchMock, translateMock } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  translateMock: vi.fn(async (items: unknown) => items),
}))
vi.mock("../server/utils/fetch", () => ({ myFetch: fetchMock }))
vi.mock("../server/utils/translate", () => ({ translateNewsItemsToChinese: translateMock }))

const did = "did:plc:a67zdrt4nl2tv2qojpngogbq"
const worldUrl = "https://apnews.com/world-news"
const sitemapUrl = "https://apnews.com/news-sitemap-content.xml"
function post(title: string, text = title, link = "https://bit.ly/example", key = "3mygwokzthk2f", createdAt = "2020-01-01T05:00:00Z") {
  return { post: {
    uri: `at://${did}/app.bsky.feed.post/${key}`,
    author: { did, handle: "apnews.com" },
    record: {
      $type: "app.bsky.feed.post",
      text,
      createdAt,
      embed: { $type: "app.bsky.embed.external", external: { title, uri: link, description: text } },
    },
  } }
}

beforeEach(() => {
  fetchMock.mockReset()
  translateMock.mockClear()
})

it("uses fresh AP business headlines only, without requesting the unavailable section page", async () => {
  const recent = new Date(Date.now() - 60_000).toISOString()
  fetchMock.mockResolvedValue({ feed: [
    post("Federal Reserve raises interest rates", undefined, undefined, "3mygwokzthk2f", recent),
    post("Japan wins a soccer match", "A story about interest rates", undefined, "3mygwokzthk2g", recent),
    post("Stocks close higher", undefined, "https://example.com/not-ap", "3mygwokzthk2h", recent),
    post("Wall Street reports record profits", undefined, undefined, "3mygwokzthk2i"),
    post("Cyberattacks hit at least 17 states’ unemployment systems", undefined, undefined, "3mygwokzthk2j", recent),
  ] })
  const items = await apnews["apnews-business"]!({} as never)
  expect(items).toEqual([expect.objectContaining({
    title: "Federal Reserve raises interest rates",
    extra: expect.objectContaining({ info: "美联社官方 · 商业筛选" }),
  })])
  expect(fetchMock).toHaveBeenCalledOnce()
  expect(new URL(fetchMock.mock.calls[0][0]).hostname).toBe("public.api.bsky.app")
})

describe("ap international public selection", () => {
  it.each([
    "Spain voters elect a new government",
    "Bus crashes in Myanmar, killing 24 people",
    "India Parliament debates voting legislation",
    "The International Criminal Court investigates judicial candidates",
    "Attacks kill at least 4 in Ukraine and Russia",
  ])("accepts clear international public affairs: %s", (title) => {
    const items = parseAPWorldBluesky({ feed: [post(title)] })
    expect(items).toEqual([expect.objectContaining({
      title,
      pubDate: Date.parse("2020-01-01T05:00:00Z"),
      url: "https://bsky.app/profile/apnews.com/post/3mygwokzthk2f",
      extra: { info: "美联社官方 · 国际筛选", hover: expect.stringContaining("非官网国际栏目排序") },
    })])
  })

  it.each([
    "Spanish football champions meet the president",
    "Ferrari drivers crash during the Qatar Grand Prix",
    "Sweden league champions celebrate election of a new coach",
    "British actor arrested after film premiere",
    "China stocks rise after government announcement",
    "California governor signs election legislation",
    "Alaska earthquake triggers tsunami warning",
    "AI president discusses artificial intelligence policy in China",
  ])("excludes sports, entertainment, business, technology or US domestic content: %s", (title) => {
    expect(parseAPWorldBluesky({ feed: [post(title)] })).toEqual([])
  })

  it("accepts exact AP world section links but rejects unrelated cards and forged identities", () => {
    const title = "A new global agreement is announced"
    expect(parseAPWorldBluesky({ feed: [post(title, title, "https://apnews.com/hub/world-news")] })).toHaveLength(1)
    for (const link of ["https://apnews.com.evil.example/hub/world-news", "https://apnews.com/business", "https://evil.example/world-news"]) {
      expect(parseAPWorldBluesky({ feed: [post(title, title, link)] })).toEqual([])
    }
    const forged = post("Spain voters elect a new government")
    forged.post.author.did = "did:plc:someoneelse"
    expect(parseAPWorldBluesky({ feed: [forged] })).toEqual([])
  })

  it("uses the shorter signed card title and keeps the latest post when titles repeat", () => {
    const title = "Spain voters elect a new government"
    const older = post(title)
    const newer = post(title, `${title}. Detailed official post with more context.`, undefined, "3mygwokzthk2g", "2020-01-02T05:00:00Z")
    const items = parseAPWorldBluesky({ feed: [older, newer] })
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ title, pubDate: Date.parse("2020-01-02T05:00:00Z"), id: newer.post.uri })
  })

  it("returns selected world posts after one request without calling the rejected website or resolving short links", async () => {
    fetchMock.mockResolvedValue({ feed: [post("Spain voters elect a new government")] })
    const items = await apnews["apnews-world"]!({} as never)
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(new URL(fetchMock.mock.calls[0][0]).hostname).toBe("public.api.bsky.app")
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ retry: 0, timeout: 4500 })
    expect(translateMock).toHaveBeenCalledWith(items, `apnews:${worldUrl}`)
  })

  it("keeps existing index fallback and skips a useless sitemap after the world page fails", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (new URL(url).hostname === "public.api.bsky.app") return { feed: [post("California governor signs election legislation")] }
      if (url === worldUrl) throw Object.assign(new Error("Forbidden"), { statusCode: 403 })
      if (new URL(url).hostname === "www.bing.com") return `<rss><channel><item><title>Spain voters elect a new government</title><link>https://apnews.com/article/world-report</link><pubDate>Wed, 01 Jan 2020 05:00:00 GMT</pubDate></item></channel></rss>`
      throw new Error(`Unexpected request: ${url}`)
    })
    expect(await apnews["apnews-world"]!({} as never)).toHaveLength(1)
    expect(fetchMock.mock.calls.map(([url]) => new URL(url).hostname)).toEqual(["public.api.bsky.app", "apnews.com", "www.bing.com"])
    expect(fetchMock.mock.calls.some(([url]) => url === sitemapUrl)).toBe(false)
  })

  it("fetches sitemap metadata only when a successful world page needs a publication date", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (new URL(url).hostname === "public.api.bsky.app") return { feed: [] }
      if (url === worldUrl) return "<a href=\"/article/world-report\">Spain voters elect a new government</a>"
      if (url === sitemapUrl) return `<urlset><url><loc>https://apnews.com/article/world-report</loc><news:news><news:title>Spain voters elect a new government</news:title><news:publication_date>2020-01-01T05:00:00Z</news:publication_date></news:news></url></urlset>`
      throw new Error(`Unexpected request: ${url}`)
    })
    const items = await apnews["apnews-world"]!({} as never)
    expect(items[0].pubDate).toBe(Date.parse("2020-01-01T05:00:00Z"))
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })
})
