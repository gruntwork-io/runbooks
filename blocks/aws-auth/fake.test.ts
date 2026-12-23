import { describe, expect, it } from "bun:test"
import { type FakeAnswer, openFake, refusalOf } from "@runbooks/core/test-utils/fakePluginCalls"
import { AWS_FAKE } from "./fake.ts"
import { AWS_REGIONS } from "./regions.ts"

// What the AWS fake answers to a call a block never sends, in the words of
// the AWS plugin's refusals.
// The refusal texts that are the plugin's are copied from its source at
// runbooks-plugins v0.4.0: crates/credential-aws/src/{detect,identity,methods,plugin,profile,region,settings}.rs
// and crates/transport/src/{declared,untrusted}.rs.

const invalid = (message: string) => ({ kind: "invalidParams", message })
const refused = async (answer: Promise<FakeAnswer>) => refusalOf(await answer)
const KEYS = { accessKeyId: "AKIAFAKE0001", secretAccessKey: "fake-aws-secret-0001" }

describe("the AWS fake's refusal of a call's pins and requirements", () => {
  it("names a pin level AWS lacks, in detect and signIn, only as an identifier", async () => {
    const { session } = await openFake(AWS_FAKE)
    const unknown = (call: string, level: string) =>
      invalid(`${call}: this plugin has no level ${level}`)
    expect(await refused(session.detect([{ kind: "env" }], { pins: { zone: "x" } }))).toEqual(
      unknown("detect", "zone"),
    )
    expect(await refused(session.signIn("credentials", KEYS, { pins: { zone: "x" } }))).toEqual(
      unknown("signIn", "zone"),
    )
    expect(await refused(session.detect([], { pins: { 'a"b': "x" } }))).toEqual(
      unknown("detect", "(a name that is not an identifier)"),
    )
  })

  it("refuses a level it lacks ahead of an account pin it can't read", async () => {
    const { session } = await openFake(AWS_FAKE)
    expect(await refused(session.detect([], { pins: { account: "1", zone: "x" } }))).toEqual(
      invalid("detect: this plugin has no level zone"),
    )
    expect(await refused(session.detect([], { pins: { account: "1" } }))).toEqual(
      invalid('the account pin is invalid: "1" is not an AWS account id: it should be 12 digits'),
    )
  })

  it("shows an account pin it refuses whole up to 32 characters and cut to 32 past them", async () => {
    const { session } = await openFake(AWS_FAKE)
    for (const length of [31, 32, 33, 100])
      expect(await refused(session.detect([], { pins: { account: "7".repeat(length) } }))).toEqual(
        invalid(
          `the account pin is invalid: "${"7".repeat(Math.min(length, 32))}" is not an AWS account id: it should be 12 digits`,
        ),
      )
  })

  it("refuses an empty role pin, in detect and signIn, and takes one that is only white space", async () => {
    const { session } = await openFake(AWS_FAKE)
    const empty = invalid("the role pin is empty")
    expect(await refused(session.detect([], { pins: { role: "" } }))).toEqual(empty)
    expect(await refused(session.signIn("credentials", KEYS, { pins: { role: "" } }))).toEqual(
      empty,
    )
    expect(await session.detect([], { pins: { role: " " } })).toEqual({ result: { found: false } })
  })

  it("takes no requirements, whatever their kind", async () => {
    const { session } = await openFake(AWS_FAKE)
    const noRequirements = invalid(
      "AWS sign-in takes no requirements: remove them from the request",
    )
    for (const requirement of [
      { kind: "scopes", scopes: ["a"] },
      { kind: "roles", roles: [{ role: "r" }] },
    ]) {
      expect(
        await refused(session.detect([{ kind: "env" }], { requirements: [requirement] })),
      ).toEqual(noRequirements)
      expect(
        await refused(session.signIn("credentials", KEYS, { requirements: [requirement] })),
      ).toEqual(noRequirements)
    }
  })

  it("checks the pins, then the requirements, before the sources and the fields", async () => {
    const { session } = await openFake(AWS_FAKE)
    const scopes = [{ kind: "scopes", scopes: ["a"] }]
    const unknownZone = (call: string) => invalid(`${call}: this plugin has no level zone`)
    const noRequirements = invalid(
      "AWS sign-in takes no requirements: remove them from the request",
    )
    expect(
      await refused(
        session.detect([{ kind: "env", prefix: "x" }], {
          pins: { zone: "x" },
          requirements: scopes,
        }),
      ),
    ).toEqual(unknownZone("detect"))
    expect(
      await refused(session.detect([{ kind: "env", prefix: "x" }], { requirements: scopes })),
    ).toEqual(noRequirements)
    expect(await refused(session.signIn("credentials", {}, { pins: { zone: "x" } }))).toEqual(
      unknownZone("signIn"),
    )
    expect(await refused(session.signIn("credentials", {}, { requirements: scopes }))).toEqual(
      noRequirements,
    )
  })
})

