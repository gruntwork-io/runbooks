import { describe, expect, it } from "bun:test"
import { Result, Schema } from "effect"
import { methodTab } from "./methodTab.ts"

const refusal = (schema: Schema.Codec<string>, tab: string) => {
  const result = Schema.decodeUnknownResult(schema)(tab)
  return Result.isSuccess(result) ? undefined : String(result.failure)
}

describe("a credential block's defaultTab", () => {
  const tab = methodTab({
    credentials: "Static Credentials",
    sso: "AWS SSO",
    profile: "Local Profile",
  })

  it("takes each method's id, and a value it reads, which is checked once filled", () => {
    for (const each of ["credentials", "sso", "profile", "{{ .inputs.Tab }}"])
      expect(refusal(tab, each)).toBeUndefined()
  })

  it("refuses an id it has no method for, naming each id it has", () => {
    for (const each of ["SSO", "token", "", "constructor"])
      expect(refusal(tab, each)).toContain(
        'it is "credentials" (Static Credentials), "sso" (AWS SSO) or "profile" (Local Profile): the method the block opens on',
      )
  })

  it("names two methods with no comma", () => {
    expect(
      refusal(methodTab({ oauth: "Sign in with GitHub", pat: "Personal Access Token" }), "PAT"),
    ).toContain('it is "oauth" (Sign in with GitHub) or "pat" (Personal Access Token): the method')
  })
})
