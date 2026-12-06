import { describe, it, expect } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  hasChanges,
  mergeFileSummaries,
  parseRunReport,
  summarizeFile,
  summarizePlan,
  summarizePlanDir,
  unitNameOf,
  type PlanDirFile,
  type PlanUnit,
} from "./summary.ts"

// Real plans, from the two steps of testdata/feature-demos/terragrunt-plan:
// its stack applied, then `terragrunt run --all --json-out-dir <dir>
// --report-file <dir>/report.json -- plan` with PLAN_DEMO_CHANGE=true.
const FIXTURES = join(import.meta.dirname, "../../../../../testdata/test-fixtures/terragrunt-plans")
const fixture = (relativePath: string): PlanDirFile => ({
  relativePath,
  content: { json: JSON.parse(readFileSync(join(FIXTURES, relativePath), "utf8")) },
})
const fixtureFiles = [
  fixture("report.json"),
  fixture("subscriptions/dev/tfplan.json"),
  fixture("subscriptions/prod/tfplan.json"),
  fixture("subscriptions/staging/tfplan.json"),
]

/** A plan with the given resource changes, as `show -json` prints one. */
const plan = (resourceChanges: unknown[], extra: Record<string, unknown> = {}) => ({
  format_version: "1.2",
  resource_changes: resourceChanges,
  ...extra,
})

const change = (address: string, c: Record<string, unknown>) => ({ address, change: c })

const unitNamed = (units: readonly PlanUnit[], name: string): PlanUnit => {
  const unit = units.find((u) => u.name === name)
  if (!unit) throw new Error(`no unit ${name}`)
  return unit
}

describe("summarizePlanDir on a Terragrunt run --all plan", () => {
  const summary = summarizePlanDir(fixtureFiles)!

  it("has a unit per plan, named by its path, with the report's result", () => {
    expect(summary.units.map((u) => [u.name, u.result])).toEqual([
      ["subscriptions/dev", "succeeded"],
      ["subscriptions/prod", "succeeded"],
      ["subscriptions/staging", "succeeded"],
    ])
  })

  it("counts each unit's changes, with a replace apart from adds and destroys", () => {
    expect(unitNamed(summary.units, "subscriptions/dev").counts).toMatchObject({
      add: 0,
      change: 1,
      destroy: 1,
      replace: 0,
    })
    expect(hasChanges(unitNamed(summary.units, "subscriptions/prod").counts)).toBe(false)
    expect(unitNamed(summary.units, "subscriptions/staging").counts).toMatchObject({
      add: 0,
      change: 2,
      destroy: 1,
      replace: 1,
    })
    expect(summary.totals).toMatchObject({ add: 0, change: 3, destroy: 2, replace: 1 })
  })

  it("lists the most destructive changes first", () => {
    expect(
      unitNamed(summary.units, "subscriptions/staging").resources.map((r) => [r.action, r.address]),
    ).toEqual([
      ["delete", "terraform_data.legacy_role_assignment[0]"],
      ["replace", "terraform_data.managed_identity"],
      ["update", "terraform_data.federated_credential"],
      ["update", "terraform_data.role_definition"],
    ])
  })

  it("shows the attributes that change, the one forcing a replacement first", () => {
    const identity = unitNamed(summary.units, "subscriptions/staging").resources.find(
      (r) => r.address === "terraform_data.managed_identity",
    )!
    expect(identity.attributes[0]).toEqual({
      path: "triggers_replace[0]",
      before: '"eastus"',
      after: '"westus2"',
      forcesReplacement: true,
    })
    expect(identity.attributes).toContainEqual({
      path: "input.location",
      before: '"eastus"',
      after: '"westus2"',
    })
    expect(identity.attributes).toContainEqual(
      expect.objectContaining({ path: "id", unknownAfter: true }),
    )
  })

  it("never carries a sensitive value, even one OpenTofu copied without its mark", () => {
    // federated_credential's `output` holds the sensitive secret, but the
    // plan only marks `input.secret`.
    expect(JSON.stringify(summary)).not.toContain("s3cr3t")
    const credential = unitNamed(summary.units, "subscriptions/staging").resources.find(
      (r) => r.address === "terraform_data.federated_credential",
    )!
    expect(credential.attributes).toContainEqual({
      path: "output",
      sensitive: true,
      unknownAfter: true,
    })
  })

  it("lists the outputs that change", () => {
    expect(unitNamed(summary.units, "subscriptions/staging").outputs).toEqual([
      { name: "identity_id", action: "update" },
    ])
  })

  it("keeps the plan's reason for an action as OpenTofu wrote it", () => {
    const reasons = (name: string) =>
      unitNamed(summary.units, name).resources.map((r) => [r.address, r.actionReason])
    expect(reasons("subscriptions/dev")).toEqual([
      ["terraform_data.legacy_role_assignment[0]", "delete_because_count_index"],
      ["terraform_data.role_definition", undefined],
    ])
    expect(reasons("subscriptions/staging")).toEqual([
      ["terraform_data.legacy_role_assignment[0]", "delete_because_count_index"],
      ["terraform_data.managed_identity", "replace_because_cannot_update"],
      ["terraform_data.federated_credential", undefined],
      ["terraform_data.role_definition", undefined],
    ])
  })

  it("leaves a replace that destroys first (-/+) without createBeforeDestroy", () => {
    const identity = unitNamed(summary.units, "subscriptions/staging").resources.find(
      (r) => r.address === "terraform_data.managed_identity",
    )!
    expect(identity.action).toBe("replace")
    expect(identity).not.toHaveProperty("createBeforeDestroy")
    for (const unit of summary.units) {
      for (const resource of unit.resources)
        expect(resource).not.toHaveProperty("createBeforeDestroy")
    }
  })

  it("leaves out the reason of a change the plan gives none, rather than saving it empty", () => {
    const definition = unitNamed(summary.units, "subscriptions/dev").resources.find(
      (r) => r.address === "terraform_data.role_definition",
    )!
    expect(definition).not.toHaveProperty("actionReason")
  })

  it("counts the top-level attributes that don't change, as tofu's \"unchanged attributes hidden\" does", () => {
    const unchanged = (name: string) =>
      unitNamed(summary.units, name).resources.map((r) => [r.address, r.unchangedAttributes])
    // Only `id` keeps its value; `triggers_replace` is null on both sides, and
    // a replace's `id` is only known after apply.
    expect(unchanged("subscriptions/dev")).toEqual([
      ["terraform_data.legacy_role_assignment[0]", undefined],
      ["terraform_data.role_definition", 1],
    ])
    expect(unchanged("subscriptions/staging")).toEqual([
      ["terraform_data.legacy_role_assignment[0]", undefined],
      ["terraform_data.managed_identity", undefined],
      ["terraform_data.federated_credential", 1],
      ["terraform_data.role_definition", 1],
    ])
  })
})

