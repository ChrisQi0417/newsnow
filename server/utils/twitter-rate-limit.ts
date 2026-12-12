import type { XAccountStore } from "./twitter-account-cache"
import { SourceRetryBaseDelay, SourceRetryMaxDelay, XRateLimitMaxDelay, parseSourceRetryState } from "./source-retry"
import type { SourceRetryState } from "./source-retry"
import { SourceUnavailableError, sourceFailure } from "./source-failure"

type Endpoint = "timeline" | "publish"
export const xLimitKeys = { timeline: "twitter-limit:timeline", publish: "twitter-limit:publish" } as const
const limits = new Map<Endpoint, SourceRetryState>()

export class XRateLimitError extends SourceUnavailableError {
  constructor(issue: string, readonly nextRetryAt: number) {
    super([issue])
  }
}

export function resetXLimits() {
  limits.clear()
}

export function xRateLimitDeadline(headers: Headers | undefined, now: number) {
  const delay = headers?.get?.("retry-after")?.trim()
  const retry = delay && /^\d+$/.test(delay) ? now + Number(delay) * 1000 : Date.parse(delay ?? "")
  const reset = Number(headers?.get?.("x-rate-limit-reset")) * 1000
  return Math.min(now + XRateLimitMaxDelay, Math.max(now, Number.isFinite(retry) ? retry : 0, Number.isFinite(reset) ? reset : 0))
}

/**
 * One shared cooldown per public X endpoint, independent of account caches.
 * Read each marker at most once per collection, including multi-post batches.
 */
export function xRequestGuard(store?: XAccountStore) {
  const checked = new Map<Endpoint, Promise<void>>()
  async function read(endpoint: Endpoint) {
    try {
      const stored = parseSourceRetryState(await store?.getRetry?.(xLimitKeys[endpoint]))
      if (stored && stored.nextRetryAt > (limits.get(endpoint)?.nextRetryAt ?? 0)) limits.set(endpoint, stored)
    } catch { /* An instance still honors its local cooldown. */ }
  }
  return async <T>(endpoint: Endpoint, stage: string, request: () => Promise<T>): Promise<T> => {
    if (!checked.has(endpoint)) checked.set(endpoint, read(endpoint))
    await checked.get(endpoint)
    const previous = limits.get(endpoint)
    if (previous && previous.nextRetryAt > Date.now()) throw new XRateLimitError(`x-${endpoint}:http-429`, previous.nextRetryAt)
    try {
      const result = await request()
      if (previous && limits.get(endpoint) === previous) {
        limits.delete(endpoint)
        try {
          await store?.clearRetry?.(xLimitKeys[endpoint], Date.now())
        } catch { /* Already expired. */ }
      }
      return result
    } catch (error) {
      const issue = sourceFailure(stage, error)
      if (!issue.endsWith(":http-429")) throw error
      const now = Date.now()
      const headers = (error as { response?: { headers?: Headers } })?.response?.headers
      const failures = Math.min(6, (previous?.failures ?? 0) + 1)
      const nextRetryAt = Math.max(now + Math.min(SourceRetryMaxDelay, SourceRetryBaseDelay * 2 ** (failures - 1)), xRateLimitDeadline(headers, now), limits.get(endpoint)?.nextRetryAt ?? 0)
      const state = { failures, lastAttemptAt: now, nextRetryAt, issues: [issue] }
      limits.set(endpoint, state)
      try {
        await store?.setRetry?.(xLimitKeys[endpoint], state, now)
      } catch { /* Keep the local marker. */ }
      throw new XRateLimitError(issue, nextRetryAt)
    }
  }
}
