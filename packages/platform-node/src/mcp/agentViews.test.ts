import { describe, expect, it } from "bun:test"
import { AGENT_RESULTS, markedJson } from "./agentViews.ts"

describe("markedJson", () => {
  it("marks each string and each key, however deep, and leaves a number, a boolean and null alone", () => {
    expect(
      markedJson({
        "a\u200b": ["b\u202e", { c: "d\u{e0041}", n: 1, t: true, z: null }],
      }),
    ).toEqual({
      "a[U+200B]": ["b[U+202E]", { c: "d[U+E0041]", n: 1, t: true, z: null }],
    })
  })

  it("changes nothing in a result it already marked", () => {
    const once = markedJson({ "a\u200b": "b\u202e" })
    expect(markedJson(once)).toEqual(once)
  })

  it("keeps two keys that mark alike as two, the later one's name ending in (2)", () => {
    expect(markedJson({ "a\u200b": 1, "a[U+200B]": 2 })).toEqual({
      "a[U+200B]": 1,
      "a[U+200B] (2)": 2,
    })
  })
})

// What an agent's tools give of a task's plan (`AGENT_RESULTS`): each string
// marked, and the summary cut to fit once the marks have lengthened it, to a
// limit these tests hold to the character.
const NONE = { add: 0, change: 0, destroy: 0, replace: 0, import: 0, forget: 0, move: 0 }

/** The plan summary of one unit named `u` and U+202E, listing a resource for each of `addresses`. */
const summaryOf = (addresses: ReadonlyArray<string>) => ({
  units: [
    {
      name: "u\u202e",
      planned: true,
      counts: { ...NONE, add: addresses.length },
      resources: addresses.map((address) => ({ address, action: "create", attributes: [] })),
      outputs: [],
    },
  ],
  totals: { ...NONE, add: addresses.length },
})

/**
 * A summary whose JSON, with its one U+202E written as the mark `[U+202E]`
 * (7 characters longer), is `marked` characters: addresses of 4,000
 * characters, the last one as long as it takes.
 */
const summaryMarkedAt = (marked: number) => {
  const target = marked - "[U+202E]".length + "\u202e".length
  const addresses: string[] = []
  const lengthWith = (last: string) => JSON.stringify(summaryOf([...addresses, last])).length
  while (lengthWith("a".repeat(4_000)) < target) addresses.push("a".repeat(4_000))
  addresses.push("a".repeat(target - lengthWith("")))
  return summaryOf(addresses)
}

/** What get_block and wait_for_block give of a task whose plan is `summary`. */
const given = (summary: ReturnType<typeof summaryOf>) => {
  const block = { class: "task", plan: { summary } }
  const got = AGENT_RESULTS.GetBlock?.project?.(block) as { plan: { summary: typeof summary } }
  const waited = AGENT_RESULTS.WaitForBlock?.project?.({ block, timedOut: false }) as {
    block: typeof got
  }
  return { got: got.plan.summary, waited: waited.block.plan.summary }
}

describe("a task's plan, as an agent's tools give it", () => {
  it("is given whole, its marks written, at 1,048,576 characters of JSON with them", () => {
    const { got, waited } = given(summaryMarkedAt(1_048_576))
    for (const summary of [got, waited]) {
      expect(JSON.stringify(summary).length).toBe(1_048_576)
      expect(summary.units[0]?.name).toBe("u[U+202E]")
      expect(summary.units[0]?.resources.length).toBeGreaterThan(250)
      expect(summary).not.toHaveProperty("omittedUnits")
      expect(summary.units[0]).not.toHaveProperty("omittedResources")
    }
  })

  it("is cut, the totals whole, at 1,048,577", () => {
    const { got, waited } = given(summaryMarkedAt(1_048_577))
    for (const summary of [got, waited]) {
      expect(JSON.stringify(summary).length).toBeLessThanOrEqual(1_048_576)
      expect(summary.units[0]?.name).toBe("u[U+202E]")
      expect(summary.totals.add).toBe(got.totals.add)
      expect(summary.units[0]?.resources).toHaveLength(0)
      expect(summary.units[0]).toHaveProperty("omittedResources")
    }
  })
})