describe("summarizePlan", () => {
  it("leaves out no-ops and data source reads", () => {
    const unit = summarizePlan(
      "u",
      plan([
        change("a.noop", { actions: ["no-op"] }),
        change("data.a.read", { actions: ["read"] }),
      ]),
    )
    expect(unit.resources).toEqual([])
    expect(hasChanges(unit.counts)).toBe(false)
  })

  it("reports imports, moves and forgets", () => {
    const unit = summarizePlan(
      "u",
      plan([
        change("a.imported", { actions: ["no-op"], importing: { id: "x" }, before: {}, after: {} }),
        {
          ...change("a.new_name", { actions: ["no-op"], before: {}, after: {} }),
          previous_address: "a.old_name",
        },
        change("a.forgotten", { actions: ["forget"], before: { id: "1" }, after: null }),
      ]),
    )
    expect(unit.resources.map((r) => [r.action, r.address, r.previousAddress])).toEqual([
      ["forget", "a.forgotten", undefined],
      ["import", "a.imported", undefined],
      ["move", "a.new_name", "a.old_name"],
    ])
    expect(unit.counts).toMatchObject({ import: 1, move: 1, forget: 1 })
  })

  it("lists a create's known values and those known after apply, but not its nulls", () => {
    const unit = summarizePlan(
      "u",
      plan([
        change("a.b", {
          actions: ["create"],
          before: null,
          after: { name: "x", tags: { env: "dev" }, description: null },
          after_unknown: { id: true, tags: {} },
        }),
      ]),
    )
    expect(unit.resources[0]!.attributes).toEqual([
      { path: "name", after: '"x"' },
      { path: "tags.env", after: '"dev"' },
      { path: "id", unknownAfter: true },
    ])
  })

  it("hides a sensitive leaf, and a whole value with a sensitive part", () => {
    const unit = summarizePlan(
      "u",
      plan([
        change("a.b", {
          actions: ["update"],
          before: { password: "old-password", config: { key: "old-key", region: "a" } },
          after: { password: "new-password" },
          before_sensitive: { password: true, config: { key: true } },
          after_sensitive: { password: true },
          after_unknown: { config: true },
        }),
      ]),
    )
    expect(JSON.stringify(unit)).not.toMatch(/old-|new-/)
    expect(unit.resources[0]!.attributes).toEqual([
      { path: "password", sensitive: true },
      { path: "config", sensitive: true, unknownAfter: true },
    ])
  })

  describe("a value the plan marks sensitive", () => {
    /** The attributes of one update, `before` to `after`, with the masks given. */
    const attributesOf = (change_: Record<string, unknown>) =>
      summarizePlan("u", plan([change("a.b", { actions: ["update"], ...change_ })])).resources[0]!
        .attributes

    it("is hidden whichever side's mark it has, though too short to look for in other values", () => {
      // Three characters: the shortest value looked for elsewhere is four.
      expect(
        attributesOf({
          before: { pin: "123" },
          after: { pin: "456" },
          after_sensitive: { pin: true },
        }),
      ).toEqual([{ path: "pin", sensitive: true }])
      expect(
        attributesOf({
          before: { pin: "123" },
          after: { pin: "456" },
          before_sensitive: { pin: true },
        }),
      ).toEqual([{ path: "pin", sensitive: true }])
    })

    it("is shown when neither side's mask marks it", () => {
      expect(
        attributesOf({
          before: { pin: "123" },
          after: { pin: "456" },
          before_sensitive: { other: true },
          after_sensitive: { pin: false },
        }),
      ).toEqual([{ path: "pin", before: '"123"', after: '"456"' }])
    })

    it("hides the whole of a value with a sensitive part, though the part is too short to look for", () => {
      expect(
        attributesOf({
          before: { config: { key: "k1", region: "eu" } },
          after: { config: { key: "k2", region: "us" } },
          after_unknown: { config: true },
          before_sensitive: { config: { key: true } },
        }),
      ).toEqual([{ path: "config", sensitive: true, unknownAfter: true }])
    })

    it("is looked for, from four characters, in the values the plan doesn't mark", () => {
      const copied = (secret: string) =>
        attributesOf({
          before: { token: secret, copy: "none" },
          after: { token: secret, copy: `x-${secret}-y` },
          before_sensitive: { token: true },
          after_sensitive: { token: true },
        })
      // Four characters are looked for, and the copy is hidden with them.
      expect(copied("abcd")).toEqual([{ path: "copy", sensitive: true }])
      // Three are not: they'd match by chance.
      expect(copied("abc")).toEqual([{ path: "copy", before: '"none"', after: '"x-abc-y"' }])
    })
  })

  it("hides a value holding a sensitive variable's value", () => {
    const unit = summarizePlan(
      "u",
      plan(
        [
          change("a.b", {
            actions: ["update"],
            before: { url: "https://x" },
            after: { url: "https://user:hunter22@x" },
          }),
        ],
        {
          variables: { token: { value: "hunter22" } },
          configuration: { root_module: { variables: { token: { sensitive: true } } } },
        },
      ),
    )
    expect(unit.resources[0]!.attributes).toEqual([{ path: "url", sensitive: true }])
  })

  it("keeps a reason only when the plan gives one as a string", () => {
    const unit = summarizePlan(
      "u",
      plan([
        {
          ...change("a.gone", { actions: ["delete"], before: { id: "1" } }),
          action_reason: "delete_because_no_resource_config",
        },
        { ...change("a.empty", { actions: ["delete"], before: { id: "2" } }), action_reason: "" },
        { ...change("a.null", { actions: ["delete"], before: { id: "3" } }), action_reason: null },
        { ...change("a.number", { actions: ["delete"], before: { id: "4" } }), action_reason: 7 },
      ]),
    )
    const byAddress = new Map(unit.resources.map((r) => [r.address, r]))
    expect(byAddress.get("a.gone")?.actionReason).toBe("delete_because_no_resource_config")
    for (const address of ["a.empty", "a.null", "a.number"]) {
      expect(byAddress.get(address)).not.toHaveProperty("actionReason")
    }
  })

  it("keeps a replace's order: createBeforeDestroy only when the plan creates first (+/-)", () => {
    const unit = summarizePlan(
      "u",
      plan([
        change("a.create_first", {
          actions: ["create", "delete"],
          before: { id: "1", name: "a" },
          after: { name: "b" },
          after_unknown: { id: true },
          replace_paths: [["name"]],
        }),
        change("a.destroy_first", {
          actions: ["delete", "create"],
          before: { id: "2", name: "a" },
          after: { name: "b" },
          after_unknown: { id: true },
          replace_paths: [["name"]],
        }),
        change("a.created", { actions: ["create"], before: null, after: { name: "c" } }),
        change("a.updated", { actions: ["update"], before: { name: "a" }, after: { name: "b" } }),
        change("a.destroyed", { actions: ["delete"], before: { id: "3" }, after: null }),
      ]),
    )
    const byAddress = new Map(unit.resources.map((r) => [r.address, r]))
    const first = byAddress.get("a.create_first")!
    expect(first.action).toBe("replace")
    expect(first.createBeforeDestroy).toBe(true)
    expect(byAddress.get("a.destroy_first")?.action).toBe("replace")
    for (const address of ["a.destroy_first", "a.created", "a.updated", "a.destroyed"]) {
      expect(byAddress.get(address)).not.toHaveProperty("createBeforeDestroy")
    }
    // Both orders are one replace each in the counts.
    expect(unit.counts).toMatchObject({ replace: 2, add: 1, change: 1, destroy: 1 })
  })

  describe("a value longer than the cut", () => {
    /** An IAM policy as a JSON string, as aws_iam_policy holds it: 12 statements, ~1.5 KB. */
    const policy = (effect: string, statement = 10) =>
      JSON.stringify({
        Version: "2012-10-17",
        Statement: Array.from({ length: 12 }, (_, i) => ({
          Sid: `S${i}`,
          Effect: i === statement ? effect : "Allow",
          Action: ["s3:GetObject", "s3:PutObject"],
          Resource: `arn:aws:s3:::bucket-${i}/*`,
        })),
      })
    const attribute = (before: unknown, after: unknown) => {
      const unit = summarizePlan(
        "u",
        plan([
          change("aws_iam_policy.p", {
            actions: ["update"],
            before: { policy: before, name: "p" },
            after: { policy: after, name: "p" },
          }),
        ]),
      )
      return unit.resources[0]?.attributes.find((a) => a.path === "policy")
    }

    it("keeps a change that is past the first 300 characters", () => {
      const before = policy("Allow", 6)
      const after = policy("Deny", 6)
      expect(JSON.stringify(before).slice(0, 301)).toBe(JSON.stringify(after).slice(0, 301))
      const changed = attribute(before, after)!
      expect(changed).toBeDefined()
      expect(changed.before).not.toBe(changed.after)
    })

    /** Where each JSON escape (`\"`, `\n`, `\uXXXX`) in a text starts and ends. */
    function escapes(text: string): [number, number][] {
      const found: [number, number][] = []
      for (let i = 0; i < text.length; i++) {
        if (text[i] !== "\\") continue
        const end = i + (text[i + 1] === "u" ? 6 : 2)
        found.push([i, end])
        i = end - 1
      }
      return found
    }
    /** Where a shown value sits in the whole JSON: its first and last character's places. */
    function placeIn(json: string, shown: string): { from: number; to: number } {
      const body = shown.replace(/^…/, "").replace(/…$/, "")
      const from = json.indexOf(body)
      expect(from).toBeGreaterThanOrEqual(0)
      return { from, to: from + body.length }
    }
    const firstDifferenceOf = (a: string, b: string) => {
      let i = 0
      while (i < a.length && i < b.length && a[i] === b[i]) i++
      return i
    }

    it("cuts both sides from one place, 60 characters ahead of the first change, never inside an escape", () => {
      const beforeJson = JSON.stringify(policy("Allow", 6))
      const afterJson = JSON.stringify(policy("Deny", 6))
      const differsAt = firstDifferenceOf(beforeJson, afterJson)
      expect(differsAt).toBeGreaterThan(300)

      const changed = attribute(policy("Allow", 6), policy("Deny", 6))!
      for (const [json, shown] of [
        [beforeJson, changed.before!],
        [afterJson, changed.after!],
      ] as const) {
        expect(shown.startsWith("…")).toBe(true)
        expect(shown.endsWith("…")).toBe(true)
        const { from, to } = placeIn(json, shown)
        // At most an escape's length back from 60 ahead of the change.
        expect(from).toBeLessThanOrEqual(differsAt - 60)
        expect(from).toBeGreaterThan(differsAt - 60 - 6)
        expect(to - from).toBeLessThanOrEqual(300)
        expect(to - from).toBeGreaterThan(300 - 6)
        for (const [start, end] of escapes(json)) {
          expect(from > start && from < end).toBe(false)
          expect(to > start && to < end).toBe(false)
        }
      }
      // One place for both, so they line up.
      expect(placeIn(beforeJson, changed.before!).from).toBe(
        placeIn(afterJson, changed.after!).from,
      )
      expect(changed.before).toContain('\\"Effect\\":\\"Allow')
      expect(changed.after).toContain('\\"Effect\\":\\"Deny')
    })

    it("moves a cut edge back to the start of an escape it would split", () => {
      // The JSON is `"x…x\"y…yAz…z\nw…"`. The window's start, 60 ahead of the
      // change at 262, falls on the \" escape's quote (202) and moves back to its
      // backslash (201). Its end, 300 on (501), falls on the \n's n and moves
      // back to its backslash (500).
      const value = (letter: string) =>
        `${"x".repeat(200)}"${"y".repeat(59)}${letter}${"z".repeat(237)}\n${"w".repeat(300)}`
      const changed = attribute(value("A"), value("B"))!
      expect(changed.before!.startsWith('…\\"y')).toBe(true)
      expect(changed.before!.endsWith("z…")).toBe(true)
      expect(changed.after!.startsWith('…\\"y')).toBe(true)
      expect(changed.after!.endsWith("z…")).toBe(true)
    })

    it("keeps a \\u escape whole at a cut edge", () => {
      // \u0001 is six characters in JSON (499–504). The window runs from 60
      // ahead of the change at 264 (204) for 300, to 504: inside it.
      const value = (letter: string) =>
        `${"x".repeat(263)}${letter}${"z".repeat(234)}\u0001${"w".repeat(300)}`
      const changed = attribute(value("A"), value("B"))!
      expect(changed.before!.endsWith("z…")).toBe(true)
      expect(changed.before).not.toMatch(/\\u?0*…$/)
    })

    it("cuts from the start when the change is near enough to show there", () => {
      const changed = attribute(policy("Deny", 0), policy("Allow", 0))!
      expect(changed.before!.startsWith("…")).toBe(false)
      expect(changed.before!.endsWith("…")).toBe(true)
      expect(changed.before!.length).toBeLessThanOrEqual(301)
      expect(changed.before!.length).toBeGreaterThan(301 - 6)
      expect(changed.before).toContain('\\"Effect\\":\\"Deny')
    })

    it("lets a side that ends inside the window end there, without a trailing …", () => {
      const beforeJson = JSON.stringify(policy("Allow", 11))
      const afterJson = JSON.stringify(policy("Deny", 11))
      const changed = attribute(policy("Allow", 11), policy("Deny", 11))!
      for (const [json, shown] of [
        [beforeJson, changed.before!],
        [afterJson, changed.after!],
      ] as const) {
        expect(shown.startsWith("…")).toBe(true)
        expect(shown.endsWith("…")).toBe(false)
        expect(placeIn(json, shown).to).toBe(json.length)
        expect(shown.length - 1).toBeLessThan(300)
      }
      expect(placeIn(beforeJson, changed.before!).from).toBe(
        placeIn(afterJson, changed.after!).from,
      )
    })

    it("lines up the two sides of an insertion", () => {
      const head = "x".repeat(500)
      const tail = "y".repeat(500)
      const changed = attribute(`${head}${tail}`, `${head}INSERTED-TEXT${tail}`)!
      // Both from the same place: the same 60 characters ahead of the change.
      expect(changed.before!.slice(0, 61)).toBe(`…${"x".repeat(60)}`)
      expect(changed.after!.slice(0, 61)).toBe(`…${"x".repeat(60)}`)
      expect(changed.after).toContain("INSERTED-TEXT")
      expect(changed).not.toHaveProperty("changesPastCut")
    })

    it("cuts nothing when both values are 300 characters or less", () => {
      const before = `${"x".repeat(280)}a`
      const after = `${"x".repeat(280)}b`
      const changed = attribute(before, after)!
      expect(changed.before).toBe(JSON.stringify(before))
      expect(changed.after).toBe(JSON.stringify(after))
      expect(changed).not.toHaveProperty("changesPastCut")
    })

    it("shows a short side whole when cutting from the start, and from the cut's place when not", () => {
      // From the start: the short side is whole, the long one cut.
      const head = attribute(`${"x".repeat(40)}a`, `${"x".repeat(40)}b${"y".repeat(500)}`)!
      expect(head.before).toBe(JSON.stringify(`${"x".repeat(40)}a`))
      expect(head.after!.startsWith("…")).toBe(false)
      expect(head.after!.endsWith("…")).toBe(true)

      // From 60 ahead of a change at 270: the short side starts there too.
      const shortJson = JSON.stringify(`${"x".repeat(270)}a`)
      const around = attribute(`${"x".repeat(270)}a`, `${"x".repeat(270)}b${"y".repeat(500)}`)!
      expect(shortJson.length).toBeLessThanOrEqual(300)
      expect(around.before).toBe(`…${shortJson.slice(271 - 60)}`)
      expect(around.after!.startsWith(`…${"x".repeat(60)}b`)).toBe(true)
      expect(around.after!.endsWith("…")).toBe(true)
    })

    it("says when the values change again past what the cut shows", () => {
      const value = (first: string, second: string) =>
        `${"x".repeat(40)}${first}${"y".repeat(800)}${second}${"z".repeat(100)}`
      // From the start, with a second change far past it.
      expect(attribute(value("a", "c"), value("b", "d"))!.changesPastCut).toBe(true)
      // Only the first change.
      expect(attribute(value("a", "c"), value("b", "c"))).not.toHaveProperty("changesPastCut")

      const far = (first: string, second: string) =>
        `${"x".repeat(500)}${first}${"y".repeat(800)}${second}${"z".repeat(100)}`
      // Around a change far in, with another past the window.
      const windowed = attribute(far("a", "c"), far("b", "d"))!
      expect(windowed.before!.startsWith("…")).toBe(true)
      expect(windowed.changesPastCut).toBe(true)
      expect(attribute(far("a", "c"), far("b", "c"))).not.toHaveProperty("changesPastCut")
    })

    it("says nothing of changes past the cut for a value it hides", () => {
      const before = `${"x".repeat(40)}a${"y".repeat(800)}c`
      const after = `${"x".repeat(40)}b${"y".repeat(800)}hunter22`
      const unit = summarizePlan(
        "u",
        plan(
          [
            change("a.b", {
              actions: ["update"],
              before: { data: before },
              after: { data: after },
            }),
          ],
          {
            variables: { token: { value: "hunter22" } },
            configuration: { root_module: { variables: { token: { sensitive: true } } } },
          },
        ),
      )
      expect(unit.resources[0]!.attributes).toEqual([{ path: "data", sensitive: true }])
    })

    it("never cuts a character in two, at the start or around a change", () => {
      /** A lone half of a surrogate pair: what slicing inside an emoji leaves. */
      const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
      const emoji = "😀".repeat(400)
      // Cut from the start: the JSON's opening quote puts each pair across 300.
      const head = attribute(`${emoji}a`, `${emoji}b`.slice(0, 10))!
      expect(head.before).toBeDefined()
      expect(head.before).not.toMatch(LONE)
      // Cut around a change far in, at either end of the window.
      for (const shift of ["", "x"]) {
        const around = attribute(`${shift}${emoji}a${emoji}`, `${shift}${emoji}b${emoji}`)!
        expect(around.before).not.toMatch(LONE)
        expect(around.after).not.toMatch(LONE)
        expect(around.before).toContain("a")
        expect(around.after).toContain("b")
      }
    })

    it("leaves out two long values that are the same throughout", () => {
      expect(attribute(policy("Allow"), policy("Allow"))).toBeUndefined()
    })

    it("hides a long value with a sensitive variable's value past its first 300 characters", () => {
      const before = `${"x".repeat(400)}`
      const after = `${"x".repeat(400)}hunter22`
      const unit = summarizePlan(
        "u",
        plan(
          [
            change("a.b", {
              actions: ["update"],
              before: { data: before },
              after: { data: after },
            }),
          ],
          {
            variables: { token: { value: "hunter22" } },
            configuration: { root_module: { variables: { token: { sensitive: true } } } },
          },
        ),
      )
      expect(JSON.stringify(unit)).not.toContain("hunter22")
      expect(unit.resources[0]!.attributes).toEqual([{ path: "data", sensitive: true }])
    })
  })

  describe("an object or list that is null on one side", () => {
    const attributes = () =>
      summarizePlan(
        "u",
        plan([
          change("a.b", {
            actions: ["update"],
            before: {
              appears: null,
              goes: { env: "dev", team: "ops" },
              emptied: { env: "dev" },
              list_goes: ["a", "b"],
            },
            after: { appears: { env: "dev" }, goes: null, emptied: {}, list_goes: null },
          }),
        ]),
      ).resources[0]!.attributes

    it("marks one that appears from null, ahead of its leaves", () => {
      const all = attributes()
      const at = all.findIndex((a) => a.path === "appears")
      expect(all[at]).toEqual({ path: "appears", nullSide: "before" })
      expect(all[at + 1]).toEqual({ path: "appears.env", after: '"dev"' })
    })

    it("marks one that becomes null, object or list, ahead of its leaves", () => {
      const all = attributes()
      const goes = all.findIndex((a) => a.path === "goes")
      expect(all[goes]).toEqual({ path: "goes", nullSide: "after" })
      expect(all.slice(goes + 1, goes + 3).map((a) => a.path)).toEqual(["goes.env", "goes.team"])
      expect(all.find((a) => a.path === "list_goes")).toEqual({
        path: "list_goes",
        nullSide: "after",
      })
    })

    it("doesn't mark one emptied to {}, which is an update of its parts", () => {
      const all = attributes()
      expect(all.find((a) => a.path === "emptied")).toBeUndefined()
      expect(all.find((a) => a.path === "emptied.env")).toEqual({
        path: "emptied.env",
        before: '"dev"',
      })
    })

    it("doesn't mark a created resource's objects, nor a destroyed one's", () => {
      const unit = summarizePlan(
        "u",
        plan([
          change("a.created", {
            actions: ["create"],
            before: null,
            after: { tags: { env: "dev" } },
          }),
        ]),
      )
      expect(unit.resources[0]!.attributes).toEqual([{ path: "tags.env", after: '"dev"' }])
    })

    it("marks one that forces a replacement as forcing it", () => {
      const unit = summarizePlan(
        "u",
        plan([
          change("a.b", {
            actions: ["delete", "create"],
            before: { config: null },
            after: { config: { size: 2 } },
            replace_paths: [["config"]],
          }),
        ]),
      )
      expect(unit.resources[0]!.attributes[0]).toEqual({
        path: "config",
        nullSide: "before",
        forcesReplacement: true,
      })
    })
  })

  it("quotes a map key that isn't a plain name in an attribute's path", () => {
    const keys = { env: "dev", "my-key": "x", "k8s.io/role": "a", "1a": "p", 'q"t': "q", "": "e" }
    const changed = Object.fromEntries(Object.keys(keys).map((k) => [k, `${k}-new`]))
    const unit = summarizePlan(
      "u",
      plan([
        change("a.b", { actions: ["update"], before: { tags: keys }, after: { tags: changed } }),
      ]),
    )
    expect(unit.resources[0]!.attributes.map((a) => a.path).sort()).toEqual(
      [
        "tags.env",
        "tags.my-key",
        'tags["k8s.io/role"]',
        'tags["1a"]',
        'tags["q\\"t"]',
        'tags[""]',
      ].sort(),
    )
  })

  it("keeps a plain path as it was", () => {
    const unit = summarizePlan(
      "u",
      plan([
        change("a.b", {
          actions: ["update"],
          before: { ingress: [{ cidr_blocks: ["10.0.0.0/8", "10.1.0.0/16"] }] },
          after: { ingress: [{ cidr_blocks: ["10.0.0.0/8", "10.2.0.0/16"] }] },
        }),
      ]),
    )
    expect(unit.resources[0]!.attributes.map((a) => a.path)).toEqual(["ingress[0].cidr_blocks[1]"])
  })

  describe("unchanged attributes", () => {
    const only = (rc: Record<string, unknown>) => summarizePlan("u", plan([rc])).resources[0]!

    it("counts a top-level attribute equal on both sides, however deep its value", () => {
      const r = only(
        change("a.b", {
          actions: ["update"],
          before: { id: "1", tags: { env: "dev", team: ["a", "b"] }, name: "old" },
          after: { id: "1", tags: { env: "dev", team: ["a", "b"] }, name: "new" },
        }),
      )
      expect(r.unchangedAttributes).toBe(2)
    })

    it("doesn't count one null on both sides, or one only known after apply", () => {
      const r = only(
        change("a.b", {
          actions: ["update"],
          before: { id: "1", description: null, arn: "x", name: "old" },
          after: { id: "1", description: null, arn: "x", name: "new" },
          after_unknown: { arn: true },
        }),
      )
      expect(r.unchangedAttributes).toBe(1)
    })

    it("doesn't count an object that is equal on both sides but has a member only known after apply", () => {
      // `config` shows as `config.extra` (known after apply), so it isn't unchanged.
      const r = only(
        change("a.b", {
          actions: ["update"],
          before: { id: "1", config: { known: "x" }, name: "old" },
          after: { id: "1", config: { known: "x" }, name: "new" },
          after_unknown: { config: { extra: true } },
        }),
      )
      expect(r.attributes.map((a) => a.path)).toEqual(["config.extra", "name"])
      expect(r.attributes[0]).toEqual({ path: "config.extra", unknownAfter: true })
      // Only `id` is: `config` has something in it that will change.
      expect(r.unchangedAttributes).toBe(1)
    })

    it("doesn't count a list that is equal on both sides but has a member only known after apply", () => {
      const r = only(
        change("a.b", {
          actions: ["update"],
          before: { id: "1", rules: [{ a: 1 }], name: "old" },
          after: { id: "1", rules: [{ a: 1 }], name: "new" },
          after_unknown: { rules: [{ b: true }] },
        }),
      )
      expect(r.attributes.map((a) => a.path)).toEqual(["rules[0].b", "name"])
      expect(r.unchangedAttributes).toBe(1)
    })

    it("still counts an object equal on both sides with nothing unknown in it, beside one with something", () => {
      const r = only(
        change("a.b", {
          actions: ["update"],
          before: { id: "1", tags: { env: "dev" }, config: { known: "x" }, name: "old" },
          after: { id: "1", tags: { env: "dev" }, config: { known: "x" }, name: "new" },
          after_unknown: { config: { extra: true } },
        }),
      )
      // `id` and `tags`, not `config`.
      expect(r.unchangedAttributes).toBe(2)
    })

    it("counts a sensitive attribute that keeps its value, without keeping the value", () => {
      const r = only(
        change("a.b", {
          actions: ["update"],
          before: { password: "hunter22", name: "old" },
          after: { password: "hunter22", name: "new" },
          before_sensitive: { password: true },
          after_sensitive: { password: true },
        }),
      )
      expect(r.unchangedAttributes).toBe(1)
      expect(JSON.stringify(r)).not.toContain("hunter22")
    })

    it("is left out when nothing is unchanged, and for a create, a destroy or a forget", () => {
      const unit = summarizePlan(
        "u",
        plan([
          change("a.changed", { actions: ["update"], before: { name: "a" }, after: { name: "b" } }),
          change("a.created", { actions: ["create"], before: null, after: { id: "1", name: "a" } }),
          change("a.destroyed", {
            actions: ["delete"],
            before: { id: "1", name: "a" },
            after: null,
          }),
          change("a.forgotten", {
            actions: ["forget"],
            before: { id: "1", name: "a" },
            after: null,
          }),
        ]),
      )
      for (const r of unit.resources) expect(r).not.toHaveProperty("unchangedAttributes")
    })

    it("counts a moved resource's attributes, which all keep their values", () => {
      const r = only({
        ...change("a.new_name", {
          actions: ["no-op"],
          before: { id: "1", name: "a" },
          after: { id: "1", name: "a" },
        }),
        previous_address: "a.old_name",
      })
      expect(r.action).toBe("move")
      expect(r.unchangedAttributes).toBe(2)
    })

    it("isn't capped by the limit on the changed attributes listed", () => {
      const keys = Array.from({ length: 150 }, (_, i) => `k${i}`)
      const same = Object.fromEntries(keys.map((k) => [k, k]))
      const r = only(
        change("a.b", {
          actions: ["update"],
          before: { ...same, name: "old" },
          after: { ...same, name: "new" },
        }),
      )
      expect(r.unchangedAttributes).toBe(150)
    })
  })

  describe("past the limit on the changed attributes listed", () => {
    /** `n` attributes k000, k001, ... with this offset added to each value. */
    const leaves = (n: number, offset = 0) =>
      Object.fromEntries(
        Array.from({ length: n }, (_, i) => [`k${String(i).padStart(3, "0")}`, i + offset]),
      )
    const parts = { a: 1, b: 2, c: 3 }
    const attributesOf = (
      before: Record<string, unknown>,
      after: Record<string, unknown>,
      replacePaths: unknown[] = [],
    ) =>
      summarizePlan(
        "u",
        plan([
          change("a.b", {
            actions: replacePaths.length > 0 ? ["delete", "create"] : ["update"],
            before,
            after,
            ...(replacePaths.length > 0 ? { replace_paths: replacePaths } : {}),
          }),
        ]),
      ).resources[0]!

    /** A marker whose parts were all cut, which the notation would print as nothing. */
    const orphans = (r: ReturnType<typeof attributesOf>) =>
      r.attributes.filter(
        (a) => a.nullSide && !r.attributes.some((o) => o.path.startsWith(`${a.path}.`)),
      )

    it("lists the first 100, and counts the rest as left out", () => {
      const r = attributesOf(leaves(150), leaves(150, 1))
      expect(r.attributes).toHaveLength(100)
      expect(r.omittedAttributes).toBe(50)
    })

    it("leaves out the marker of an object that becomes null when all its parts are cut, and counts it", () => {
      // k000..k098 and the marker are the first 100; the marker's three parts are cut.
      const r = attributesOf({ ...leaves(99), zconfig: parts }, { ...leaves(99, 1), zconfig: null })

      expect(r.attributes).toHaveLength(99)
      expect(r.attributes.map((a) => a.path)).not.toContain("zconfig")
      expect(r.attributes.at(-1)).toEqual({ path: "k098", before: "98", after: "99" })
      // 99 listed, and the marker and its three parts left out.
      expect(r.omittedAttributes).toBe(4)
      expect(orphans(r)).toEqual([])
    })

    it("leaves out the marker of an object that appears from null when all its parts are cut", () => {
      const r = attributesOf({ ...leaves(99), zconfig: null }, { ...leaves(99, 1), zconfig: parts })

      expect(r.attributes).toHaveLength(99)
      expect(r.attributes.map((a) => a.path)).not.toContain("zconfig")
      expect(r.omittedAttributes).toBe(4)
      expect(orphans(r)).toEqual([])
    })

    it("keeps a marker with one of its parts inside the limit", () => {
      // k000..k097, the marker and its first part are the 100; two parts are cut.
      const r = attributesOf({ ...leaves(98), zconfig: parts }, { ...leaves(98, 1), zconfig: null })

      expect(r.attributes).toHaveLength(100)
      expect(r.attributes.slice(-2)).toEqual([
        { path: "zconfig", nullSide: "after" },
        { path: "zconfig.a", before: "1" },
      ])
      expect(r.omittedAttributes).toBe(2)
      expect(orphans(r)).toEqual([])
    })

    it("keeps a marker whose part the replace sort moved ahead of it, as that part is inside the limit", () => {
      // zconfig.a forces the replacement, so it is listed first, far from its marker. The
      // marker is the 100th, and its other two parts are cut.
      const r = attributesOf(
        { ...leaves(98), zconfig: parts },
        { ...leaves(98, 1), zconfig: null },
        [["zconfig", "a"]],
      )

      expect(r.attributes).toHaveLength(100)
      expect(r.attributes[0]).toMatchObject({ path: "zconfig.a", forcesReplacement: true })
      expect(r.attributes.at(-1)).toEqual({ path: "zconfig", nullSide: "after" })
      expect(r.omittedAttributes).toBe(2)
      expect(orphans(r)).toEqual([])
    })

    it("keeps a marker that forces the replacement ahead of the rest, with all its parts", () => {
      const r = attributesOf(
        { ...leaves(98), zconfig: parts },
        { ...leaves(98, 1), zconfig: null },
        [["zconfig"]],
      )

      expect(r.attributes.slice(0, 4).map((a) => a.path)).toEqual([
        "zconfig",
        "zconfig.a",
        "zconfig.b",
        "zconfig.c",
      ])
      expect(r.attributes).toHaveLength(100)
      // The two leaves that went past the limit are k096 and k097, not a part of zconfig.
      expect(r.omittedAttributes).toBe(2)
      expect(r.attributes.at(-1)).toMatchObject({ path: "k095" })
      expect(orphans(r)).toEqual([])
    })

    it("keeps a marker that has no parts to cut, and counts only what the limit did cut", () => {
      // An object from null whose only member is null has no parts: nothing of it was cut.
      const r = attributesOf(
        { ...leaves(99), zconfig: null, zzz: 0 },
        { ...leaves(99, 1), zconfig: { a: null }, zzz: 1 },
      )

      expect(r.attributes).toHaveLength(100)
      expect(r.attributes.at(-1)).toEqual({ path: "zconfig", nullSide: "before" })
      // Only zzz went past the limit.
      expect(r.omittedAttributes).toBe(1)
    })

    it("keeps the marker of a plan with room for it, and leaves nothing out", () => {
      const r = attributesOf({ name: "a", zconfig: { a: 1 } }, { name: "b", zconfig: null })

      expect(r.attributes.map((a) => a.path)).toEqual(["name", "zconfig", "zconfig.a"])
      expect(r.attributes[1]).toEqual({ path: "zconfig", nullSide: "after" })
      expect(r).not.toHaveProperty("omittedAttributes")
    })

    it("keeps a marker and all its parts at exactly the limit", () => {
      // 96 leaves and a marker with three parts: 100.
      const r = attributesOf({ ...leaves(96), zconfig: parts }, { ...leaves(96, 1), zconfig: null })

      expect(r.attributes).toHaveLength(100)
      expect(r.attributes.map((a) => a.path).slice(-4)).toEqual([
        "zconfig",
        "zconfig.a",
        "zconfig.b",
        "zconfig.c",
      ])
      expect(r).not.toHaveProperty("omittedAttributes")
    })
  })

  it("marks an errored plan", () => {
    expect(summarizePlan("u", plan([], { errored: true })).errored).toBe(true)
  })
})

