import { describe, expect, it } from "bun:test"
import { filledName } from "./nameLookups.ts"

const values: Readonly<Record<string, string>> = { ".A": "a", ".B": "b", ".Braces": "{{ .A }}" }
const filled = (text: string) => filledName(text, (code) => values[code])

describe("a name filled in before rendering", () => {
  it("has each action replaced by its value", () => {
    expect(filled("{{ .A }}/x-{{.B}}.txt")).toBe("a/x-b.txt")
  })

  it("is none with an action that isn't closed, or where a value leaves a {{ in it", () => {
    expect(filled("{{ .A }}/{{ .B.txt")).toBeUndefined()
    expect(filled("{{ .Braces }}.txt")).toBeUndefined()
  })
})
