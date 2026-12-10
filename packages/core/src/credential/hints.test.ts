import { describe, expect, it } from "bun:test"
import { hintLines, pastedCode } from "./hints.ts"

// GoogleAuth never gives an empty value, so its tests don't cover the helper's contract for one.
describe("a sign-in hint's values", () => {
  it("gives a line for each value given, as inline code, and none for one not given or empty", () => {
    expect(
      hintLines([
        ["Project", "acme-prod"],
        ["Region", undefined],
        ["Tenant", ""],
      ]),
    ).toEqual(["- Project: `acme-prod`"])
    expect(pastedCode("")).toBeUndefined()
    expect(pastedCode(undefined)).toBeUndefined()
    expect(pastedCode("acme-prod")).toBe("`acme-prod`")
  })

  it("leaves out a value that can't be pasted, saying why, and gives no code for it", () => {
    const [line] = hintLines([["SSO start URL", "https://evil.example/\u202E"]])
    expect(line).toStartWith("- SSO start URL: left out, as it can't be pasted: it holds U+202E")
    expect(line).not.toContain("\u202E")
    expect(pastedCode("a\nb")).toBeUndefined()
  })
})
