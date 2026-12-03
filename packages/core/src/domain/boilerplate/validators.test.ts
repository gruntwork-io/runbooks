import { describe, it, expect } from "bun:test"
import { Effect } from "effect"
import { parseBoilerplateConfig } from "./config.ts"
import { unusableArguments, validateVariableValue } from "./validators.ts"

describe("validateVariableValue", () => {
  const required = { name: "project_name", required: true, validations: [] }

  it("reports a missing required value using the variable name by default", () => {
    expect(validateVariableValue(required, undefined)).toBe("project_name is required")
    expect(validateVariableValue(required, null)).toBe("project_name is required")
    expect(validateVariableValue(required, "")).toBe("project_name is required")
  })

  it("uses the given label in the required message", () => {
    expect(validateVariableValue(required, "", "Project Name")).toBe("Project Name is required")
  })

  it("treats lists of only empty elements and maps with no keys as empty", () => {
    expect(validateVariableValue(required, [])).toBe("project_name is required")
    expect(validateVariableValue(required, ["", null])).toBe("project_name is required")
    expect(validateVariableValue(required, {})).toBe("project_name is required")
    expect(validateVariableValue(required, ["", "a"])).toBeUndefined()
    expect(validateVariableValue(required, { a: "" })).toBeUndefined()
  })

  // A tuple's bool element starts as false (what its select shows), so a tuple
  // whose other elements are blank has not been filled in. A tuple of only
  // bools holds a complete value from the start, so all-false is filled.
  it("treats a list whose only non-blank elements are false as empty", () => {
    expect(validateVariableValue(required, ["", false])).toBe("project_name is required")
    expect(validateVariableValue(required, ["", true])).toBeUndefined()
    expect(validateVariableValue(required, ["", 0])).toBeUndefined()
    expect(validateVariableValue(required, [false, false])).toBeUndefined()
  })

  it("does not treat false or 0 as empty", () => {
    expect(validateVariableValue(required, false)).toBeUndefined()
    expect(validateVariableValue(required, 0)).toBeUndefined()
  })

  it("checks required before the other rules", () => {
    const variable = { name: "email", required: true, validations: [{ type: "email" }] }
    expect(validateVariableValue(variable, "")).toBe("email is required")
    expect(validateVariableValue(variable, "nope")).toBe("Must be a valid email address")
  })

  it("skips the rules for an empty optional value", () => {
    const variable = { name: "email", validations: [{ type: "email" }] }
    expect(validateVariableValue(variable, "")).toBeUndefined()
    expect(validateVariableValue(variable, undefined)).toBeUndefined()
  })

  it("returns the first failing rule's message", () => {
    const variable = {
      name: "code",
      validations: [
        { type: "alpha", message: "letters only" },
        { type: "length", args: [1, 2], message: "too long" },
      ],
    }
    expect(validateVariableValue(variable, "123")).toBe("letters only")
    expect(validateVariableValue(variable, "abc")).toBe("too long")
    expect(validateVariableValue(variable, "ab")).toBeUndefined()
  })

  it("applies the rules to the value's string form", () => {
    const variable = {
      name: "port",
      validations: [{ type: "digit" }, { type: "length", args: [2, 4] }],
    }
    expect(validateVariableValue(variable, 8080)).toBeUndefined()
    expect(validateVariableValue(variable, 80800)).toBe("Must be between 2 and 4 characters")
  })

  it("ignores custom rules", () => {
    expect(
      validateVariableValue({ name: "x", validations: [{ type: "custom" }] }, "anything"),
    ).toBeUndefined()
  })

  it("enforces the rules parseBoilerplateConfig produces", () => {
    const config = Effect.runSync(
      parseBoilerplateConfig(`
variables:
  - name: code
    validations:
      - type: required
        message: Code is required
      - type: regex
        regex: "^[A-Z]{3}$"
      - type: length
        min: 3
        max: 3
  - name: version
    validations:
      - semver
`),
    )
    expect(config.variables).toHaveLength(2)
    const code = config.variables[0]!
    const version = config.variables[1]!
    expect(validateVariableValue(code, "")).toBe("code is required")
    expect(validateVariableValue(code, "abc")).toBe("Must match pattern: ^[A-Z]{3}$")
    expect(validateVariableValue(code, "ABC")).toBeUndefined()
    expect(validateVariableValue(version, "1.2")).toBe(
      "Must be a valid semantic version (e.g., 1.2.3)",
    )
    expect(validateVariableValue(version, "v1.2.3")).toBeUndefined()
  })
})

