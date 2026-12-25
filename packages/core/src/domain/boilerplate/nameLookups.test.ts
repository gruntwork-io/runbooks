import { describe, expect, it } from "bun:test"
import { Result } from "effect"
import { filledName, nameLookups } from "./nameLookups.ts"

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

  it("is none with a trim marker, which drops the white space beside it, or a third brace", () => {
    for (const text of [".. {{- .A }}/f", "{{ .A -}} /f", "{{{ .A }}", "{{{{ .A }}"])
      expect(filled(text)).toBeUndefined()
    expect(filled("{{ .A }}}")).toBe("a}")
  })
})

describe("the names of a template that use a value", () => {
  it("passes over those in a folder the template skips, and no other", () => {
    const texts = new Map(
      ["{{ .Token }}.txt", "parts/{{ .Token }}.txt", "parts2/{{ .Token }}.txt"]
        .map((file): [string, string] => [`t/${file}`, "body"])
        .concat([["t/boilerplate.yml", "skip_files:\n  - path: parts/**\n"]]),
    )
    const names = Result.getOrThrow(nameLookups("t", texts))
    expect(names.map(({ text }) => text)).toEqual(["{{ .Token }}.txt", "parts2/{{ .Token }}.txt"])
  })
})
