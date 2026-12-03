import { describe, expect, it } from "bun:test"
import { gateProblem, isGated } from "./gate.ts"

const gate = { id: "mail", type: "info", confirmationText: "It arrived" }

describe("isGated", () => {
  it("needs both an id and confirmationText", () => {
    expect(isGated(gate)).toBe(true)
    expect(isGated({ id: "mail" })).toBe(false)
    expect(isGated({ confirmationText: "Ok" })).toBe(false)
  })
})

describe("gateProblem", () => {
  it("accepts an id, a type and confirmationText", () => {
    expect(gateProblem(gate)).toBeNull()
  })

  it("needs a non-empty id", () => {
    expect(gateProblem({ ...gate, id: "" })).toBe("needs a non-empty id.")
    expect(gateProblem({ ...gate, id: 3 })).toBe("needs a non-empty id.")
  })

  it("needs a valid type", () => {
    expect(gateProblem({ ...gate, type: "tip" })).toContain('has type "tip"')
  })

  it("needs a non-blank confirmationText", () => {
    expect(gateProblem({ ...gate, confirmationText: "" })).toContain("needs confirmationText")
    expect(gateProblem({ ...gate, confirmationText: "  " })).toContain("needs confirmationText")
  })

  it("refuses closable and allowPermanentHide, however they're spelled", () => {
    for (const on of [true, "true", ""]) {
      expect(gateProblem({ ...gate, closable: on })).toContain("can't be closable")
      expect(gateProblem({ ...gate, allowPermanentHide: on })).toContain(
        "can't use allowPermanentHide",
      )
    }
  })

  it("allows closable={false}", () => {
    expect(gateProblem({ ...gate, closable: false })).toBeNull()
    expect(gateProblem({ ...gate, closable: "false" })).toBeNull()
  })
})
