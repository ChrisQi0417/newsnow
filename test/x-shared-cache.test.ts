import { createRequire } from "node:module"
import { afterEach, expect, it, vi } from "vitest"
import { EdgeCache } from "../server/database/cache"
import { SharedXCache } from "../server/database/shared-x-cache"
import { loadXAccount, resetXAccountMemory } from "../server/utils/twitter-account-cache"
import { xRateLimitDeadline, xRequestGuard } from "../server/utils/twitter-rate-limit"
import type { NewsItem } from "../shared/types"

const require = createRequire(import.meta.url)
const now = Date.parse("2026-12-01T12:00:00Z")
const minute = 60_000
const tibo = { id: "2", url: "https://x.com/thsottiaux/status/2", title: "第二条帖子", pubDate: now }
const openAI = { id: "1", url: "https://x.com/OpenAI/status/1", title: "Previous OpenAI post", pubDate: now - minute }
const statuses = [
  { handle: "thsottiaux" as const, status: "success" as const, updatedTime: now, issues: [] },
  { handle: "OpenAI" as const, status: "success" as const, updatedTime: now - minute, issues: [] },
]

// Run the production SQL against SQLite. Node 20 uses the project's existing
// SQLite dependency, newer supported versions can use the built-in engine.
function sharedDatabase() {
  let Engine
  try {
    Engine = require("node:sqlite").DatabaseSync
  } catch {
    Engine = require("better-sqlite3")
  }
  const sqlite = new Engine(":memory:")
  sqlite.exec("CREATE TABLE cache (id TEXT PRIMARY KEY, updated INTEGER NOT NULL, data TEXT NOT NULL)")
  return {
    prepare: vi.fn((query: string) => ({
      bind: (...args: (string | number)[]) => ({
        first: async <T>() => sqlite.prepare(query).get(...args) as T ?? null,
        run: async () => ({ meta: { changes: Number(sqlite.prepare(query).run(...args).changes) } }),
      }),
    })),
  }
}

function region(db: ReturnType<typeof sharedDatabase>) {
  const edges = new Map<string, Response>()
  return new EdgeCache({
    match: async request => edges.get(request.url)?.clone(),
    delete: async request => edges.delete(request.url),
    put: async (request, response) => {
      edges.set(request.url, response.clone())
    },
  }, new SharedXCache(db))
}

afterEach(() => {
  resetXAccountMemory()
  vi.restoreAllMocks()
})

it("retains a successful account across independent regions and shares its 429 cooldown", async () => {
  const db = sharedDatabase()
  const first = region(db)
  const second = region(db)
  const clock = vi.spyOn(Date, "now").mockReturnValue(now)
  await loadXAccount("OpenAI", first, async () => ({ items: [openAI] }))
  resetXAccountMemory()
  clock.mockReturnValue(now + 31 * minute)
  const blocked = vi.fn(async (): Promise<{ items: NewsItem[] }> => {
    throw Object.assign(new Error("rate limited"), { status: 429 })
  })
  const stale = await loadXAccount("OpenAI", second, blocked)
  expect(stale).toMatchObject({ items: [openAI], status: { status: "stale", updatedTime: now, nextRetryAt: now + 46 * minute } })
  resetXAccountMemory()
  expect(await loadXAccount("OpenAI", first, blocked, true)).toEqual(stale)
  expect(blocked).toHaveBeenCalledOnce()
})

it("shares a long X reset deadline across regions without blocking other endpoints", async () => {
  const db = sharedDatabase()
  const clock = vi.spyOn(Date, "now").mockReturnValue(now)
  const reset = now + 8 * 60 * minute
  const headers = new Headers({ "retry-after": "3600", "x-rate-limit-reset": String(reset / 1000) })
  expect(xRateLimitDeadline(new Headers({ "retry-after": new Date(reset).toUTCString() }), now)).toBe(reset)
  expect(xRateLimitDeadline(new Headers({ "retry-after": "invalid" }), now)).toBe(now)
  const fail = vi.fn(async () => {
    throw Object.assign(new Error("limited"), { response: { status: 429, headers } })
  })
  await expect(xRequestGuard(region(db))("timeline", "x-openai-embed", fail)).rejects.toMatchObject({ nextRetryAt: reset })
  resetXAccountMemory()
  clock.mockReturnValue(reset - 1)
  const attempt = vi.fn(async () => "ok")
  const guard = xRequestGuard(region(db))
  await expect(guard("timeline", "x-nolimitgains-embed", attempt)).rejects.toMatchObject({ issues: ["x-timeline:http-429"], nextRetryAt: reset })
  expect(attempt).not.toHaveBeenCalled()
  expect(await guard("publish", "x-thsottiaux-publish", attempt)).toBe("ok")
  clock.mockReturnValue(reset)
  expect(await guard("timeline", "x-nolimitgains-embed", attempt)).toBe("ok")
  expect(attempt).toHaveBeenCalledTimes(2)
})