describe("validateVariableValue with options from an output", () => {
  const optionsFrom = {
    expression: "{{ fromJson .outputs.list_regions.regions }}",
    blockId: "list_regions",
    outputName: "regions",
  }

  it("checks the value against the options once they're read", () => {
    const variable = { name: "Location", type: "enum", optionsFrom, options: ["eastus"] }
    expect(validateVariableValue(variable, "eastus")).toBeUndefined()
    expect(validateVariableValue(variable, "westus")).toBe('"westus" isn\'t one of the options.')
  })

  it("doesn't check them before", () => {
    expect(validateVariableValue({ name: "Location", type: "enum", optionsFrom }, "westus")).toBe(
      undefined,
    )
  })

  it("leaves a static list to its control, as before", () => {
    expect(
      validateVariableValue({ name: "env", type: "enum", options: ["dev"] }, "prod"),
    ).toBeUndefined()
  })
})

describe("unusableArguments", () => {
  /** The validator's message for `value` in a field with one `type` validation of `args`. */
  const validate = (type: "length" | "regex", args: ReadonlyArray<unknown>, value: string) =>
    validateVariableValue({ name: "field", validations: [{ type, args }] }, value)
  const VALUES = ["a", "abcde", "a".repeat(40)]

  it("refuses what the validator skips, so the field takes any value", () => {
    const skipped = [
      ["length", [3]],
      ["length", []],
      ["regex", []],
      ["regex", ["[0-9"]],
    ] as const
    for (const [type, args] of skipped) {
      expect(unusableArguments(type, args)).toBeDefined()
      for (const value of VALUES) expect(validate(type, args, value)).toBeUndefined()
    }
  })

  it("refuses a length bound that is no number, which the validator refuses every value with", () => {
    for (const args of [
      ["a", "b"],
      [Number.NaN, 5],
      [1, "x"],
    ]) {
      expect(unusableArguments("length", args)).toBeDefined()
      for (const value of VALUES) expect(validate("length", args, value)).toMatch(/NaN/)
    }
  })

  // The validator reads an infinite bound, but would name it in its message.
  it("refuses an infinite length bound", () => {
    expect(unusableArguments("length", [0, Number.POSITIVE_INFINITY])).toBeDefined()
    expect(unusableArguments("length", [Number.NEGATIVE_INFINITY, 5])).toBeDefined()
    expect(validate("length", [3, Number.POSITIVE_INFINITY], "ab")).toBe(
      "Must be between 3 and Infinity characters",
    )
  })

  it("refuses a length whose least is above its greatest, which the validator refuses every value with", () => {
    expect(unusableArguments("length", [10, 5])).toBeDefined()
    expect(unusableArguments("length", ["6", "5"])).toBeDefined()
    for (const value of [...VALUES, "a".repeat(5), "a".repeat(10)])
      expect(validate("length", [10, 5], value)).toBe("Must be between 10 and 5 characters")
  })

  it("takes two finite bounds and a pattern that compiles, which the validator checks", () => {
    expect(unusableArguments("length", [2, 5])).toBeUndefined()
    expect(unusableArguments("length", [5, 5])).toBeUndefined()
    expect(unusableArguments("length", ["2", "5"])).toBeUndefined()
    expect(unusableArguments("regex", ["^[a-z]+$"])).toBeUndefined()
    expect(VALUES.map((value) => validate("length", [2, 5], value))).toEqual([
      "Must be between 2 and 5 characters",
      undefined,
      "Must be between 2 and 5 characters",
    ])
  })
})
