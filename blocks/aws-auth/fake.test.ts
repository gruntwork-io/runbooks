import { describe, expect, it } from "bun:test"
import { type FakeAnswer, openFake, refusalOf } from "@runbooks/core/test-utils/fakePluginCalls"
import { AWS_FAKE } from "./fake.ts"

// What the AWS fake answers to a call a block never sends, in the words of
// the AWS plugin's refusals.

const invalid = (message: string) => ({ kind: "invalidParams", message })
const refused = async (answer: Promise<FakeAnswer>) => refusalOf(await answer)
const KEYS = { accessKeyId: "AKIAFAKE0001", secretAccessKey: "fake-aws-secret-0001" }

describe("the AWS fake's refusal of a call's pins and requirements", () => {
  it("names a pin level AWS lacks, by its account and role levels, in detect and signIn", async () => {
    const { session } = await openFake(AWS_FAKE)
    const unknown = (level: string) =>
      invalid(`pins has level ${level}, but AWS's levels are account and role`)
    expect(await refused(session.detect([{ kind: "env" }], { pins: { zone: "x" } }))).toEqual(
      unknown('"zone"'),
    )
    expect(await refused(session.signIn("credentials", KEYS, { pins: { zone: "x" } }))).toEqual(
      unknown('"zone"'),
    )
    // The level is shown as Rust's {:?} writes its first 64 characters.
    expect(await refused(session.detect([], { pins: { 'a"b': "x" } }))).toEqual(unknown('"a\\"b"'))
    expect(await refused(session.detect([], { pins: { ["z".repeat(70)]: "x" } }))).toEqual(
      unknown(`"${"z".repeat(64)}"`),
    )
  })

  // The plugin reads its pins from a map, so the one it names first varies; the fake takes them by name.
  it("stops at the first pin it refuses, taking them by name", async () => {
    const { session } = await openFake(AWS_FAKE)
    expect(await refused(session.detect([], { pins: { account: "1", zone: "x" } }))).toEqual(
      invalid('the account pin is invalid: "1" is not an AWS account id: it should be 12 digits'),
    )
    expect(await refused(session.detect([], { pins: { account: "1", aaa: "x" } }))).toEqual(
      invalid(`pins has level "aaa", but AWS's levels are account and role`),
    )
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
    const unknownZone = invalid(`pins has level "zone", but AWS's levels are account and role`)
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
    ).toEqual(unknownZone)
    expect(
      await refused(session.detect([{ kind: "env", prefix: "x" }], { requirements: scopes })),
    ).toEqual(noRequirements)
    expect(await refused(session.signIn("credentials", {}, { pins: { zone: "x" } }))).toEqual(
      unknownZone,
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
})
