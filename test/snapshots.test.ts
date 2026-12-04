import { afterEach, describe, expect, it, vi } from "vitest"
import type { SourceResponse } from "../shared/types"
import { parseSourceSnapshot, readSourceSnapshot, rememberSourceResponse } from "../src/utils/snapshots"
import { reconcileTwitterSnapshot, twitterSnapshotRetention } from "../src/utils/twitter-snapshot"

const snapshot = { id: "reuters", updatedTime: 1_000_000, items: [{ id: "1", title: "News", url: "https://reuters.com/article/1" }] }
describe("local news snapshots", () => {
  it("preserves the actual retrieval time and marks restored data as cache", () => {
    expect(parseSourceSnapshot(JSON.stringify(snapshot), "reuters", 2_000_000)).toMatchObject({ ...snapshot, status: "cache" })
  })
  it.each([true, false])("preserves a boolean translationComplete=%s for repair scheduling", (translationComplete) => {
    expect(parseSourceSnapshot(JSON.stringify({ ...snapshot, translationComplete }), "reuters", 2_000_000)?.translationComplete).toBe(translationComplete)
  })
  it.each(["false", 0, null, {}])("ignores malformed translation status %j", (translationComplete) => {
    expect(parseSourceSnapshot(JSON.stringify({ ...snapshot, translationComplete }), "reuters", 2_000_000)?.translationComplete).toBeUndefined()
  })
  it("rejects weather, mismatched sources, expired and future snapshots", () => {
    expect(parseSourceSnapshot(JSON.stringify({ ...snapshot, id: "weather" }), "weather", 2_000_000)).toBeUndefined()
    expect(parseSourceSnapshot(JSON.stringify(snapshot), "ai", 2_000_000)).toBeUndefined()
    expect(parseSourceSnapshot(JSON.stringify(snapshot), "reuters", 100_000_000)).toBeUndefined()
    expect(parseSourceSnapshot(JSON.stringify(snapshot), "reuters", 500_000)).toBeUndefined()
  })
  it("rejects corrupt storage and unsafe article URLs", () => {
    expect(parseSourceSnapshot("{broken", "reuters")).toBeUndefined()
    expect(parseSourceSnapshot(JSON.stringify({ ...snapshot, items: [null, { id: "2", title: "Bad", url: "javascript:alert(1)" }] }), "reuters", 2_000_000)?.items).toEqual([])
  })
})

