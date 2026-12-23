import { afterEach, describe, expect, it } from "bun:test"
import { Option, Redacted } from "effect"
import type { CredentialRequest } from "@runbooks/blocks-core/contract"
import {
  isSensitiveOutput,
  MASK,
  type OutputValue,
  sensitiveOutput,
} from "../domain/exec/outputValues.ts"
import { clearRegisteredSecrets, registerSecret } from "../domain/vcs/redact.ts"
import { firstLeak } from "../test-utils/secretLeaks.ts"
import {
  type HeldRequest,
  holdContaining,
  holdDifferences,
  maskRequest,
  revealRequest,
  sensitiveValuesOf,
} from "./heldRequest.ts"

const TOKEN = "tok-Kx7aq2ZpkW9mR3tY"

type Texts = { readonly [name: string]: string }

const request = (
  more: Partial<Omit<CredentialRequest, "pins" | "settings">> & {
    readonly pins?: Texts
    readonly settings?: Texts
  } = {},
) =>
  ({
    detect: [],
    pins: {},
    requirements: [],
    settings: {},
    methods: Option.none(),
    defaultMethod: Option.none(),
    methodDefaults: {},
    ...more,
  }) as CredentialRequest

const heldRequest = (more: Partial<HeldRequest> = {}): HeldRequest => ({
  ...request(),
  ...more,
})

const sensitive = (value: OutputValue | undefined): boolean =>
  value !== undefined && isSensitiveOutput(value)

afterEach(clearRegisteredSecrets)

describe("holdDifferences", () => {
  it("holds a string that differs from its shown form as sensitive, with the value the sign-in takes", () => {
    const result = holdDifferences(
      request({ pins: { account: "acct-REAL-1", role: "Admin" } }),
      request({ pins: { account: MASK, role: "Admin" } }),
    )
    expect(result?.pins["account"]).toBeDefined()
    expect(sensitive(result?.pins["account"])).toBe(true)
    expect(Redacted.value(result?.pins["account"] as Redacted.Redacted<string>)).toBe("acct-REAL-1")
  })

  it("keeps a string that is equal in both plain", () => {
    const result = holdDifferences(
      request({ pins: { account: "acct-REAL-1", role: "Admin" } }),
      request({ pins: { account: MASK, role: "Admin" } }),
    )
    expect(result?.pins["role"]).toBe("Admin")
    expect(sensitive(result?.pins["role"])).toBe(false)
  })

  it("holds a string inside an Option, an array and a nested record where it differs", () => {
    const result = holdDifferences(
      request({
        defaultMethod: Option.some("sso"),
        methods: Option.some(["sso", "SECRET-METHOD"]),
        methodDefaults: { sso: { startUrl: "https://real.example/start", region: "us-east-1" } },
        requirements: [{ kind: "scopes", scopes: ["read", "SECRET-SCOPE"] }],
      }),
      request({
        defaultMethod: Option.some("sso"),
        methods: Option.some(["sso", MASK]),
        methodDefaults: { sso: { startUrl: MASK, region: "us-east-1" } },
        requirements: [{ kind: "scopes", scopes: ["read", MASK] }],
      }),
    )
    const revealed = revealRequest(result as HeldRequest)
    expect(revealed.methods).toEqual(Option.some(["sso", "SECRET-METHOD"]))
    expect(revealed.methodDefaults).toEqual({
      sso: { startUrl: "https://real.example/start", region: "us-east-1" },
    })
    expect(maskRequest(result as HeldRequest)).toEqual(
      request({
        defaultMethod: Option.some("sso"),
        methods: Option.some(["sso", MASK]),
        methodDefaults: { sso: { startUrl: MASK, region: "us-east-1" } },
        requirements: [{ kind: "scopes", scopes: ["read", MASK] }],
      }),
    )
    expect([...sensitiveValuesOf(result as HeldRequest)].sort()).toEqual(
      ["SECRET-METHOD", "SECRET-SCOPE", "https://real.example/start"].sort(),
    )
  })

  it("gives undefined where an Option is some in one and none in the other", () => {
    expect(
      holdDifferences(
        request({ defaultMethod: Option.some("sso") }),
        request({ defaultMethod: Option.none() }),
      ),
    ).toBeUndefined()
    expect(
      holdDifferences(
        request({ defaultMethod: Option.none() }),
        request({ defaultMethod: Option.some("sso") }),
      ),
    ).toBeUndefined()
  })

  it("keeps a none, and an Option it holds equal, as they are", () => {
    const result = holdDifferences(
      request({ defaultMethod: Option.some("sso") }),
      request({ defaultMethod: Option.some("sso") }),
    )
    expect(result?.defaultMethod).toEqual(Option.some("sso"))
    expect(holdDifferences(request(), request())?.defaultMethod).toEqual(Option.none())
  })

  it("gives undefined where an array has another length", () => {
    expect(
      holdDifferences(
        request({ methods: Option.some(["a", "b"]) }),
        request({ methods: Option.some(["a"]) }),
      ),
    ).toBeUndefined()
    expect(
      holdDifferences(request({ detect: [{ kind: "named", name: "x" }] }), request()),
    ).toBeUndefined()
  })

  it("gives undefined where a record has other keys", () => {
    expect(
      holdDifferences(
        request({ pins: { account: "a", role: "r" } }),
        request({ pins: { account: "a" } }),
      ),
    ).toBeUndefined()
    expect(
      holdDifferences(request({ pins: { account: "a" } }), request({ pins: { other: "a" } })),
    ).toBeUndefined()
  })

  it("keeps the value the sign-in takes where one that is no string differs, and gives undefined where its type differs", () => {
    const offers = (offersChange: boolean) => request({ levels: { role: { offersChange } } })
    const same = holdDifferences(offers(true), offers(false))
    expect(same?.levels?.["role"]?.offersChange).toBe(true)
    expect(
      holdDifferences(request({ pins: { account: "a" } }), {
        ...request(),
        pins: { account: 1 },
      } as unknown as CredentialRequest),
    ).toBeUndefined()
  })

  it("holds nothing of a request equal to its shown form", () => {
    const same = request({ pins: { account: "111" }, settings: { defaultRegion: "us-east-1" } })
    const result = holdDifferences(same, same)
    expect(sensitiveValuesOf(result as HeldRequest)).toEqual([])
  })
})

