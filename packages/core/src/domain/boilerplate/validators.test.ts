import { describe, it, expect } from "bun:test"
import { Option } from "effect"
import { LengthRule, regexRule } from "@runbooks/blocks-core/form"
import { readBoilerplateForm } from "./formSpec.ts"
import { validateVariableValue } from "./validators.ts"

const length = (min: number, max: number, message?: string): LengthRule =>
  LengthRule.make({ kind: "length", min, max, ...(message === undefined ? {} : { message }) })

const regexOf = (pattern: string) => Option.getOrThrow(regexRule(pattern))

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
    expect(validateVariableValue(variable, 80800)).toBe("Must be 2 to 4 characters long")
  })

  it("ignores custom rules", () => {
    expect(
      validateVariableValue({ name: "x", validations: [{ kind: "custom" }] }, "anything"),
    ).toBeUndefined()
  })

  it("enforces a regex, a length and a semver rule, and takes a right URL and a right alphanumeric value and refuses a wrong one of each", () => {
    const code = {
      name: "code",
      required: true,
      validations: [regexOf("^[A-Z]{3}$"), length(3, 3)],
    }
    const version = { name: "version", validations: [{ kind: "semver" as const }] }
    expect(validateVariableValue(code, "")).toBe("code is required")
    expect(validateVariableValue(code, "abc")).toBe("Must match ^[A-Z]{3}$")
    expect(validateVariableValue(code, "ABC")).toBeUndefined()
    expect(validateVariableValue(version, "1.2")).toBe(
      "Must be a valid semantic version (e.g., 1.2.3)",
    )
    expect(validateVariableValue(version, "v1.2.3")).toBeUndefined()
    const link = { name: "link", validations: [{ kind: "url" as const }] }
    const tag = { name: "tag", validations: [{ kind: "alphanumeric" as const }] }
    expect(validateVariableValue(link, "https://example.com")).toBeUndefined()
    expect(validateVariableValue(tag, "abc123")).toBeUndefined()
    expect(validateVariableValue(link, "example.com")).toBeDefined()
    expect(validateVariableValue(tag, "abc-123")).toBeDefined()
  })
})

describe("a regex rule", () => {
  // RegExp.source writes a `/` as `\/` and a line break as `\n`, hence these patterns.
  it("says its pattern as boilerplate.yml writes it", () => {
    const written = [
      "^[a-z]+/[a-z]+$",
      String.raw`^v\d+\.\d+$`,
      "a.b",
      String.raw`^\/$`,
      "x\ny",
      " a b ",
    ]
    const { spec, problems } = readBoilerplateForm({
      variables: written.map((regex, index) => ({
        name: `v${index}`,
        validations: [{ type: "regex", regex }],
      })),
    })
    expect(problems).toEqual([])
    expect(spec.fields.map((field) => validateVariableValue(field, "!!!"))).toEqual(
      written.map((pattern) => `Must match ${pattern}`),
    )
  })

  it("matches its pattern anywhere in the value unless it is anchored", () => {
    const rule = { name: "x", validations: [regexOf("[0-9]")] }
    expect(validateVariableValue(rule, "ab1")).toBeUndefined()
    expect(validateVariableValue(rule, "abc")).toBe("Must match [0-9]")
  })
})

describe("a length rule", () => {
  it("takes a value from its least length to its greatest, and says what length it wants", () => {
    const check = (min: number, max: number, value: unknown) =>
      validateVariableValue({ name: "x", validations: [length(min, max)] }, value)
    expect(check(1, 64, "a".repeat(65))).toBe("Must be 1 to 64 characters long")
    expect(check(1, 64, "a".repeat(64))).toBeUndefined()
    expect(check(3, 3, "ab")).toBe("Must be exactly 3 characters long")
    expect(check(1, 1, "ab")).toBe("Must be exactly 1 character long")
    expect(check(0, 256, "a".repeat(257))).toBe("Must be at most 256 characters long")
    expect(check(-1, 2, "abc")).toBe("Must be at most 2 characters long")
  })

  it("sets no limit with a bound of 0 or less, as Boilerplate does", () => {
    const check = (min: number, max: number, value: string) =>
      validateVariableValue({ name: "x", validations: [length(min, max)] }, value)
    expect(check(0, 0, "a".repeat(1000))).toBeUndefined()
    expect(check(-3, -1, "a".repeat(1000))).toBeUndefined()
    expect(check(0, 3, "a".repeat(3))).toBeUndefined()
  })

  it("counts a text's UTF-8 bytes, as Boilerplate does", () => {
    const variable = { name: "x", validations: [length(1, 4)] }
    expect(validateVariableValue(variable, "abcd")).toBeUndefined()
    expect(validateVariableValue(variable, "abcé")).toBe("Must be 1 to 4 characters long")
    expect(validateVariableValue(variable, "😀")).toBeUndefined()
    expect(validateVariableValue(variable, "é😀")).toBe("Must be 1 to 4 characters long")
  })

  it("counts a list's items and a map's entries, and leaves an empty one to the required check", () => {
    const variable = { name: "x", validations: [length(1, 2)] }
    expect(validateVariableValue(variable, ["a", "b"])).toBeUndefined()
    expect(validateVariableValue(variable, ["a", "b", "c"])).toBe("Must have 1 to 2 items")
    expect(validateVariableValue(variable, { a: 1, b: 2, c: 3 })).toBe("Must have 1 to 2 entries")
    expect(validateVariableValue(variable, [])).toBeUndefined()
    expect(validateVariableValue({ ...variable, required: true }, [])).toBe("x is required")
    const one = { name: "x", validations: [length(0, 1)] }
    expect(validateVariableValue(one, ["a", "b"])).toBe("Must have at most 1 item")
    expect(validateVariableValue(one, { a: 1, b: 2 })).toBe("Must have at most 1 entry")
    const exactly = { name: "x", validations: [length(2, 2)] }
    expect(validateVariableValue(exactly, ["a"])).toBe("Must have exactly 2 items")
  })

  it("prefers a rule's own message", () => {
    const variable = { name: "x", validations: [length(3, 24, "3 to 24 characters, please")] }
    expect(validateVariableValue(variable, "ab")).toBe("3 to 24 characters, please")
    expect(validateVariableValue({ ...variable }, ["a"])).toBe("3 to 24 characters, please")
  })
})

describe("a regex rule against a list or a map", () => {
  it("checks only text: a list's items and a map's entries are never matched", () => {
    const variable = { name: "x", validations: [regexOf("^[a-z]+$")] }
    expect(validateVariableValue(variable, "Abc")).toBe("Must match ^[a-z]+$")
    expect(validateVariableValue(variable, ["Abc"])).toBeUndefined()
    expect(validateVariableValue(variable, { Abc: "Abc" })).toBeUndefined()
  })
})