describe("the AWS fake's refusal of detection sources", () => {
  const prefix = (shown: string) =>
    invalid(
      `the env source's prefix ${shown} is invalid: use upper-case letters, digits and underscores, starting with a letter and ending with an underscore, like PROD_`,
    )

  it("names a source other than env and an earlier block's values, showing the first 64 characters", async () => {
    const { session } = await openFake(AWS_FAKE)
    const named = (shown: string) =>
      invalid(
        `AWS has no detection source named ${shown}: it reads env and an earlier block's values`,
      )
    expect(await refused(session.detect([{ kind: "named", name: "cli" }]))).toEqual(named('"cli"'))
    expect(await refused(session.detect([{ kind: "named", name: 'a"b\n' }]))).toEqual(
      named('"a\\"b\\n"'),
    )
    expect(await refused(session.detect([{ kind: "named", name: "n".repeat(70) }]))).toEqual(
      named(`"${"n".repeat(64)}"`),
    )
  })

  it("refuses the first source it can't read, in the order given, and takes an empty prefix and a values source", async () => {
    const { session } = await openFake(AWS_FAKE)
    expect(
      await refused(
        session.detect([
          { kind: "named", name: "zzz" },
          { kind: "env", prefix: "b" },
        ]),
      ),
    ).toEqual(
      invalid(
        `AWS has no detection source named "zzz": it reads env and an earlier block's values`,
      ),
    )
    expect(
      await refused(
        session.detect([
          { kind: "env", prefix: "b" },
          { kind: "named", name: "zzz" },
        ]),
      ),
    ).toEqual(prefix('"b"'))
    expect(
      await session.detect([
        { kind: "env", prefix: "" },
        { kind: "env", prefix: "PROD_" },
        { kind: "values", values: {}, from: "keys" },
      ]),
    ).toEqual({ result: { found: false } })
  })

  it("shows a prefix it refuses whole up to 64 characters and cut to 64 past them, and takes a long one that is well formed", async () => {
    const { session } = await openFake(AWS_FAKE)
    const shown = (length: number) => prefix(`"${"b".repeat(Math.min(length, 64))}"`)
    for (const length of [63, 64, 65, 200])
      expect(await refused(session.detect([{ kind: "env", prefix: "b".repeat(length) }]))).toEqual(
        shown(length),
      )
    expect(await session.detect([{ kind: "env", prefix: `${"A".repeat(199)}_` }])).toEqual({
      result: { found: false },
    })
  })
})

