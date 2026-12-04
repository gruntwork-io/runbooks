import { describe, it, expect } from "bun:test"
import { LengthRule } from "@runbooks/blocks-core/form"
import { readBoilerplateForm } from "./formSpec.ts"
import { validateVariableValue } from "./validators.ts"

const length = (min: number, max: number, message?: string): LengthRule =>
  LengthRule.make({ kind: "length", min, max, ...(message === undefined ? {} : { message }) })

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
    const variable = { name: "email", required: true, validations: [{ kind: "email" as const }] }
    expect(validateVariableValue(variable, "")).toBe("email is required")
    expect(validateVariableValue(variable, "nope")).toBe("Must be a valid email address")
  })

  it("skips the rules for an empty optional value", () => {
    const variable = { name: "email", validations: [{ kind: "email" as const }] }
    expect(validateVariableValue(variable, "")).toBeUndefined()
    expect(validateVariableValue(variable, undefined)).toBeUndefined()
  })

  it("returns the first failing rule's message", () => {
    const variable = {
      name: "code",
      validations: [{ kind: "alpha" as const, message: "letters only" }, length(1, 2, "too long")],
    }
    expect(validateVariableValue(variable, "123")).toBe("letters only")
    expect(validateVariableValue(variable, "abc")).toBe("too long")
    expect(validateVariableValue(variable, "ab")).toBeUndefined()
  })

  it("applies the rules to the value's string form", () => {
    const variable = {
      name: "port",
      validations: [{ kind: "digit" as const }, length(2, 4)],
    }
    expect(validateVariableValue(variable, 8080)).toBeUndefined()
    expect(validateVariableValue(variable, 80800)).toBe("Must be between 2 and 4 characters")
  })

  it("ignores custom rules", () => {
    expect(
      validateVariableValue({ name: "x", validations: [{ kind: "custom" }] }, "anything"),
    ).toBeUndefined()
  })

  it("enforces a regex, a length and a semver rule", () => {
    const code = {
      name: "code",
      required: true,
      validations: [{ kind: "regex" as const, pattern: /^[A-Z]{3}$/ }, length(3, 3)],
    }
    const version = { name: "version", validations: [{ kind: "semver" as const }] }
    expect(validateVariableValue(code, "")).toBe("code is required")
    expect(validateVariableValue(code, "abc")).toBe("Must match pattern: ^[A-Z]{3}$")
    expect(validateVariableValue(code, "ABC")).toBeUndefined()
    expect(validateVariableValue(version, "1.2")).toBe(
      "Must be a valid semantic version (e.g., 1.2.3)",
    )
    expect(validateVariableValue(version, "v1.2.3")).toBeUndefined()
  })
})

describe("a regex rule", () => {
  // `RegExp.source` writes a `/` as `\/` and a line break as `\n`.
  it("says its pattern as boilerplate.yml writes it", () => {
    const written = ["^[a-z]+/[a-z]+$", String.raw`^v\d+\.\d+$`, "a.b", String.raw`^\/$`, "x\ny"]
    const { spec, problems } = readBoilerplateForm({
      variables: written.map((regex, index) => ({
        name: `v${index}`,
        validations: [{ type: "regex", regex }],
      })),
    })
    expect(problems).toEqual([])
    expect(spec.fields.map((field) => validateVariableValue(field, "!!!"))).toEqual(
      written.map((pattern) => `Must match pattern: ${pattern}`),
    )
  })

  it("matches its pattern anywhere in the value unless it is anchored", () => {
    const rule = { name: "x", validations: [{ kind: "regex" as const, pattern: /[0-9]/ }] }
    expect(validateVariableValue(rule, "ab1")).toBeUndefined()
    expect(validateVariableValue(rule, "abc")).toBe("Must match pattern: [0-9]")
  })

  // `test` on a `g` pattern starts where its last match ended, so a value
  // just checked would fail the second time.
  it("checks a value alike each time, though its pattern has the g flag (fails if it matches with test)", () => {
    const rule = { name: "x", validations: [{ kind: "regex" as const, pattern: /b/g }] }
    expect(["xb", "xb", "xb"].map((value) => validateVariableValue(rule, value))).toEqual([
      undefined,
      undefined,
      undefined,
    ])
  })
})

describe("a length rule", () => {
  it("takes a value from its least length to its greatest", () => {
    const rule = { name: "x", validations: [length(2, 5)] }
    expect(
      ["a", "abcde", "a".repeat(40)].map((value) => validateVariableValue(rule, value)),
    ).toEqual([
      "Must be between 2 and 5 characters",
      undefined,
      "Must be between 2 and 5 characters",
    ])
  })
})
