const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" })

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
