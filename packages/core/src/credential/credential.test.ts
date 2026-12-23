import { describe, expect, expectTypeOf, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { DateTime, Effect, Option, Redacted, Schema } from "effect"
import { CredentialError, CredentialErrorKind } from "@runbooks/blocks-core/contract"
import * as Wire from "../plugin/generated/credential.ts"
import {
  CredentialAction,
  type CredentialState,
  CredentialState as CredentialStateSchema,
  MAX_PROVIDER_WORDS,
  MAX_ROW_NAME,
  MAX_UNMET_NAME,
  MethodLookView,
  RowStatus,
  machineLogin,
  holdsRun,
  providerWords,
  signInFixes,
  whyUnreached,
} from "./lifecycle.ts"
import {
  CredentialProviders,
  Identity,
  Level,
  MAX_CHOICE_PARENT,
  MAX_CHOICES,
  MAX_TYPED_TARGET,
  Method,
  MethodField,
  noCredentialProviders,
  ProviderInfo,
  Target,
} from "./provider.ts"

const decode =
  <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  (input: unknown) =>
    Schema.decodeUnknownSync(schema)(input)

const identity = {
  principal: "arn:aws:sts::123456789012:assumed-role/Admin/me",
  kind: "role" as const,
  method: "sso",
  targets: { account: { id: "123456789012", name: "prod" }, role: { id: "Admin", name: "Admin" } },
}

describe("credential wire schema", () => {
  it("accepts the proposal's configure exchange for AWS", () => {
    const result = decode(Wire.ConfigureResult)({
      protocolVersion: "1",
      driverVersion: "0.1.0",
      cloud: "aws",
      methods: [
        {
          name: "sso",
          label: "SSO",
          fields: [
            { name: "startUrl", label: "Start URL", required: true, secret: false },
            { name: "region", label: "Region", required: true, secret: false },
          ],
        },
      ],
      levels: [
        { name: "account", label: "Account", chosen: "afterSignIn" },
        { name: "role", label: "Role", chosen: "afterSignIn" },
      ],
      sources: [],
      requirements: [],
      names: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_REGION"],
    })
    expect(result.levels.map((l) => l.name)).toEqual(["account", "role"])
    expect(() =>
      decode(Wire.ConfigureParams)({ protocolVersion: "1", caller: "runbooks/0.31.0" }),
    ).toThrow()
  })

  it("gives a provider the block's settings when it is configured", () => {
    const params = decode(Wire.ConfigureParams)({
      protocolVersion: "1",
      caller: "runbooks/0.31.0",
      callTimeoutsMillis: { configure: 30_000 },
      stateDir: "/state/s1/aws",
      settings: { defaultRegion: "eu-west-1" },
    })
    expect(params.settings).toEqual({ defaultRegion: "eu-west-1" })
    expect(() =>
      decode(Wire.ConfigureParams)({ ...params, settings: { defaultRegion: 1 } }),
    ).toThrow()
  })

  it("decodes detect, signIn.prompt, env and the error data a block branches on", () => {
    expect(decode(Wire.DetectResult)({ found: false }).found).toBe(false)
    expect(decode(Wire.DetectResult)({ found: true, identity, source: "env" }).found).toBe(true)
    expect(() => decode(Wire.DetectResult)({ found: true, source: "env" })).toThrow()
    expect(
      decode(Wire.SignInPrompt)({ request: 2, kind: "openUrl", url: "https://d.example/" }).kind,
    ).toBe("openUrl")
    const env = decode(Wire.EnvResult)({
      values: [
        {
          name: "AWS_REGION",
          value: "us-east-1",
          sensitive: false,
          to: ["env", "output"],
          file: false,
        },
      ],
      expiresAt: "2026-11-24T18:00:00Z",
    })
    expect(env.values[0]?.to).toEqual(["env", "output"])
    expect(
      decode(Wire.RequirementNotMetData)({
        kind: "requirementNotMet",
        unmet: [{ kind: "scopes", scopes: ["repo"] }],
      }).unmet,
    ).toHaveLength(1)
    expect(() => decode(Wire.ToolMissingData)({ kind: "toolMissing", tool: "az" })).toThrow()
  })

  it("says of every env value whether it is a file the plugin wrote", () => {
    const value = {
      name: "KEY_FILE",
      value: "/state/s1/gcp/key.json",
      sensitive: false,
      to: ["env"],
    }
    expect(decode(Wire.EnvValue)({ ...value, file: true }).file).toBe(true)
    expect(Option.isNone(Schema.decodeUnknownOption(Wire.EnvValue)(value))).toBe(true)
  })

  it("carries at most 10 warnings with an identity, on the wire and in the engine", () => {
    const warned = (count: number) => ({
      ...identity,
      warnings: Array.from({ length: count }, (_, i) => ({
        message: `Region ${i} is not enabled.`,
      })),
    })
    for (const schema of [Wire.Identity, Identity]) {
      expect(decode(schema)(warned(10)).warnings).toHaveLength(10)
      expect(() => decode(schema)(warned(11))).toThrow()
    }
  })

  it("lists at most 10 places a target was found, each named in at most 32 characters", () => {
    const found = (foundIn: ReadonlyArray<string>) => ({
      id: "gitlab.com",
      name: "gitlab.com",
      foundIn,
    })
    const sources = (count: number) => Array.from({ length: count }, (_, i) => `source${i}`)
    expect(decode(Target)(found(sources(10))).foundIn).toHaveLength(10)
    expect(() => decode(Target)(found(sources(11)))).toThrow()
    expect(decode(Target)(found(["x".repeat(32)])).foundIn).toEqual(["x".repeat(32)])
    expect(() => decode(Target)(found(["x".repeat(33)]))).toThrow()
  })

  it("lets a field list at most 1,000 choices, and never on a secret field", () => {
    const profile = { name: "profile", label: "Profile", required: true }
    const choices = (count: number) =>
      Array.from({ length: count }, (_, i) => ({ value: `p${i}`, label: `Profile ${i}` }))
    for (const schema of [Wire.Field, MethodField]) {
      expect(
        decode(schema)({ ...profile, secret: false, choices: choices(1000) }).choices,
      ).toHaveLength(1000)
      expect(() => decode(schema)({ ...profile, secret: false, choices: choices(1001) })).toThrow()
    }
    expect(() => decode(MethodField)({ ...profile, secret: true, choices: choices(1) })).toThrow()
  })

  it("lets a field's choice have an empty value, on the wire and in the engine, for a choice that means none", () => {
    const field = {
      name: "configuration",
      label: "gcloud configuration",
      required: false,
      secret: false,
      choices: [
        { value: "", label: "No configuration" },
        { value: "default", label: "default" },
      ],
    }
    for (const schema of [Wire.Field, MethodField])
      expect(decode(schema)(field).choices?.map((choice) => choice.value)).toEqual(["", "default"])
  })

  it("decodes a choice's detail and why it can't be used, on a field and in a choices result", () => {
    const choice = {
      value: "prod",
      label: "prod",
      detail: "project acme-prod, region us-central1",
      unavailable: "set up for fake-other@example.com, not the account signed in",
    }
    const field = { name: "configuration", label: "Configuration", required: false, secret: false }
    expect(decode(Wire.Field)({ ...field, choices: [choice] }).choices).toEqual([choice])
    expect(
      decode(Wire.ChoicesResult)({ choices: [choice, { value: "dev", label: "dev" }] }),
    ).toEqual({ choices: [choice, { value: "dev", label: "dev" }] })
    expect(() => decode(Wire.Choice)({ ...choice, detail: 1 })).toThrow()
    expect(() => decode(Wire.Choice)({ ...choice, unavailable: false })).toThrow()
    expect(() => decode(Wire.Choice)({ label: "prod" })).toThrow()
  })

  it("decodes at most 1,000 choices in a choices result, asked for by a list of at most 64 code points under a parent of at most 256", () => {
    const choices = (count: number) =>
      Array.from({ length: count }, (_, i) => ({ value: `z${i}`, label: `Zone ${i}` }))
    expect(decode(Wire.ChoicesResult)({ choices: choices(1000) }).choices).toHaveLength(1000)
    expect(() => decode(Wire.ChoicesResult)({ choices: choices(1001) })).toThrow()
    expect(() => decode(Wire.ChoicesResult)({})).toThrow()
    expect(decode(Wire.ChoicesParams)({ list: "zone", parent: "us-central1" })).toEqual({
      list: "zone",
      parent: "us-central1",
    })
    expect(decode(Wire.ChoicesParams)({ list: "region" })).toEqual({ list: "region" })
    expect(
      decode(Wire.ChoicesParams)({ list: String.fromCodePoint(0x1f600).repeat(64) }).list,
    ).toHaveLength(128)
    expect(() => decode(Wire.ChoicesParams)({ list: "x".repeat(65) })).toThrow()
    expect(() => decode(Wire.ChoicesParams)({ list: "zone", parent: "x".repeat(257) })).toThrow()
    expect(() => decode(Wire.ChoicesParams)({ parent: "us-central1" })).toThrow()
  })

  it("decodes the choice lists configure names, none when it names none, each of at most 64 code points", () => {
    const configured = {
      protocolVersion: "1",
      driverVersion: "0.4.0",
      cloud: "gcp",
      methods: [],
      levels: [],
      sources: [],
      requirements: [],
      names: [],
    }
    expect(
      decode(Wire.ConfigureResult)({ ...configured, choiceLists: ["region", "zone"] }).choiceLists,
    ).toEqual(["region", "zone"])
    expect(decode(Wire.ConfigureResult)(configured).choiceLists).toBeUndefined()
    expect(
      decode(Wire.ConfigureResult)({ ...configured, choiceLists: ["x".repeat(64)] }).choiceLists,
    ).toEqual(["x".repeat(64)])
    expect(() =>
      decode(Wire.ConfigureResult)({ ...configured, choiceLists: ["x".repeat(65)] }),
    ).toThrow()
    expect(() => decode(Wire.ConfigureResult)({ ...configured, choiceLists: "region" })).toThrow()
  })

  it("decodes a targets result the plugin cut short, and one it didn't", () => {
    const targets = [{ id: "111111111111", name: "fake-production" }]
    expect(decode(Wire.TargetsResult)({ targets, more: true }).more).toBe(true)
    expect(decode(Wire.TargetsResult)({ targets, more: false }).more).toBe(false)
    expect(decode(Wire.TargetsResult)({ targets }).more).toBeUndefined()
    expect(() => decode(Wire.TargetsResult)({ targets, more: "yes" })).toThrow()
  })

  it("carries a field's picker in a method's look to the view whole, at most 1,000 choices of it", () => {
    const picker = (count: number) => ({
      choices: Array.from({ length: count }, (_, i) => ({ value: `r${i}`, label: `Region ${i}` })),
      search: "Search regions...",
      noMatch: "No region found.",
      none: "No default region",
    })
    const look = (count: number) => ({
      help: [],
      fields: { region: { placeholder: "Select region...", picker: picker(count) } },
    })
    const carried = Schema.encodeSync(MethodLookView)(decode(MethodLookView)(look(1000)))
    expect(carried.fields["region"]).toEqual({
      placeholder: "Select region...",
      picker: picker(1000),
    })
    expect(() => decode(MethodLookView)(look(1001))).toThrow()
  })

  it("lets a method ask for exactly one field of a group, naming only its own fields", () => {
    const servicePrincipal = {
      name: "servicePrincipal",
      label: "Service principal",
      fields: [
        { name: "clientId", label: "Client ID", required: true, secret: false },
        { name: "clientSecret", label: "Client secret", required: false, secret: true },
        { name: "certificate", label: "Certificate", required: false, secret: false },
      ],
      oneOf: [["clientSecret", "certificate"]],
    }
    for (const schema of [Wire.Method, Method]) {
      expect(decode(schema)(servicePrincipal).oneOf).toEqual([["clientSecret", "certificate"]])
      expect(() => decode(schema)({ ...servicePrincipal, oneOf: [["clientSecret"]] })).toThrow()
    }
    expect(() =>
      decode(Method)({ ...servicePrincipal, oneOf: [["clientSecret", "password"]] }),
    ).toThrow()
  })

  it("lets a method name at most 10 groups, each of at most 10 of its fields, on the wire and in the engine", () => {
    const names = (count: number, from = 0) =>
      Array.from({ length: count }, (_, i) => `f${from + i}`)
    const method = (groups: ReadonlyArray<ReadonlyArray<string>>) => ({
      name: "keys",
      label: "Keys",
      fields: names(30).map((name) => ({ name, label: name, required: false, secret: false })),
      oneOf: groups,
    })
    const pairs = (count: number) => Array.from({ length: count }, (_, i) => names(2, i * 2))
    for (const schema of [Wire.Method, Method]) {
      expect(decode(schema)(method(pairs(10))).oneOf).toHaveLength(10)
      expect(() => decode(schema)(method(pairs(11)))).toThrow()
      expect(decode(schema)(method([names(10)])).oneOf).toEqual([names(10)])
      expect(() => decode(schema)(method([names(11)]))).toThrow()
    }
  })

  it("says why a method is unavailable with an error kind and message", () => {
    const cli = { name: "cli", label: "Azure CLI", fields: [] }
    const unavailable = { kind: "toolMissing", message: "Install the Azure CLI." } as const
    expect(decode(Wire.Method)({ ...cli, unavailable }).unavailable).toEqual(unavailable)
    expect(() => decode(Wire.Method)({ ...cli, unavailable: { kind: "toolMissing" } })).toThrow()
    expect(() =>
      decode(Wire.Method)({ ...cli, unavailable: { ...unavailable, kind: "gone" } }),
    ).toThrow()
  })

  it("says no target at an optional level with null, and never pins none", () => {
    const subscription = { name: "subscription", label: "Subscription", chosen: "afterSignIn" }
    expect(decode(Wire.Level)({ ...subscription, optional: true }).optional).toBe(true)
    const tenantOnly = {
      ...identity,
      targets: { tenant: { id: "t1", name: "Contoso" }, subscription: null },
    }
    expect(decode(Wire.Identity)(tenantOnly).targets["subscription"]).toBeNull()
    const select = { targets: { tenant: "t1", subscription: null } }
    expect(decode(Wire.SelectParams)(select).targets["subscription"]).toBeNull()
    expect(() => decode(Wire.Pins)({ subscription: null })).toThrow()
    const choose = { _tag: "ChooseTarget", level: "subscription", id: null } as const
    expect(Schema.decodeUnknownSync(Schema.toCodecJson(CredentialAction))(choose)).toEqual(choose)
  })

  it("rejects an identity kind, a level timing and a requirement kind it does not define, on the wire and in the engine", () => {
    for (const schema of [Wire.Identity, Identity])
      expect(() => decode(schema)({ ...identity, kind: "robot" })).toThrow()
    for (const schema of [Wire.Level, Level])
      expect(() => decode(schema)({ name: "a", label: "A", chosen: "never" })).toThrow()
    const info = { methods: [], levels: [], sources: [], names: [] }
    expect(
      decode(ProviderInfo)({ ...info, requirements: ["scopes", "roles"] }).requirements,
    ).toEqual(["scopes", "roles"])
    expect(() => decode(ProviderInfo)({ ...info, requirements: ["groups"] })).toThrow()
    expect(() => decode(Wire.RequirementKind)("groups")).toThrow()
  })

  it("has no error kind the engine cannot name, and none beyond the wire's but providerFailed and unknown", () => {
    expectTypeOf<Wire.ErrorKind>().toExtend<CredentialErrorKind>()
    expect(
      CredentialErrorKind.literals.filter(
        (kind) => kind !== "providerFailed" && kind !== "unknown",
      ),
    ).toEqual([...Wire.ErrorKind.literals])
  })
})

describe("the limits the wire states", () => {
  interface Bounds {
    readonly maxItems?: number
    readonly maxLength?: number
  }
  interface Defs {
    readonly field: { readonly properties: { readonly choices: Bounds } }
    readonly method: {
      readonly properties: { readonly oneOf: Bounds & { readonly items: Bounds } }
    }
    readonly identity: { readonly properties: { readonly warnings: Bounds } }
    readonly targetsParams: { readonly properties: { readonly typed: Bounds } }
    readonly choicesParams: { readonly properties: { readonly parent: Bounds } }
  }
  const { $defs: wire } = JSON.parse(
    readFileSync(
      path.resolve(import.meta.dirname, "../../../../plugin/credential.schema.json"),
      "utf8",
    ),
  ) as { readonly $defs: Defs }
  const many = <A>(count: number, one: A) => Array.from({ length: count }, () => one)

  it("are the most a field lists choices of, and the code points of a typed target and of a choice list's parent", () => {
    expect(MAX_CHOICES).toBe(wire.field.properties.choices.maxItems!)
    expect(MAX_TYPED_TARGET).toBe(wire.targetsParams.properties.typed.maxLength!)
    expect(MAX_CHOICE_PARENT).toBe(wire.choicesParams.properties.parent.maxLength!)
  })

  it("are the most warnings an identity carries, and the most groups and names in a method's oneOf, the app's schemas taking that many and no more", () => {
    const warnings = wire.identity.properties.warnings.maxItems!
    const identityOf = (count: number) => ({
      ...identity,
      warnings: many(count, { message: "not enabled" }),
    })
    expect(Schema.is(Identity)(identityOf(warnings))).toBe(true)
    expect(Schema.is(Identity)(identityOf(warnings + 1))).toBe(false)
    const { maxItems: groups, items } = wire.method.properties.oneOf
    const methodOf = (oneOf: ReadonlyArray<ReadonlyArray<string>>) => ({
      name: "m",
      label: "M",
      fields: [{ name: "a", label: "A", required: true, secret: false }],
      oneOf,
    })
    const names = many(items.maxItems!, "a")
    expect(Schema.is(Method)(methodOf(many(groups!, names)))).toBe(true)
    expect(Schema.is(Method)(methodOf(many(groups! + 1, names)))).toBe(false)
    expect(Schema.is(Method)(methodOf([many(items.maxItems! + 1, "a")]))).toBe(false)
  })
})

describe("credential lifecycle", () => {
  const json = Schema.toCodecJson(CredentialStateSchema)

  it("carries a state with an expiry through JSON", () => {
    const ready: CredentialState = {
      _tag: "Ready",
      source: "sso",
      identity: { ...identity, expiresAt: DateTime.makeUnsafe("2026-11-24T18:00:00Z") },
    }
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(json)(ready)))
    const back = Schema.decodeUnknownSync(json)(wire)
    expect(back._tag).toBe("Ready")
    if (back._tag !== "Ready" || back.identity.expiresAt === undefined) {
      throw new Error("expected Ready with an expiry")
    }
    expect(DateTime.toEpochMillis(back.identity.expiresAt)).toBe(Date.parse("2026-11-24T18:00:00Z"))
  })

  it("takes a secret sign-in field from a client as Redacted", () => {
    const action = Schema.decodeUnknownSync(Schema.toCodecJson(CredentialAction))({
      _tag: "SignIn",
      method: "pat",
      fields: { token: "glpat-not-a-real-token" },
    })
    if (action._tag !== "SignIn") throw new Error("expected SignIn")
    const token = action.fields["token"]
    if (token === undefined) throw new Error("expected a token field")
    expect(Redacted.value(token)).toBe("glpat-not-a-real-token")
    expect(JSON.stringify(action)).not.toContain("glpat")
  })

  it("holds an unmet requirement the provider reported without naming who lacks it", () => {
    const wire = Schema.encodeSync(json)({
      _tag: "RequirementNotMet",
      unmet: [{ kind: "scopes", scopes: ["repo"] }],
    })
    expect(Schema.decodeUnknownSync(json)(wire)._tag).toBe("RequirementNotMet")
  })

  it.each([
    ["user", undefined],
    ["guest", undefined],
    ["servicePrincipal", "A service principal"],
    ["serviceAccount", "A service account"],
    ["role", "A role"],
  ] as const)(
    "names a login of the kind %s only when no person can sign in with it",
    (kind, named) => {
      expect(machineLogin(kind)).toBe(named)
    },
  )
})

