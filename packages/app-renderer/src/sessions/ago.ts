/**
 * When something happened, as a person says it, as today's app's
 * web/src/lib/relativeTime.ts says it.
 */
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" })

/**
 * When `at` was, relative to `now` within a month ("just now", "5 minutes
 * ago", "yesterday", "3 days ago"), and as a date before that: the date in
 * `timeZone`, an IANA name, or where the person is without it. A time in
 * the future, from a clock that moved back, counts as just now.
 */
export function ago(at: number, now: number, timeZone?: string): string {
  const elapsed = now - at
  if (elapsed < MINUTE) return "just now"
  if (elapsed < HOUR) return relative.format(-Math.floor(elapsed / MINUTE), "minute")
  if (elapsed < DAY) return relative.format(-Math.floor(elapsed / HOUR), "hour")
  if (elapsed < 30 * DAY) return relative.format(-Math.floor(elapsed / DAY), "day")
  return new Intl.DateTimeFormat("en", {
    dateStyle: "medium",
    ...(timeZone === undefined ? {} : { timeZone }),
  }).format(at)
}