describe("holdContaining", () => {
  it("holds each string a value of 8 or more characters occurs in, as a substring, and leaves the rest plain", () => {
    const result = holdContaining(
      request({
        pins: { account: `prefix-${TOKEN}-suffix`, role: "Admin" },
        settings: { region: "eu-west-1" },
      }),
      [TOKEN],
    )
    expect(sensitive(result.pins["account"])).toBe(true)
    expect(sensitive(result.pins["role"])).toBe(false)
    expect(sensitive(result.settings["region"])).toBe(false)
    expect(sensitiveValuesOf(result)).toEqual([`prefix-${TOKEN}-suffix`])
  })

  it("holds a string in another case than the value", () => {
    const result = holdContaining(request({ pins: { account: TOKEN.toUpperCase() } }), [TOKEN])
    expect(sensitive(result.pins["account"])).toBe(true)
  })

  it("leaves us-east-1 plain for the value us, and holds the string ' US ' that it is the whole of", () => {
    const result = holdContaining(
      request({ settings: { defaultRegion: "us-east-1" }, pins: { account: " US " } }),
      ["us"],
    )
    expect(sensitive(result.settings["defaultRegion"])).toBe(false)
    expect(sensitive(result.pins["account"])).toBe(true)
  })

  it("holds a string that holds a registered known secret, and one that reads token=", () => {
    registerSecret("registered-KNOWN-secret-1")
    const result = holdContaining(
      request({
        pins: {
          account: "x registered-KNOWN-secret-1 y",
          role: "https://host.example/path?token=abcdefghijkl",
          plain: "Admin",
        },
      }),
      [],
    )
    expect(sensitive(result.pins["account"])).toBe(true)
    expect(sensitive(result.pins["role"])).toBe(true)
    expect(sensitive(result.pins["plain"])).toBe(false)
  })

  it("holds a string in an Option, an array and a nested record", () => {
    const result = holdContaining(
      request({
        methods: Option.some([TOKEN]),
        methodDefaults: { sso: { startUrl: `https://${TOKEN}.example` } },
        detect: [{ kind: "named", name: TOKEN }],
      }),
      [TOKEN],
    )
    expect([...sensitiveValuesOf(result)].sort()).toEqual(
      [TOKEN, `https://${TOKEN}.example`, TOKEN].sort(),
    )
  })
})

describe("revealRequest, maskRequest and sensitiveValuesOf", () => {
  const mixed = heldRequest({
    pins: { account: sensitiveOutput(TOKEN), role: "Admin" },
    settings: { empty: sensitiveOutput("") },
    methods: Option.some([sensitiveOutput("hidden-method-1")]),
  })

  it("reveals each sensitive string as its value, and leaves the rest as they are", () => {
    const revealed = revealRequest(mixed)
    expect<unknown>(revealed.pins).toEqual({ account: TOKEN, role: "Admin" })
    expect<unknown>(revealed.settings).toEqual({ empty: "" })
    expect(revealed.methods).toEqual(Option.some(["hidden-method-1"]))
  })

  it("masks each sensitive string as <redacted>, an empty one as empty, and the rest as they are", () => {
    const masked = maskRequest(mixed)
    expect<unknown>(masked.pins).toEqual({ account: MASK, role: "Admin" })
    expect<unknown>(masked.settings).toEqual({ empty: "" })
    expect(masked.methods).toEqual(Option.some([MASK]))
    expect(firstLeak(JSON.stringify(masked), [TOKEN, "hidden-method-1"])).toBeUndefined()
  })

  it("lists each non-empty sensitive value, in a string anywhere in the request", () => {
    expect([...sensitiveValuesOf(mixed)].sort()).toEqual([TOKEN, "hidden-method-1"].sort())
  })

  it("lists nothing for a request holding no sensitive string", () => {
    expect(sensitiveValuesOf(heldRequest({ pins: { account: "111" } }))).toEqual([])
  })
})