describe("summarizePlanDir", () => {
  it("is null when the script wrote nothing it can read as a plan or report", () => {
    expect(summarizePlanDir([])).toBeNull()
    expect(
      summarizePlanDir([{ relativePath: "notes.json", content: { json: { hello: 1 } } }]),
    ).toBeNull()
  })

  it("shows a unit the report has but that wrote no plan, such as one that failed", () => {
    const summary = summarizePlanDir([
      {
        relativePath: "report.json",
        content: {
          json: [
            {
              Name: "app",
              Started: "",
              Ended: "",
              Result: "failed",
              Reason: "run error",
              Cause: "exit status 1",
            },
          ],
        },
      },
    ])
    expect(summary?.units).toEqual([
      expect.objectContaining({
        name: "app",
        planned: false,
        result: "failed",
        reason: "run error",
        cause: "exit status 1",
      }),
    ])
  })

  it("joins a run report of a million entries, as a call with that many arguments could not", () => {
    const entries = Array.from({ length: 1_000_000 }, () => ({
      name: "app",
      result: "failed" as const,
    }))
    expect(mergeFileSummaries([{ _tag: "Report", entries }])?.units).toEqual([
      expect.objectContaining({ name: "app", planned: false, result: "failed" }),
    ])
  })

  it("shows a plan file it couldn't read as a unit with the error", () => {
    const summary = summarizePlanDir([
      { relativePath: "app/tfplan.json", content: { error: "The file isn't valid JSON." } },
    ])
    expect(summary?.units).toEqual([
      expect.objectContaining({ name: "app", planned: false, error: "The file isn't valid JSON." }),
    ])
  })
})

