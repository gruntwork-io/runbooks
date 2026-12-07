import { describe, expect, it } from "bun:test"
import { DateTime } from "effect"
import type { LogLine } from "@runbooks/core/protocol"
import { logFile, logFileName, structuredLog } from "./download.ts"

// The files a run's log downloads as. Today's tests (web/src/lib/logs.test.ts)
// are their specification; logView.test.tsx saves them from the view.

/** When the engine took the line at `index`: a second after the one before it. */
const at = (index: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 4, 10, 0, index))

/** `at(index)` as the JSON download writes it. */
const time = (index: number) => `2026-12-04T10:00:0${index}.000Z`

const lines = (...texts: string[]): ReadonlyArray<LogLine> =>
  texts.map((text, index) => ({ stream: "stdout", text, at: at(index) }))

describe("structuredLog", () => {
  const BLOCK = "test-block"

  it("reads [TIMESTAMP] [LEVEL] Message, timed when the engine took the line, not by its text", () => {
    expect(structuredLog(lines("[2026-01-04T12:30:00Z] [INFO]  Hello world"), BLOCK)).toEqual([
      { timestamp: time(0), level: "INFO", message: "Hello world", block_id: BLOCK },
    ])
  })

  it("reads [LEVEL] Message, for each level the log helpers write, each timed when the engine took it", () => {
    expect(
      structuredLog(lines("[INFO]  one", "[WARN] two", "[ERROR] three", "[DEBUG] four"), BLOCK),
    ).toEqual([
      { timestamp: time(0), level: "INFO", message: "one", block_id: BLOCK },
      { timestamp: time(1), level: "WARN", message: "two", block_id: BLOCK },
      { timestamp: time(2), level: "ERROR", message: "three", block_id: BLOCK },
      { timestamp: time(3), level: "DEBUG", message: "four", block_id: BLOCK },
    ])
  })

  it("writes a level in upper case", () => {
    expect(structuredLog(lines("[info] a", "[Warn] b"), BLOCK).map((e) => e.level)).toEqual([
      "INFO",
      "WARN",
    ])
  })

  it("adds a line in neither format to the entry before it", () => {
    const entries = structuredLog(
      lines(
        "[INFO]  Starting process",
        "  Additional detail line 1",
        "  Additional detail line 2",
        "[INFO]  Next entry",
      ),
      BLOCK,
    )
    expect(entries.map((e) => e.message)).toEqual([
      "Starting process\n  Additional detail line 1\n  Additional detail line 2",
      "Next entry",
    ])
    // An entry keeps the time of the line that started it.
    expect(entries.map((e) => e.timestamp)).toEqual([time(0), time(3)])
  })

  it("starts an INFO entry with lines in neither format before any entry", () => {
    expect(structuredLog(lines("=========", "  Banner text", "========="), BLOCK)).toEqual([
      {
        timestamp: time(0),
        level: "INFO",
        message: "=========\n  Banner text\n=========",
        block_id: BLOCK,
      },
    ])
  })

  it("reads a line with newlines in it as that many lines, leaving out blank ones", () => {
    const entries = structuredLog(
      lines(
        "=========================================\n  Runbooks Logging Demo\n=========================================\n\n[INFO]  This is an informational message\n[WARN]  This is a warning message\n[ERROR] This is an error message",
      ),
      BLOCK,
    )
    expect(entries.map(({ level, message }) => [level, message])).toEqual([
      [
        "INFO",
        "=========================================\n  Runbooks Logging Demo\n=========================================",
      ],
      ["INFO", "This is an informational message"],
      ["WARN", "This is a warning message"],
      ["ERROR", "This is an error message"],
    ])
    expect(
      structuredLog(lines("[INFO]  Message 1", "", "   ", "[INFO]  Message 2"), BLOCK),
    ).toHaveLength(2)
  })

  it("takes out colour codes before it reads a line, and keeps emoji", () => {
    expect(
      structuredLog(
        lines("\x1b[32m[INFO]  ✅ Colored message\x1b[0m", "[ERROR] ❌ Failed!"),
        BLOCK,
      ).map((e) => e.message),
    ).toEqual(["✅ Colored message", "❌ Failed!"])
  })
})

describe("logFile", () => {
  it("writes the raw log as its lines, without colour codes, one to a line", () => {
    expect(logFile(lines("\x1b[32mgreen\x1b[0m", "", "plain"), "b", "raw")).toBe("green\n\nplain")
  })

  it("writes the structured log as its entries in JSON", () => {
    expect(JSON.parse(logFile(lines("[WARN] careful"), "b", "json"))).toEqual([
      { timestamp: time(0), level: "WARN", message: "careful", block_id: "b" },
    ])
  })

  it("keeps a link's text, in either format, as the log view shows it", () => {
    const linked = lines(
      "[INFO] see \x1b]8;;http://a\x1b\\docs\x1b]8;;\x1b\\ and \x1b]8;;http://b\x1b\\more\x1b]8;;\x1b\\ end",
    )
    expect(logFile(linked, "b", "raw")).toBe("[INFO] see docs and more end")
    expect(JSON.parse(logFile(linked, "b", "json"))).toEqual([
      { timestamp: time(0), level: "INFO", message: "see docs and more end", block_id: "b" },
    ])
  })
})

describe("logFileName", () => {
  it("names the block and when, with the format's extension", () => {
    const now = new Date("2026-01-04T12:30:05.123Z")
    expect(logFileName("my-block", "raw", now)).toBe(
      "runbook-my-block-2026-01-04T12-30-05-123Z.log",
    )
    expect(logFileName("my-block", "json", now)).toBe(
      "runbook-my-block-2026-01-04T12-30-05-123Z.json",
    )
  })
})
