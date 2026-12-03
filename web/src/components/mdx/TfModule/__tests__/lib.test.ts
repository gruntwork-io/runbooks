import { describe, it, expect } from "vitest"
import type { TfModuleVariable } from "../../../../../../src/domain/tf-module/types"
import { fieldError, pathError, unitPath } from "../lib"

describe("fieldError", () => {
  it("checks a list's count against length(), not each item's length", () => {
    const owners: TfModuleVariable = {
      name: "owners",
      label: "Owners",
      description: "",
      tfType: "list(string)",
      kind: "list",
      hasDefault: false,
      sensitive: false,
      primary: true,
      checks: [{ kind: "count", min: 1, max: 2, message: "One or two owners." }],
    }
    expect(fieldError(owners, ["alice@example.com"])).toBeUndefined()
    expect(fieldError(owners, ["a@example.com", "b@example.com", "c@example.com"])).toBe(
      "One or two owners.",
    )
  })
})

describe("unitPath", () => {
  it("puts the code at the block's path, or under its id", () => {
    const values = { id: "team@example.com" }
    expect(unitPath("groups/{{ .id }}", "group", values)).toBe("groups/team@example.com")
    expect(unitPath(undefined, "group", values)).toBe("group")
  })

  it("reads an input as {{ .inputs.name }}, as other blocks' props write it", () => {
    const values = { id: "team@example.com" }
    expect(unitPath("groups/{{ .inputs.id }}", "group", values)).toBe("groups/team@example.com")
    expect(unitPath("{{ if .inputs.id }}x{{ end }}", "group", values)).toBe("x")
  })

  it("says what's wrong with a path it can't read, rather than throwing", () => {
    expect(pathError("groups/{{ .outputs.x.y }}")).toContain("isn't supported")
    expect(pathError("groups/{{ .inputs.id }}")).toBeUndefined()
    expect(pathError(undefined)).toBeUndefined()
  })
})