describe("a plan nested too deeply for Runbooks to read", () => {
  /** A plan whose JSON is `depth` levels deep: its object, resource_changes, a resource, its change, `after`, and what `after` nests. */
  const nestedTo = (depth: number): { readonly [key: string]: unknown } => {
    const levels = depth - 4
    return JSON.parse(
      `{"format_version":"1.2","resource_changes":[{"address":"x.y","change":{"actions":["create"],"before":null,"after":${'{"a":'.repeat(levels)}1${"}".repeat(levels)}}}]}`,
    ) as { readonly [key: string]: unknown }
  }

  it("is summarized at 100 levels, and a unit with an error at 101, as summarizePlan gives it", () => {
    expect(summarizePlan("ok", nestedTo(100))).toMatchObject({ planned: true })
    expect(summarizePlan("ok", nestedTo(100)).resources).toHaveLength(1)
    expect(summarizePlan("deep", nestedTo(101))).toEqual({
      name: "deep",
      planned: false,
      error: "The plan file nests deeper than 100 levels, more than Runbooks reads.",
      counts: { add: 0, change: 0, destroy: 0, replace: 0, import: 0, forget: 0, move: 0 },
      resources: [],
      outputs: [],
    })
  })

  it("is a unit with an error at 20,000 levels, where its summary would overflow the stack", () => {
    const summary = summarizePlanDir([
      { relativePath: "app/tfplan.json", content: { json: nestedTo(20_000) } },
      fixture("subscriptions/dev/tfplan.json"),
    ])
    expect(summary?.units.map((u) => [u.name, u.planned])).toEqual([
      ["app", false],
      ["subscriptions/dev", true],
    ])
    expect(unitNamed(summary?.units ?? [], "app").error).toContain("nests deeper than 100 levels")
  })

  it("counts a value nested in a mask, as it counts one nested in a value", () => {
    const masked = (levels: number) =>
      plan([
        change("a.b", {
          actions: ["create"],
          before: null,
          after: { v: 1 },
          after_sensitive: JSON.parse(`${'{"a":'.repeat(levels)}true${"}".repeat(levels)}`),
        }),
      ])
    // The mask is at depth 5 (the file, resource_changes, a resource, its change, the mask) and nests on from there.
    expect(summarizePlan("ok", masked(96))).toMatchObject({ planned: true })
    expect(summarizePlan("deep", masked(97))).toMatchObject({ planned: false })
  })
})

