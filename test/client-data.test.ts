import { beforeEach, describe, expect, it } from "vitest"
import { cacheSources, completeSourceRefresh, failSourceRefresh, refetchSources, requestSourceRefresh, resetSourceRefreshState, scheduleSourceAutoRefresh, scheduleSourceTranslationRepair, shouldRepairCachedTranslation, sourceNeedsRefresh, sourceRefreshInterval, withSourceRequestLimit } from "../src/utils/data"

beforeEach(() => {
  cacheSources.clear()
  resetSourceRefreshState()
})

it("repairs only eligible incomplete caches without changing the media schedule", () => {
  const id = "reuters" as const
  const since = 15 * 60_000
  const updatedTime = 1000
  const incomplete = { id, status: "cache" as const, items: [], updatedTime, translationComplete: false }
  const expired = updatedTime + sourceRefreshInterval(id)
  expect(shouldRepairCachedTranslation(incomplete, updatedTime + since - 1)).toBe(false)
  expect(shouldRepairCachedTranslation(incomplete, updatedTime + since)).toBe(true)
  expect(shouldRepairCachedTranslation({ ...incomplete, translationComplete: true }, updatedTime + since)).toBe(false)
  expect(shouldRepairCachedTranslation(incomplete, expired)).toBe(false)
  expect(shouldRepairCachedTranslation({ ...incomplete, nextRetryAt: expired + since }, expired)).toBe(true)
  expect(scheduleSourceTranslationRepair(id, expired)).toBe(true)
  expect(scheduleSourceTranslationRepair(id, expired + since - 1)).toBe(false)
  expect(scheduleSourceAutoRefresh(id, expired)).toBe(true)
  expect(refetchSources.has(id)).toBe(false)
  expect(scheduleSourceTranslationRepair(id, expired + since)).toBe(true)
})

describe("automatic source refresh", () => {
  it("respects the server cooldown for both manual and automatic refresh", () => {
    cacheSources.set("reuters", { id: "reuters", status: "cache", items: [], updatedTime: 1000, nextRetryAt: 901000 })
    expect(requestSourceRefresh("reuters", 2000)).toBe(false)
    expect(scheduleSourceAutoRefresh("reuters", 2000)).toBe(false)
    expect(refetchSources.size).toBe(0)
    expect(requestSourceRefresh("reuters", 901000)).toBe(true)
  })
  it("throttles consecutive manual refreshes after the previous one completes", () => {
    expect(requestSourceRefresh("weather", 1000)).toBe(true)
    completeSourceRefresh("weather", 1200)
    expect(requestSourceRefresh("weather", 2000)).toBe(false)
    expect(requestSourceRefresh("weather", 61_000)).toBe(true)
  })
  it("schedules stale sources without forcing an upstream refresh", () => {
    expect(scheduleSourceAutoRefresh("weather", 1000)).toBe(true)
    expect(refetchSources.has("weather")).toBe(false)
  })

  it("respects the configured refresh cadence", () => {
    const interval = sourceRefreshInterval("weather")
    expect(scheduleSourceAutoRefresh("weather", 1000)).toBe(true)
    completeSourceRefresh("weather", 1000)

    expect(scheduleSourceAutoRefresh("weather", interval + 999)).toBe(false)
    expect(refetchSources.has("weather")).toBe(false)
    expect(scheduleSourceAutoRefresh("weather", interval + 1000)).toBe(true)
    expect(refetchSources.has("weather")).toBe(false)
  })

  it("does not duplicate a refresh that is still queued", () => {
    expect(requestSourceRefresh("weather", 1000)).toBe(true)
    expect(scheduleSourceAutoRefresh("weather", 120_000)).toBe(false)
    expect(requestSourceRefresh("weather", 120_000)).toBe(false)
    completeSourceRefresh("weather", 120_000)
    expect(scheduleSourceAutoRefresh("weather", sourceRefreshInterval("weather") + 120_000)).toBe(true)
  })

  it("allows a failed refresh to retry after the cooldown", () => {
    expect(requestSourceRefresh("weather", 1000)).toBe(true)
    failSourceRefresh("weather")

    expect(scheduleSourceAutoRefresh("weather", sourceRefreshInterval("weather") + 1000)).toBe(true)
  })

  it("keeps other queued refreshes when a manual refresh is requested", () => {
    scheduleSourceAutoRefresh("weather", 1000)
    expect(requestSourceRefresh("markets", 1000)).toBe(true)

    expect(refetchSources).toEqual(new Set(["markets"]))
    expect(scheduleSourceAutoRefresh("markets", 2000)).toBe(false)
  })

  it("checks freshness against each source's effective interval", () => {
    const interval = sourceRefreshInterval("weather")
    expect(sourceNeedsRefresh("weather", 10_000, 10_000 + interval - 1)).toBe(false)
    expect(sourceNeedsRefresh("weather", 10_000, 10_000 + interval)).toBe(true)
    expect(sourceNeedsRefresh("weather", undefined)).toBe(true)
  })
})

describe("source request limiter", () => {
  it("allows at most one source request at once", async () => {
    let active = 0
    let maxActive = 0
    const results = await Promise.all(Array.from({ length: 2 }, (_, index) => withSourceRequestLimit(async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise(resolve => setTimeout(resolve, 15))
      active -= 1
      return index
    })))

    expect(results).toEqual([0, 1])
    expect(maxActive).toBe(1)
  })
})
