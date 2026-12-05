import { describe, expect, it } from "bun:test"
import { Result, Schema } from "effect"
import { defaultSources, methodList, methodsIssues, methodTab } from "./methodTab.ts"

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

describe("a credential block's methods", () => {
  const METHODS = {
    service_account: "Service Account Key",
    oauth: "Google Sign-In",
    gcloud: "gcloud Config",
  }
  const list = methodList(METHODS)
  const refused = (methods: unknown) => {
    const result = Schema.decodeUnknownResult(list)(methods)
    return Result.isSuccess(result) ? undefined : String(result.failure)
  }
  const ALL =
    '"service_account" (Service Account Key), "oauth" (Google Sign-In) or "gcloud" (gcloud Config)'

  it("takes one or more of its method ids, in any order, an id named twice among them", () => {
    for (const each of [["gcloud"], ["oauth", "service_account"], ["oauth", "gcloud", "oauth"]])
      expect(refused(each)).toBeUndefined()
  })

  it("refuses a list of none, naming each id it has", () => {
    expect(refused([])).toContain(`it lists no method: list one or more of ${ALL}`)
  })

  it("refuses an id it has no method for, a value it reads among them, naming each such id once and each id it has", () => {
    expect(refused(["oauth", "adc", "{{ .inputs.m }}", "adc"])).toContain(
      `it names "adc", "{{ .inputs.m }}", which the block has no method for: its methods are ${ALL}`,
    )
    expect(refused(["constructor"])).toContain('it names "constructor"')
  })

  it("refuses what is not a list of text", () => {
    for (const each of ["gcloud", [1], false]) expect(refused(each)).toBeDefined()
  })

  describe("and the props that need a method it leaves out", () => {
    const TIES = { adc: "gcloud", gcloud: "gcloud" }

    it("finds nothing without methods, or when it offers what they need", () => {
      for (const p of [
        { defaultTab: "gcloud", detectCredentials: ["adc"] },
        { methods: [], defaultTab: "gcloud" },
        { methods: ["oauth", "gcloud"], defaultTab: "gcloud", detectCredentials: ["env", "adc"] },
        { methods: ["oauth"], defaultTab: "{{ .inputs.tab }}", detectCredentials: false },
        { methods: ["oauth"], detectCredentials: ["env", { block: "keys" }] },
      ] as const)
        expect(methodsIssues(p, METHODS, TIES)).toEqual([])
    })

    it("refuses a defaultTab it leaves out at defaultTab, naming the ids it offers", () => {
      expect(
        methodsIssues(
          { methods: ["oauth", "service_account", "oauth"], defaultTab: "gcloud" },
          METHODS,
        ),
      ).toEqual([
        {
          path: ["defaultTab"],
          issue:
            'it is "gcloud", which methods leaves out: it is "oauth" (Google Sign-In) or "service_account" (Service Account Key), or methods names "gcloud" too',
        },
      ])
    })

    it("refuses at detectCredentials the sources that find a login of a method it leaves out, in one issue per method", () => {
      const issues = (detectCredentials: ReadonlyArray<string>) =>
        methodsIssues({ methods: ["service_account"], detectCredentials }, METHODS, TIES)
      expect(issues(["adc", "env", "gcloud", "adc"])).toEqual([
        {
          path: ["detectCredentials"],
          issue:
            '"adc" and "gcloud" find a login for gcloud Config, which methods leaves out: take them out, or add "gcloud" to methods',
        },
      ])
      expect(issues(["env", "gcloud"])).toEqual([
        {
          path: ["detectCredentials"],
          issue:
            '"gcloud" finds a login for gcloud Config, which methods leaves out: take it out, or add "gcloud" to methods',
        },
      ])
    })

    it("leaves out of the default sources each that finds a login of a method it leaves out", () => {
      const DEFAULT = ["env", "adc"] as const
      expect(defaultSources(DEFAULT, undefined, TIES)).toEqual(["env", "adc"])
      expect(defaultSources(DEFAULT, [], TIES)).toEqual(["env", "adc"])
      expect(defaultSources(DEFAULT, ["gcloud"], TIES)).toEqual(["env", "adc"])
      expect(defaultSources(DEFAULT, ["oauth", "service_account"], TIES)).toEqual(["env"])
    })
  })
})
