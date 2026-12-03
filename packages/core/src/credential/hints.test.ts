import { describe, expect, it } from "bun:test"
import { hintLines, pastedCode } from "./hints.ts"

// Review of #1772, round 2, finding 4: GoogleAuth never gives an empty value, so its tests left
// the helper's own contract for one untested.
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
