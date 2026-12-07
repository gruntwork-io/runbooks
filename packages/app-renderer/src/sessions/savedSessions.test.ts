import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { SavedSessionSummary } from "@runbooks/core/protocol"
import { groupByRunbook } from "./savedSessions.ts"

const at = "2026-11-29T10:00:00.000Z"
const saved = (session: string, name: string, path: string) =>
  Schema.decodeUnknownSync(Schema.toCodecJson(SavedSessionSummary))({
    session,
    name,
    path,
    createdAt: at,
    usedAt: at,
    open: false,
    runbookFound: true,
  })

// As the engine lists them: the most recently used first.
const LISTED = [
  saved("s1", "calm-cedar", "/work/network/runbook.mdx"),
  saved("s2", "brave-badger", "/work/deploy/runbook.mdx"),
  saved("s3", "quiet-otter", "/work/network/runbook.mdx"),
  saved("s4", "swift-heron", "/work/Moved/runbook.mdx"),
]

const shape = (groups: ReturnType<typeof groupByRunbook>) =>
  groups.map(({ path, sessions }) => [path, sessions.map(({ name }) => name)])

describe("the Sessions dialog's groups", () => {
  it("groups by runbook in the order the engine lists, the shown runbook's first", () => {
    expect(shape(groupByRunbook(LISTED, "", "/work/deploy/runbook.mdx"))).toEqual([
      ["/work/deploy/runbook.mdx", ["brave-badger"]],
      ["/work/network/runbook.mdx", ["calm-cedar", "quiet-otter"]],
      ["/work/Moved/runbook.mdx", ["swift-heron"]],
    ])
    expect(shape(groupByRunbook(LISTED, "", undefined))).toEqual([
      ["/work/network/runbook.mdx", ["calm-cedar", "quiet-otter"]],
      ["/work/deploy/runbook.mdx", ["brave-badger"]],
      ["/work/Moved/runbook.mdx", ["swift-heron"]],
    ])
  })

  it("keeps the sessions whose name or runbook has the filter in it, ignoring case and spaces around it", () => {
    expect(shape(groupByRunbook(LISTED, "  moved ", undefined))).toEqual([
      ["/work/Moved/runbook.mdx", ["swift-heron"]],
    ])
    expect(shape(groupByRunbook(LISTED, "OTTER", "/work/deploy/runbook.mdx"))).toEqual([
      ["/work/network/runbook.mdx", ["quiet-otter"]],
    ])
    expect(groupByRunbook(LISTED, "nothing", undefined)).toEqual([])
  })
})
