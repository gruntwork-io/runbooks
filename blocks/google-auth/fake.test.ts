import { describe, expect, it } from "bun:test"
import { type FakeAnswer, openFake, refusalOf } from "@runbooks/core/test-utils/fakePluginCalls"
import { GOOGLE_FAKE } from "./fake.ts"

// What the Google fake answers to a call a block never sends, in the words
// of the Google plugin's refusals.

const invalid = (message: string) => ({ kind: "invalidParams", message })
const refused = async (answer: Promise<FakeAnswer>) => refusalOf(await answer)
const ROLES = [{ kind: "roles", roles: [{ role: "r" }] }]

describe("the Google fake's refusal of a call's pins and requirements", () => {
  it("names every pin level but project, then every requirement but scopes, in one refusal", async () => {
    const { session } = await openFake(GOOGLE_FAKE)
    const level = (name: string) => `pins has level ${name}; this plugin's only level is "project"`
    const roles = `requirements has kind "roles"; this plugin checks only "scopes"`
    expect(await refused(session.detect([{ kind: "env" }], { pins: { zone: "x" } }))).toEqual(
      invalid(level('"zone"')),
    )
    expect(
      await refused(session.signIn("service_account", { key: "k" }, { pins: { zone: "x" } })),
    ).toEqual(invalid(level('"zone"')))
    expect(await refused(session.detect([{ kind: "env" }], { requirements: ROLES }))).toEqual(
      invalid(roles),
    )
    // The plugin reads its pins from a map, so the order of two levels varies; the fake takes them by name.
    expect(
      await refused(
        session.detect([{ kind: "env" }], {
          pins: { zone: "x", aaa: "y", project: "p" },
          requirements: ROLES,
        }),
      ),
    ).toEqual(invalid(`${level('"aaa"')}; ${level('"zone"')}; ${roles}`))
    expect(await refused(session.detect([], { pins: { 'a"b': "x" } }))).toEqual(
      invalid(level('"a\\"b"')),
    )
  })

  it("checks them before the sources and the fields", async () => {
    const { session } = await openFake(GOOGLE_FAKE)
    const unknownZone = invalid(`pins has level "zone"; this plugin's only level is "project"`)
    expect(
      await refused(session.detect([{ kind: "env", prefix: "x" }], { pins: { zone: "x" } })),
    ).toEqual(unknownZone)
    expect(
      await refused(session.signIn("service_account", { aaa: "1" }, { pins: { zone: "x" } })),
    ).toEqual(unknownZone)
  })
})

describe("the Google fake's refusal of detection sources", () => {
  const prefix = (shown: string) => `env prefix ${shown} must match ^[A-Z][A-Z0-9_]*_$`
  const named = (shown: string) =>
    `this plugin has no detection source named ${shown}; its named sources are adc and gcloud`

  it("refuses a prefix that is not upper-case letters, digits and underscores ending in one, whole and quoted", async () => {
    const { session } = await openFake(GOOGLE_FAKE)
    for (const bad of ["prod", "PROD", "1PROD_", "_", 'P"_', "P".repeat(70)])
      expect(await refused(session.detect([{ kind: "env", prefix: bad }]))).toEqual(
        invalid(prefix(`"${bad.replace('"', '\\"')}"`)),
      )
    expect(
      await session.detect([
        { kind: "env", prefix: "" },
        { kind: "env", prefix: "MY_APP2_" },
        { kind: "values", values: {}, from: "keys" },
      ]),
    ).toEqual({ result: { found: false } })
  })

  it("names every source it can't read, in the order given, in one refusal", async () => {
    const { session } = await openFake(GOOGLE_FAKE)
    expect(
      await refused(
        session.detect([
          { kind: "env", prefix: "a" },
          { kind: "named", name: "zzz" },
          { kind: "named", name: "adc" },
          { kind: "env", prefix: "B" },
        ]),
      ),
    ).toEqual(invalid(`${prefix('"a"')}; ${named('"zzz"')}; ${prefix('"B"')}`))
    expect(await refused(session.detect([{ kind: "named", name: 'a"b\n' }]))).toEqual(
      invalid(named('"a\\"b\\n"')),
    )
  })
})