it("allows only one region to collect within the one-minute lease", async () => {
  const db = sharedDatabase()
  const west = region(db)
  const east = region(db)
  const leases = await Promise.all([west.tryStartXCollection(now), east.tryStartXCollection(now)])
  expect(leases.filter(Boolean)).toHaveLength(1)
  expect(await east.tryStartXCollection(now + 59_999)).toBe(false)
  expect(await west.tryStartXCollection(now + 60_000)).toBe(true)
  expect(await west.tryStartXTranslation(now)).toBe(true)
  expect(await east.tryStartXTranslation(now)).toBe(false)
  expect((await east.get("translation-repair:twitter"))?.updated).toBe(now)
  expect(await east.tryStartXTranslation(now + 15 * minute)).toBe(true)
})

it("uses matching cached Chinese on hydration and rejects mismatched or older overlays", async () => {
  vi.spyOn(Date, "now").mockReturnValue(now)
  const db = sharedDatabase()
  const a = region(db)
  const b = region(db)
  await a.set("twitter", [tibo, openAI], statuses, now)
  const chinese = { ...openAI, title: "已有的中文译文" }
  await a.set("translation-result:twitter", [tibo, chinese], undefined, now)
  expect(await b.getEntire(["twitter"])).toEqual([expect.objectContaining({
    updated: now,
    items: [tibo, chinese],
    accountStatus: [...statuses, { handle: "nolimitgains", status: "unavailable", issues: [] }],
  })])
  await a.set("twitter", [tibo], undefined, now - 1)
  expect((await b.get("twitter"))?.items).toEqual([tibo, chinese])
  await a.set("translation-result:twitter", [tibo, { ...chinese, url: tibo.url }], undefined, now)
  expect((await b.get("twitter"))?.items).toEqual([tibo, openAI])
  await a.set("twitter", [tibo, openAI], statuses, now + 1)
  expect((await b.get("twitter"))?.items).toEqual([tibo, openAI])
})

it("recovers a third account from D1 even when a legacy two-account aggregate is already full", async () => {
  vi.spyOn(Date, "now").mockReturnValue(now)
  const db = sharedDatabase()
  const a = region(db)
  const b = region(db)
  const gains = { id: "3", url: "https://x.com/nolimitgains/status/3", title: "较早的消息", pubDate: now - 60 * minute }
  const items = Array.from({ length: 30 }, (_, i) => ({
    id: String(100 + i),
    title: "更新的消息",
    url: `https://x.com/${i < 15 ? "thsottiaux" : "OpenAI"}/status/${100 + i}`,
    pubDate: now - i * minute,
  }))
  await a.set("twitter", items, statuses, now)
  await a.set("twitter-account:nolimitgains", [gains, openAI], undefined, now - minute)
  const restored = await b.get("twitter")
  expect(restored?.items).toEqual([...items.slice(0, 29), gains])
  expect(restored?.accountStatus).toContainEqual({ handle: "nolimitgains", status: "stale", updatedTime: now - minute, issues: [] })
})

it("fills a partial aggregate from the matching account and expires each account on its own clock", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(now)
  const db = sharedDatabase()
  const a = region(db)
  const b = region(db)
  const older = now - 6 * 24 * 60 * minute
  await a.set("twitter-account:OpenAI", [openAI], undefined, older)
  await a.set("twitter", [tibo], [statuses[0], { handle: "OpenAI", status: "unavailable", nextRetryAt: now + minute, issues: ["x-openai:http-429"] }], now)
  const filled = await b.get("twitter")
  expect(filled?.items).toEqual([tibo, openAI])
  expect(filled?.accountStatus?.[1]).toMatchObject({ status: "stale", updatedTime: older, nextRetryAt: now + minute })
  await a.set("twitter", filled!.items, filled!.accountStatus, now)
  clock.mockReturnValue(now + 2 * 24 * 60 * minute)
  expect((await b.get("twitter"))?.items).toEqual([tibo])
  expect((await b.get("twitter"))?.accountStatus?.[1]).toMatchObject({ status: "unavailable" })
  clock.mockReturnValue(now + 8 * 24 * 60 * minute)
  expect(await a.getEntire(["twitter"])).toEqual([])
})

it("guards retry watermarks, keeps unrelated feeds on edge and falls back during database outages", async () => {
  vi.spyOn(Date, "now").mockReturnValue(now)
  const db = sharedDatabase()
  const a = region(db)
  const b = region(db)
  await a.set("reuters", [tibo])
  expect(await b.get("reuters")).toBeUndefined()
  expect(db.prepare).not.toHaveBeenCalled()
  const retry = { failures: 1, lastAttemptAt: now, nextRetryAt: now + 15 * minute, issues: ["source:http-429"] }
  await a.setRetry("twitter", retry)
  await b.clearRetry("twitter", now - 1)
  expect(await b.getRetry("twitter")).toEqual(retry)
  await b.clearRetry("twitter", now + 1)
  await a.setRetry("twitter", retry)
  expect(await a.getRetry("twitter")).toBeUndefined()
  await a.set("twitter", [tibo, openAI], statuses, now)
  db.prepare.mockImplementation(() => {
    throw new Error("offline")
  })
  expect((await a.get("twitter"))?.items).toEqual([tibo, openAI])
  await a.setRetry("twitter-account:OpenAI", retry)
  expect(await a.getRetry("twitter-account:OpenAI")).toEqual(retry)
})