describe("the AWS fake's refusal of a sign-in's fields", () => {
  const fields = (method: string, names: string) => `signIn: method ${method} has no field ${names}`

  it("names every field its method lacks, sorted, each once, and only as an identifier", async () => {
    const { session } = await openFake(AWS_FAKE)
    expect(await refused(session.signIn("credentials", { ...KEYS, zzz: "1", aaa: "2" }))).toEqual(
      invalid(fields("credentials", "aaa, zzz")),
    )
    expect(
      await refused(session.signIn("credentials", { ...KEYS, "a b": "1", "c d": "2" })),
    ).toEqual(invalid(fields("credentials", "(a name that is not an identifier)")))
    expect(await refused(session.signIn("profile", { profile: "fake-dev", x: "1" }))).toEqual(
      invalid(fields("profile", "x")),
    )
  })

  it("names a field its method lacks ahead of the ones it needs, and then all of those", async () => {
    const { session } = await openFake(AWS_FAKE)
    expect(await refused(session.signIn("sso", { zzz: "1", ssoStartUrl: "" }))).toEqual(
      invalid(fields("sso", "zzz")),
    )
    expect(await refused(session.signIn("credentials", {}))).toEqual(
      invalid("the credentials method needs accessKeyId, secretAccessKey"),
    )
  })

  it("refuses a profile it doesn't list by the files that would hold it, after the region, naming the profiles", async () => {
    const { session } = await openFake(AWS_FAKE)
    const none = (shown: string) =>
      invalid(
        `there is no AWS profile ${shown} in ~/.aws/config or ~/.aws/credentials: the profiles are "fake-dev"`,
      )
    expect(await refused(session.signIn("profile", { profile: "nope" }))).toEqual(none('"nope"'))
    expect(await refused(session.signIn("profile", { profile: 'n"o\n' }))).toEqual(
      none('"n\\"o\\n"'),
    )
    expect(
      await refused(session.signIn("profile", { profile: "nope", defaultRegion: "bad" })),
    ).toEqual(
      invalid('the defaultRegion field is invalid: "bad" is not an AWS region name like us-east-1'),
    )
  })
})

describe("the AWS fake's refusal of a profile it doesn't have", () => {
  const refusal = async (profiles: ReadonlyArray<string>, asked: string) => {
    const choices = profiles.map((value) => ({ value, label: value }))
    const { session } = await openFake({
      ...AWS_FAKE,
      machine: () => ({ choices: { profile: { profile: choices } } }),
    })
    return refused(session.signIn("profile", { profile: asked }))
  }
  const none = (asked: string, listed: string) =>
    invalid(
      `there is no AWS profile ${asked} in ~/.aws/config or ~/.aws/credentials: the profiles are ${listed}`,
    )

  it("quotes each name, cut to 64 characters", async () => {
    const fits = "p".repeat(64)
    expect(await refusal([fits], `q${fits.slice(1)}`)).toEqual(
      none(`"q${fits.slice(1)}"`, `"${fits}"`),
    )
    expect(await refusal([`${fits}x`], `${fits}y`)).toEqual(none(`"${fits}…"`, `"${fits}…"`))
    expect(await refusal(['a"b'], "nope")).toEqual(none('"nope"', '"a\\"b"'))
  })

  it("lists 10 profiles, and counts the ones past them", async () => {
    const names = Array.from({ length: 11 }, (_, at) => `p${at + 10}`)
    const quoted = names.slice(0, 10).map((name) => `"${name}"`)
    expect(await refusal(names.slice(0, 10), "nope")).toEqual(none('"nope"', quoted.join(", ")))
    expect(await refusal(names, "nope")).toEqual(none('"nope"', `${quoted.join(", ")} and 1 more`))
  })
})