describe("summarizeFile on a list too long to parse whole", () => {
  const listFile = (text: string): PlanDirFile => ({
    relativePath: "report.json",
    content: {
      items: () => {
        const parsed: unknown = JSON.parse(text)
        return Array.isArray(parsed) ? parsed : []
      },
    },
  })

  it("is the entries of a run report, as the list of them parsed whole is", () => {
    const text = JSON.stringify([
      { Name: "a", Result: "failed", Reason: "why" },
      { Name: "b", Result: "succeeded" },
    ])
    const part = summarizeFile(listFile(text))
    expect(part._tag).toBe("Report")
    expect(part._tag === "Report" ? [...part.entries] : []).toEqual(
      parseRunReport(JSON.parse(text)) ?? [],
    )
  })

  it("is neither for a list of anything else", () => {
    expect(summarizeFile(listFile("[1,2]"))._tag).toBe("Neither")
    expect(summarizeFile(listFile("[]"))._tag).toBe("Neither")
  })

  it("is a unit with an error where its items can't be read", () => {
    const part = summarizeFile({
      relativePath: "report.json",
      content: {
        items: () => {
          throw new SyntaxError("Unexpected token")
        },
      },
    })
    expect(part).toMatchObject({
      _tag: "Unit",
      unit: { name: "report", planned: false, error: "The file isn't valid JSON." },
    })
  })
})

describe("unitNameOf", () => {
  it("is the directory Terragrunt mirrors the unit to, or a top-level file's name", () => {
    expect(unitNameOf("live/prod/vpc/tfplan.json")).toBe("live/prod/vpc")
    expect(unitNameOf("vpc.json")).toBe("vpc")
  })
})

describe("parseRunReport", () => {
  it("is null for anything that isn't a run report", () => {
    expect(parseRunReport({})).toBeNull()
    expect(parseRunReport([])).toBeNull()
    expect(parseRunReport([{ Name: "a", Result: "maybe" }])).toBeNull()
  })
})
