import { describe, expect, it } from "vitest"
import { waves } from "../components/StackRun"

const unit = (name: string, dependencies: string[] = []) => ({ name, dependencies }) as never

describe("waves", () => {
  it("groups units by when they apply, each wave naming the units it follows", () => {
    const result = waves([
      unit("group"),
      unit("account", ["group"]),
      unit("sso", ["group"]),
      unit("budget", ["account"]),
    ])
    expect(
      result.map((w) => ({
        after: w.after,
        names: w.members.map((u) => (u as { name: string }).name),
      })),
    ).toEqual([
      { after: [], names: ["group"] },
      { after: ["group"], names: ["account", "sso"] },
      { after: ["account"], names: ["budget"] },
    ])
  })

  it("ignores a dependency outside the stack", () => {
    expect(waves([unit("a", ["elsewhere"])]).map((w) => w.after)).toEqual([[]])
  })
})