describe("the sizes a person is promised", () => {
  it("keeps a provider's words to 2,000 characters, and a row's name and a lacking name to 200 each", () => {
    expect([MAX_PROVIDER_WORDS, MAX_ROW_NAME, MAX_UNMET_NAME]).toEqual([2_000, 200, 200])
  })
})

describe("a provider's words", () => {
  // U+1F600 is two UTF-16 code units: "😀".
  const SMILE = "\u{1f600}"

  it("keeps words that fit a page whole", () => {
    const page = "x".repeat(MAX_PROVIDER_WORDS)
    expect(providerWords(page)).toBe(page)
    expect(providerWords("No repo scope.")).toBe("No repo scope.")
  })

  it("cuts longer words to a page in all, saying how many characters they held, and leaves what it gave unchanged", () => {
    const note = "… cut here: the provider's text is 1,048,000 characters long."
    const cut = providerWords("x".repeat(1_048_000))
    expect(cut).toBe(`${"x".repeat(MAX_PROVIDER_WORDS - note.length)}${note}`)
    expect(cut).toHaveLength(MAX_PROVIDER_WORDS)
    expect(providerWords(cut)).toBe(cut)
    expect(providerWords(SMILE.repeat(1_048_000)).endsWith(note)).toBe(true)
  })

  it("never ends in the first half of a character past U+FFFF, where the cut falls inside it", () => {
    const note = "… cut here: the provider's text is 3,000 characters long."
    const kept = MAX_PROVIDER_WORDS - note.length
    const straddling = `${"x".repeat(kept - 1)}${SMILE}${"x".repeat(3_000 - kept)}`
    expect(providerWords(straddling)).toBe(`${"x".repeat(kept - 1)}${note}`)
    const whole = `${"x".repeat(kept - 2)}${SMILE}${"x".repeat(3_001 - kept)}`
    expect(providerWords(whole)).toBe(`${"x".repeat(kept - 2)}${SMILE}${note}`)
  })
})