describe("the AWS fake's values for a run", () => {
  const runOf = async (answer: Promise<FakeAnswer>) => {
    const answered = await answer
    if (!("result" in answered)) throw new Error(`refused: ${answered.refusal.message}`)
    const values = (
      answered.result as {
        values: ReadonlyArray<{ name: string; value: string; sensitive: boolean; to: string[] }>
      }
    ).values
    return Object.fromEntries(
      values.map(({ name, value, sensitive, to }) => [name, { value, sensitive, to }]),
    )
  }
  const BOTH = ["env", "output"]
  const SECRET = "fake-aws-secret-0001"

  it("gives the keys a sign-in typed, as typed, with no session token for keys that have none, and who signed in, how and where, an IAM user's role empty", async () => {
    const { session } = await openFake(AWS_FAKE)
    await session.signIn("credentials", { accessKeyId: "AKIATYPED", secretAccessKey: SECRET })
    const shown = (value: string) => ({ value, sensitive: false, to: ["output"] })
    expect(await runOf(session.call("env", {}))).toEqual({
      AWS_ACCESS_KEY_ID: { value: "AKIATYPED", sensitive: false, to: BOTH },
      AWS_SECRET_ACCESS_KEY: { value: SECRET, sensitive: true, to: BOTH },
      AWS_SESSION_TOKEN: { value: "", sensitive: true, to: ["output"] },
      AWS_REGION: { value: "us-east-1", sensitive: false, to: BOTH },
      AWS_DEFAULT_REGION: { value: "us-east-1", sensitive: false, to: BOTH },
      AWS_ACCOUNT_ID: { value: "111111111111", sensitive: false, to: BOTH },
      AWS_ACCOUNT_NAME: shown("fake-alias-production"),
      AWS_PRINCIPAL_ARN: shown("arn:aws:iam::111111111111:user/fake-dev"),
      AWS_ROLE_NAME: shown(""),
      AWS_AUTH_TYPE: shown("credentials"),
    })
  })

  it("gives the session token a sign-in typed, to the run and the outputs", async () => {
    const { session } = await openFake(AWS_FAKE)
    await session.signIn("credentials", {
      accessKeyId: "ASIATYPED",
      secretAccessKey: "fake-aws-role-0001",
      sessionToken: "typed-token",
    })
    expect(await runOf(session.call("env", {}))).toMatchObject({
      AWS_ACCESS_KEY_ID: { value: "ASIATYPED", sensitive: false, to: BOTH },
      AWS_SESSION_TOKEN: { value: "typed-token", sensitive: true, to: BOTH },
    })
  })

  it("gives a login a source held its own keys, and an empty session token to the outputs when the source has none", async () => {
    const { session } = await openFake(AWS_FAKE, {
      environment: { AWS_ACCESS_KEY_ID: "AKIASOURCE", AWS_SECRET_ACCESS_KEY: SECRET },
    })
    await session.detect([{ kind: "env" }])
    expect(await runOf(session.call("env", {}))).toMatchObject({
      AWS_ACCESS_KEY_ID: { value: "AKIASOURCE", sensitive: false, to: BOTH },
      AWS_SECRET_ACCESS_KEY: { value: SECRET, sensitive: true, to: BOTH },
      AWS_SESSION_TOKEN: { value: "", sensitive: true, to: ["output"] },
    })
  })
})

