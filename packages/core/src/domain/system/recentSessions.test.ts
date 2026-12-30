import { describe, expect, it } from "bun:test"
import { DateTime, Schema } from "effect"
import { type SavedSessionSummary, SessionId, SessionName } from "../../engine/protocol.ts"
import {
  listedNameOf,
  MAX_RECENT_SESSIONS,
  recentSessionsOf,
  runbookNameOf,
} from "./recentSessions.ts"

const sessionName = Schema.decodeSync(SessionName)

describe("runbookNameOf", () => {
  it("is the folder of a runbook.mdx or runbook.md, whichever separator the path has", () => {
    for (const [file, name] of [
      ["/work/deploy/runbook.mdx", "deploy"],
      ["/work/deploy/runbook.md", "deploy"],
      ["/work/deploy/RUNBOOK.MDX", "deploy"],
      ["C:\\work\\network\\runbook.mdx", "network"],
      ["C:\\work/mixed\\runbook.mdx", "mixed"],
      ["deploy/runbook.mdx", "deploy"],
    ] as const)
      expect([file, runbookNameOf(file)]).toEqual([file, name])
  })

  it("is the file's own name for any other file", () => {
    for (const [file, name] of [
      ["/work/notes.md", "notes.md"],
      ["/work/deploy/steps.mdx", "steps.mdx"],
      ["/work/deploy/my-runbook.mdx", "my-runbook.mdx"],
      ["C:\\work\\guide.mdx", "guide.mdx"],
    ] as const)
      expect([file, runbookNameOf(file)]).toEqual([file, name])
  })

  it("is the file's name when a runbook.mdx has no folder to name it", () => {
    for (const file of ["runbook.mdx", "/runbook.mdx", "\\runbook.md"])
      expect([file, runbookNameOf(file)]).toEqual([file, file.replace(/^[\\/]/, "")])
  })
})

describe("listedNameOf", () => {
  it("is the title, with the folder's name beside it", () => {
    expect(listedNameOf({ path: "/work/deploy/runbook.mdx", title: "Deploy it" })).toEqual({
      name: "Deploy it",
      folder: "deploy",
    })
    expect(listedNameOf({ path: "/work/notes.md", title: "Notes" })).toEqual({
      name: "Notes",
      folder: "notes.md",
    })
  })

  it("is the folder's name alone for a runbook with no title or one that is that name", () => {
    for (const title of [undefined, "deploy"])
      expect(listedNameOf({ path: "/work/deploy/runbook.mdx", title })).toEqual({
        name: "deploy",
        folder: undefined,
      })
  })
})

describe("recentSessionsOf", () => {
  const session = (n: number, runbookFound = true): SavedSessionSummary => ({
    session: Schema.decodeSync(SessionId)(`00000000-0000-7000-8000-${String(n).padStart(12, "0")}`),
    name: sessionName(`session-${n}`),
    path: `/work/r${n}/runbook.mdx`,
    createdAt: DateTime.makeUnsafe("2026-12-01T09:00:00Z"),
    usedAt: DateTime.makeUnsafe("2026-12-01T10:00:00Z"),
    runbookFound,
  })

  it("keeps the engine's order, which is last used first", () => {
    expect(recentSessionsOf([session(3), session(1), session(2)]).map(({ name }) => name)).toEqual([
      sessionName("session-3"),
      sessionName("session-1"),
      sessionName("session-2"),
    ])
  })

  it("leaves out a session whose runbook is gone, and counts none of them against the limit", () => {
    const gone = Array.from({ length: 5 }, (_, n) => session(100 + n, false))
    const found = Array.from({ length: MAX_RECENT_SESSIONS }, (_, n) => session(n))
    const listed = recentSessionsOf([...gone, ...found])
    expect(listed).toEqual(found)
  })

  it("takes the first MAX_RECENT_SESSIONS, and all of a shorter list", () => {
    const many = Array.from({ length: MAX_RECENT_SESSIONS + 3 }, (_, n) => session(n))
    expect(recentSessionsOf(many)).toEqual(many.slice(0, MAX_RECENT_SESSIONS))
    expect(recentSessionsOf(many.slice(0, 2))).toEqual(many.slice(0, 2))
    expect(recentSessionsOf([])).toEqual([])
  })
})
