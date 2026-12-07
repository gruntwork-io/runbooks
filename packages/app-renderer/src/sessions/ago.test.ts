import { describe, expect, it } from "bun:test"
import { ago } from "./ago.ts"

const NOW = Date.UTC(2026, 10, 29, 12, 0, 0)
const MINUTE = 60_000

describe("ago", () => {
  it("says a time within a month relative to now, and a later one as just now", () => {
    expect(ago(NOW - 59_999, NOW)).toBe("just now")
    expect(ago(NOW + 10 * MINUTE, NOW)).toBe("just now")
    expect(ago(NOW - MINUTE, NOW)).toBe("1 minute ago")
    expect(ago(NOW - 59 * MINUTE, NOW)).toBe("59 minutes ago")
    expect(ago(NOW - 60 * MINUTE, NOW)).toBe("1 hour ago")
    expect(ago(NOW - 24 * 60 * MINUTE, NOW)).toBe("yesterday")
    expect(ago(NOW - 3 * 24 * 60 * MINUTE, NOW)).toBe("3 days ago")
    expect(ago(NOW - 29 * 24 * 60 * MINUTE, NOW)).toBe("29 days ago")
  })

  it("says a time a month or more ago as its date, where the person is", () => {
    expect(ago(NOW - 30 * 24 * 60 * MINUTE, NOW, "UTC")).toBe("Oct 30, 2026")
    expect(ago(Date.UTC(2025, 0, 15, 12), NOW, "UTC")).toBe("Jan 15, 2025")
    // Noon UTC is the next day at UTC+14, and the same day's 01:00 at UTC-11.
    expect(ago(NOW - 30 * 24 * 60 * MINUTE, NOW, "Pacific/Kiritimati")).toBe("Oct 31, 2026")
    expect(ago(Date.UTC(2025, 0, 15, 12), NOW, "Pacific/Pago_Pago")).toBe("Jan 15, 2025")
    // Without one, the machine's: the same date as a formatter there gives.
    const at = NOW - 30 * 24 * 60 * MINUTE
    expect(ago(at, NOW)).toBe(new Intl.DateTimeFormat("en", { dateStyle: "medium" }).format(at))
  })
})