describe("the AWS fake's expiry from a source", () => {
  const expiryOf = async (held: string) => {
    const { session } = await openFake(AWS_FAKE, {
      environment: {
        AWS_ACCESS_KEY_ID: "AKIASOURCE",
        AWS_SECRET_ACCESS_KEY: "fake-aws-secret-0001",
        AWS_CREDENTIAL_EXPIRATION: held,
      },
    })
    const detected = (await session.detect([{ kind: "env" }])) as {
      result: { identity?: { expiresAt?: string } }
    }
    const env = (await session.call("env", {})) as {
      result: { expiresAt?: string; values: ReadonlyArray<{ name: string; value: string }> }
    }
    return {
      identity: detected.result.identity?.expiresAt,
      env: env.result.expiresAt,
      value: env.result.values.find(({ name }) => name === "AWS_CREDENTIAL_EXPIRATION")?.value,
    }
  }

  it("keeps the offset and the nanoseconds a source writes, in the form the plugin writes them", async () => {
    for (const [held, written] of [
      ["2099-01-01T00:00:00+05:00", "2099-01-01T00:00:00+05:00"],
      ["2099-01-01T00:00:00.123456789-08:00", "2099-01-01T00:00:00.123456789-08:00"],
      ["2099-01-01T00:00:00.1234567890Z", "2099-01-01T00:00:00.123456789Z"],
      ["2099-01-01T00:00:00.50+00:00", "2099-01-01T00:00:00.5Z"],
      ["2099-01-01t00:00:00-00:00", "2099-01-01T00:00:00Z"],
      ["2099-01-01T00:00:00+23:59", "2099-01-01T00:00:00+23:59"],
    ] as const)
      expect(await expiryOf(held)).toEqual({ identity: written, env: written, value: written })
  })

  it("takes a space where the T is, and a leap day", async () => {
    expect(await expiryOf("2096-02-29 12:30:00z")).toEqual({
      identity: "2096-02-29T12:30:00Z",
      env: "2096-02-29T12:30:00Z",
      value: "2096-02-29T12:30:00Z",
    })
  })

  it("ignores an expiry that is no RFC 3339 date and time", async () => {
    for (const held of [
      "not a date",
      "2099-02-29T00:00:00Z",
      "2099-13-01T00:00:00Z",
      "2099-01-01T24:00:00Z",
      "2099-01-01T00:00:60Z",
      "2099-01-01T00:00:00+24:00",
      "2099-01-01T00:00:00+05:60",
      "2099-01-01T00:00:00+0500",
      "2099-01-01T00:00:00",
      "2099-01-01  00:00:00Z",
      " 2099-01-01T00:00:00Z",
      "2099-01-01T00:00:00.Z",
    ])
      expect(await expiryOf(held)).toEqual({
        identity: undefined,
        env: undefined,
        value: undefined,
      })
  })
})

describe("the AWS fake's detection across sources", () => {
  const environment = {
    A_AWS_ACCESS_KEY_ID: "AKIAUSER",
    A_AWS_SECRET_ACCESS_KEY: "fake-aws-secret-0001",
    B_AWS_ACCESS_KEY_ID: "ASIAROLE",
    B_AWS_SECRET_ACCESS_KEY: "fake-aws-role-0001",
  }
  const pins = { account: "111111111111", role: "Admin" }
  const prefixed = (prefix: string) => ({ kind: "env", prefix })

  it("goes on to the next source when a source's login is not the one the block pins, and answers the first refusal when none is", async () => {
    const { session } = await openFake(AWS_FAKE, { environment })
    expect(await session.detect([prefixed("A_"), prefixed("B_")], { pins })).toMatchObject({
      result: {
        found: true,
        identity: { principal: expect.stringContaining("assumed-role/Admin") },
      },
    })
    const none = await refused(session.detect([prefixed("A_")], { pins }))
    expect(none).toMatchObject({ kind: "pinMismatch" })
    const second = await refused(
      session.detect([prefixed("A_"), prefixed("B_")], { pins: { role: "ReadOnly" } }),
    )
    expect(second).toEqual(none)
  })
})

describe("the AWS fake's words for a block that is not signed in", () => {
  it("says so as the plugin does, for the run, the targets and a choice", async () => {
    const { session } = await openFake(AWS_FAKE)
    for (const [method, params] of [
      ["env", {}],
      ["targets", { level: "account" }],
      ["select", { targets: { account: "111111111111" } }],
    ] as const)
      expect(await refused(session.call(method, params))).toEqual({
        kind: "notSignedIn",
        message: "not signed in to AWS: sign in first",
      })
  })
})

describe("AwsAuth's regions", () => {
  it("lists each region once, each a region name the fake takes as a default region", async () => {
    const values = AWS_REGIONS.map(({ value }) => value)
    expect(new Set(values).size).toBe(values.length)
    for (const value of values) {
      const { configured } = await openFake(AWS_FAKE, { settings: { defaultRegion: value } })
      expect([value, "result" in configured]).toEqual([value, true])
    }
  })
})