describe("client X account snapshot recovery", () => {
  const now = Date.UTC(2026, 11, 2)
  const tibo = { id: "2", url: "https://x.com/thsottiaux/status/2", title: "今日消息", pubDate: now - 2000 }
  const openai = { id: "1", url: "https://x.com/OpenAI/status/1", title: "已翻译的公告", pubDate: now - 5000, extra: { hover: "原文：Official announcement\n来源：X 官方账号" } }
  const collected = now - 2 * 60 * 60_000
  const gains = { id: "4", url: "https://x.com/nolimitgains/status/4", title: "已翻译的帖子", pubDate: now - 6000, extra: { hover: "原文：Original post\n来源：X 账号 @nolimitgains" } }
  const full: SourceResponse = { id: "twitter", status: "success", updatedTime: collected, items: [tibo, openai], accountStatus: [
    { handle: "OpenAI", status: "success", updatedTime: collected, issues: [] },
    { handle: "thsottiaux", status: "success", updatedTime: collected, issues: [] },
  ] }
  const limited: SourceResponse = { id: "twitter", status: "cache", updatedTime: now, items: [tibo], partial: true, accountStatus: [
    { handle: "OpenAI", status: "unavailable", nextRetryAt: now + 900_000, issues: ["x-openai-embed:http-429"] },
    { handle: "thsottiaux", status: "success", updatedTime: now, issues: [] },
  ] }
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("hydrates from disk before a partial response replaces it, survives reload and replaces old posts after recovery", () => {
    vi.spyOn(Date, "now").mockReturnValue(now + 10)
    const storage = new Map<string, string>()
    vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value) })
    rememberSourceResponse(full)
    const partial = rememberSourceResponse(limited)
    expect(partial.items).toEqual([tibo, openai])
    const stale = { ...limited.accountStatus![0], status: "stale", updatedTime: collected }
    expect(partial.accountStatus).toContainEqual(stale)
    const reopened = readSourceSnapshot("twitter")
    expect(reopened).toMatchObject({ partial: true, status: "cache", accountStatus: partial.accountStatus, items: [tibo, openai] })
    expect(rememberSourceResponse({ ...limited, updatedTime: now + 1 }, reopened).accountStatus).toContainEqual(stale)
    expect(rememberSourceResponse(limited, limited).items).toContainEqual(openai)
    const replacement = { ...openai, url: "https://x.com/OpenAI/status/3", id: "3" }
    const recovered = rememberSourceResponse({ ...full, items: [tibo, replacement], updatedTime: now + 2, accountStatus: full.accountStatus!.map(entry => ({ ...entry, updatedTime: now })) }, partial)
    expect(recovered).toMatchObject({ partial: true, items: [tibo, replacement] })
    expect(recovered.accountStatus).toContainEqual({ handle: "nolimitgains", status: "unavailable", issues: [] })
    const complete = rememberSourceResponse({
      ...recovered,
      updatedTime: now + 3,
      items: [tibo, replacement, gains],
      accountStatus: [...full.accountStatus!.map(entry => ({ ...entry, updatedTime: now })), { handle: "nolimitgains", status: "success", updatedTime: now, issues: [] }],
    }, recovered)
    expect(complete).toMatchObject({ partial: false, items: [tibo, replacement, gains] })
    expect(readSourceSnapshot("twitter")?.items).toEqual(complete.items)
  })

  it("keeps the third account's translation and retrieval time during a partial refresh", () => {
    const old = { ...full, items: [...full.items, gains] }
    const fresh = reconcileTwitterSnapshot({ ...full, updatedTime: now, items: [...full.items, { ...gains, title: "Original post" }] }, old, now)
    expect(fresh.items).toContainEqual(gains)
    expect(fresh.translationComplete).toBe(true)
    const partial = reconcileTwitterSnapshot(limited, old, now)
    expect(partial.accountStatus).toContainEqual({ handle: "nolimitgains", status: "stale", updatedTime: collected, issues: [] })
    expect(partial.items).toContainEqual(gains)
  })

  it("keeps an existing Chinese title for the same post, including an out-of-order hydration", () => {
    const untranslated = { ...openai, title: "Official announcement" }
    const latest = { ...full, updatedTime: now, items: [untranslated], accountStatus: [{ ...full.accountStatus![0], updatedTime: now }] }
    for (const result of [reconcileTwitterSnapshot(latest, full, now), reconcileTwitterSnapshot(full, latest, now)]) {
      expect(result.updatedTime).toBe(now)
      expect(result.items.find(item => item.id === openai.id)?.title).toBe(openai.title)
      expect(result.translationComplete).toBe(true)
    }
  })

  it("expires each account from its original retrieval date despite repeated partial updates", () => {
    const stale = reconcileTwitterSnapshot(limited, full, now)
    const expired = collected + twitterSnapshotRetention + 1
    const freshTibo = { ...limited, updatedTime: expired, accountStatus: [limited.accountStatus![0], { ...limited.accountStatus![1], updatedTime: expired }] }
    const result = reconcileTwitterSnapshot(freshTibo, stale, expired)
    expect(result.items).toEqual([tibo])
    expect(result.accountStatus).toContainEqual(limited.accountStatus![0])
    expect(parseSourceSnapshot(JSON.stringify({ ...stale, updatedTime: expired }), "twitter", expired)?.items).toEqual([tibo])
  })

  it("does not restore a translation when the source text changed on the same URL or the original is missing", () => {
    const changed = { ...openai, title: "Edited announcement", extra: { hover: "来源：X 官方账号" } }
    const next = { ...full, updatedTime: now, items: [changed] }
    const result = reconcileTwitterSnapshot(next, full, now)
    expect(result.items).toContainEqual(changed)
    expect(result.translationComplete).toBe(false)
    const unverified = { ...openai, extra: { hover: "来源：X 官方账号" } }
    const original = { ...changed, title: "Official announcement" }
    expect(reconcileTwitterSnapshot({ ...next, items: [original] }, { ...full, items: [unverified] }, now).items).toContainEqual(original)
  })

  it("only restores exact account post URLs and supports snapshots predating account metadata", () => {
    const spoof = { ...openai, url: "https://example.org/OpenAI/status/1" }
    expect(reconcileTwitterSnapshot(limited, { ...full, items: [spoof] }, now).items).toEqual([tibo])
    expect(reconcileTwitterSnapshot(limited, { ...full, accountStatus: undefined }, now).accountStatus).toContainEqual({
      ...limited.accountStatus![0],
      status: "stale",
      updatedTime: collected,
    })
  })
})
