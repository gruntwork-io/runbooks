import { describe, it, expect } from "bun:test"
import type { Field } from "@runbooks/blocks-core/form"
import {
  parseShowWhen,
  showsOf,
  showWhenProblems,
  type ShowWhenVariable,
  UNDECIDED,
} from "./showWhen.ts"

type Variable = ShowWhenVariable & { readonly default?: unknown }

const hiddenVariables = (
  variables: ReadonlyArray<Variable>,
  values: Readonly<Record<string, unknown>>,
): Set<string> => {
  const isShown = showsOf(variables, (variable, shown) =>
    shown ? values[variable.name] : variable.default,
  )
  return new Set(variables.filter((variable) => !isShown(variable)).map(({ name }) => name))
}

describe("parseShowWhen", () => {
  it("reads a value, or a list of values, for each variable, as strings", () => {
    expect(parseShowWhen({ Layout: "caf", Count: 3, Enabled: true })).toEqual({
      showWhen: { Layout: ["caf"], Count: ["3"], Enabled: ["true"] },
    })
    expect(parseShowWhen({ Layout: ["caf", "custom"] })).toEqual({
      showWhen: { Layout: ["caf", "custom"] },
    })
  })

  it("keeps a condition on a variable named `__proto__`", () => {
    const { showWhen } = parseShowWhen({ ["__proto__"]: ["b"] })
    expect(Object.entries(showWhen ?? {})).toEqual([["__proto__", ["b"]]])
  })

  it("has no conditions when there are none", () => {
    expect(parseShowWhen(undefined)).toEqual({})
    expect(parseShowWhen(null)).toEqual({})
    expect(parseShowWhen({})).toEqual({})
  })

  it("reports a malformed x-show-when", () => {
    expect(parseShowWhen("Layout")).toHaveProperty("problem")
    expect(parseShowWhen(["Layout"])).toHaveProperty("problem")
    expect(parseShowWhen({ Layout: { a: 1 } }).problem).toContain("Layout")
    expect(parseShowWhen({ Layout: [] }).problem).toContain("Layout")
    expect(parseShowWhen({ Layout: null }).problem).toContain("Layout")
  })
})

describe("showsOf", () => {
  const layout: Variable = { name: "Layout", default: "single" }
  const identity: Variable = { name: "Identity", showWhen: { Layout: ["caf"] } }

  it("hides a field until its condition holds", () => {
    expect([...hiddenVariables([layout, identity], { Layout: "single" })]).toEqual(["Identity"])
    expect(hiddenVariables([layout, identity], { Layout: "caf" }).size).toBe(0)
  })

  it("hides a field until its condition on a field named `__proto__` holds", () => {
    const named: Variable = { name: "__proto__" }
    const { showWhen } = parseShowWhen({ ["__proto__"]: "b" })
    const gated: Variable = { name: "Gated", ...(showWhen && { showWhen }) }
    expect([...hiddenVariables([named, gated], { ["__proto__"]: "a" })]).toEqual(["Gated"])
    expect(hiddenVariables([named, gated], { ["__proto__"]: "b" }).size).toBe(0)
  })

  it("matches any of a list of values", () => {
    const either = { ...identity, showWhen: { Layout: ["caf", "custom"] } }
    expect(hiddenVariables([layout, either], { Layout: "custom" }).size).toBe(0)
  })

  it("shows a field only while every condition holds", () => {
    const enabled: Variable = { name: "Enabled" }
    const both = { ...identity, showWhen: { Layout: ["caf"], Enabled: ["true"] } }
    const variables = [layout, enabled, both]
    expect(hiddenVariables(variables, { Layout: "caf", Enabled: true }).size).toBe(0)
    expect(hiddenVariables(variables, { Layout: "caf", Enabled: false }).has("Identity")).toBe(true)
    expect(hiddenVariables(variables, { Layout: "single", Enabled: true }).has("Identity")).toBe(
      true,
    )
  })

  it("matches a multi-select when any of its values does", () => {
    const regions: Variable = { name: "Regions" }
    const euOnly = { ...identity, showWhen: { Regions: ["eu"] } }
    expect(hiddenVariables([regions, euOnly], { Regions: ["us", "eu"] }).size).toBe(0)
    expect(hiddenVariables([regions, euOnly], { Regions: ["us"] }).has("Identity")).toBe(true)
  })

  it("sees a hidden field's default, not its value, in a condition on it", () => {
    const sku: Variable = { name: "Firewall", default: false, showWhen: { Layout: ["caf"] } }
    const tier = { ...identity, name: "Tier", showWhen: { Firewall: ["true"] } }
    const hidden = hiddenVariables([layout, sku, tier], { Layout: "single", Firewall: true })
    expect([...hidden].sort()).toEqual(["Firewall", "Tier"])
  })

  it("doesn't hide a field for a condition on a variable it doesn't have, or in a cycle", () => {
    const unknown = { ...identity, showWhen: { Missing: ["x"] } }
    expect(hiddenVariables([unknown], {}).size).toBe(0)

    const a: Variable = { name: "A", showWhen: { B: ["x"] } }
    const b: Variable = { name: "B", showWhen: { A: ["x"] } }
    expect(hiddenVariables([a, b], { A: "x", B: "x" }).size).toBe(0)
  })
})