describe("no credential providers", () => {
  it("fails every open with providerFailed, naming the runner and the provider", async () => {
    const open = Effect.gen(function* () {
      const providers = yield* CredentialProviders
      return yield* providers.open("aws", {
        stateDir: "/state/sign-in",
        environment: new Map(),
        caBundleFile: Option.none(),
        proxy: Option.none(),
        settings: {},
      })
    })
    const failed = await Effect.runPromise(
      open.pipe(Effect.scoped, Effect.flip, Effect.provide(noCredentialProviders("runbooks test"))),
    )
    expect(failed).toEqual(
      new CredentialError({
        kind: "providerFailed",
        message: "runbooks test does not run credential providers yet, so aws cannot sign in.",
      }),
    )
  })
})

describe("what each status of a role's row means", () => {
  const statuses = RowStatus.literals

  it("holds a step that needs the role while the sign-in cannot reach the target, and no other", () => {
    expect(statuses.filter(holdsRun)).toEqual([
      "needsMfa",
      "needsSignIn",
      "noAccess",
      "unknown",
      "invalid",
    ])
  })

  it("offers a sign-in to the target where it wants the person or the check could not tell, and not where it has no access", () => {
    expect(statuses.filter(signInFixes)).toEqual(["needsMfa", "needsSignIn", "unknown"])
  })

  it("says why a target is held for each status that holds a step, and for no other", () => {
    expect(statuses.filter((status) => whyUnreached(status) !== undefined)).toEqual(
      statuses.filter(holdsRun),
    )
  })
})