describe("showWhenProblems", () => {
  const text = (name: string, showWhen?: Record<string, string[]>): Field => ({
    name,
    type: "string",
    description: "",
    required: false,
    validations: [],
    sensitive: false,
    locked: false,
    hidden: false,
    ...(showWhen && { showWhen }),
  })
  const layout: Field = {
    ...text("Layout"),
    type: "enum",
    options: { _tag: "Listed", values: ["single", "caf"] },
  }

  it("finds nothing wrong with valid conditions", () => {
    const identity = text("Identity", { Layout: ["caf"] })
    expect(showWhenProblems([layout, identity])).toEqual([])
  })

  it("reports a condition on a variable the form doesn't have", () => {
    const identity = text("Identity", { Layuot: ["caf"] })
    expect(showWhenProblems([layout, identity])).toEqual([
      {
        variable: "Identity",
        condition: "Layuot",
        message: 'the `x-show-when` of the field "Identity" names "Layuot", which is no field here',
      },
    ])
  })

  it("reports a value that isn't one of the variable's options", () => {
    const identity = text("Identity", { Layout: ["caf", "CAF"] })
    expect(showWhenProblems([layout, identity])).toEqual([
      {
        variable: "Identity",
        condition: "Layout",
        message:
          'the `x-show-when` of the field "Identity" gives "Layout" the value "CAF", which is not one of its options (single, caf)',
      },
    ])
  })

  it("checks a value against a multi-select list's options, but not against options from an output", () => {
    const regions: Field = {
      ...text("Regions"),
      type: "list",
      items: { _tag: "Choices", options: { _tag: "Listed", values: ["eu", "us"] } },
    }
    const zones: Field = {
      ...text("Zones"),
      type: "enum",
      options: { _tag: "FromOutput", block: "zones", output: "names" },
    }
    const shown = text("Shown", { Regions: ["ap"], Zones: ["a"] })
    expect(showWhenProblems([regions, zones, shown]).map(({ message }) => message)).toEqual([
      'the `x-show-when` of the field "Shown" gives "Regions" the value "ap", which is not one of its options (eu, us)',
    ])
  })

  it("reports conditions that depend on each other in a cycle", () => {
    const a = text("A", { B: ["x"] })
    const b = text("B", { A: ["x"] })
    expect(showWhenProblems([a, b])).toEqual([
      {
        variable: "A",
        message:
          "the `x-show-when` conditions of these fields depend on each other in a cycle: A → B → A",
      },
    ])
  })
})

describe("showsOf with a value not decided yet", () => {
  const variables: ReadonlyArray<ShowWhenVariable> = [
    { name: "Late" },
    { name: "Set" },
    { name: "LateFirst", showWhen: { Late: ["x"], Set: ["y"] } },
    { name: "LateLast", showWhen: { Set: ["y"], Late: ["x"] } },
  ]
  const shows = (set: string) => {
    const isShown = showsOf(variables, (variable) => (variable.name === "Late" ? UNDECIDED : set))
    return variables.slice(2).map((variable) => isShown(variable))
  }

  it("is undefined when the other conditions hold, in either order", () => {
    expect(shows("y")).toEqual([undefined, undefined])
  })

  it("is false when another condition fails, in either order", () => {
    expect(shows("no")).toEqual([false, false])
  })
})

describe("showsOf over conditions that build on each other", () => {
  it("is undefined for a variable shown by one that isn't decided", () => {
    const variables: ReadonlyArray<ShowWhenVariable> = [
      { name: "Late" },
      { name: "Middle", showWhen: { Late: ["x"] } },
      { name: "Last", showWhen: { Middle: ["m"] } },
    ]
    const isShown = showsOf(variables, ({ name }) => (name === "Late" ? UNDECIDED : "m"))
    expect(isShown(variables[2]!)).toBeUndefined()
  })

  it("reads the conditions after one on a variable that doesn't exist", () => {
    const shown: ShowWhenVariable = { name: "Shown", showWhen: { Gone: ["x"], Set: ["y"] } }
    const variables: ReadonlyArray<ShowWhenVariable> = [{ name: "Set" }, shown]
    expect(showsOf(variables, () => "no")(shown)).toBe(false)
  })

  for (const [decided, first] of [
    ["decided", "x"],
    ["undecided", UNDECIDED],
  ] as const)
    it(`decides each variable once, ${decided}, however many conditions reach it`, () => {
      const layers = Array.from({ length: 14 }, (_, layer) =>
        ["a", "b"].map((side): ShowWhenVariable => {
          const before = { [`a${layer - 1}`]: ["x"], [`b${layer - 1}`]: ["x"] }
          return { name: `${side}${layer}`, ...(layer === 0 ? {} : { showWhen: before }) }
        }),
      ).flat()
      let read = 0
      const isShown = showsOf(layers, () => {
        read += 1
        return first
      })
      expect(isShown(layers.at(-1)!)).toBe(decided === "decided" ? true : undefined)
      expect(read).toBeLessThanOrEqual(2 * layers.length)
    })
})
