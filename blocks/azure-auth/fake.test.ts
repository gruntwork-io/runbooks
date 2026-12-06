import { describe, expect, it } from "bun:test"
import { type FakeAnswer, openFake, refusalOf } from "@runbooks/core/test-utils/fakePluginCalls"
import { AZURE_FAKE } from "./fake.ts"

// What the Azure fake answers to a call a block never sends, or to a value
// it never builds, in the words of the Azure plugin's refusals.

const invalid = (message: string) => ({ kind: "invalidParams", message })
const refused = async (answer: Promise<FakeAnswer>) => refusalOf(await answer)
const NOT_A_TENANT = "must be a tenant ID (a GUID) or a domain such as contoso.onmicrosoft.com"

describe("the Azure fake's refusal of a call's pins and requirements", () => {
  it("names every problem in one refusal, led by the call, pins by level then requirements", async () => {
    const { session } = await openFake(AZURE_FAKE)
    const level = (name: string) =>
      `pins.${name} is not a level: the levels are tenant and subscription`
    expect(await refused(session.detect([{ kind: "env" }], { pins: { zone: "x" } }))).toEqual(
      invalid(`detect: ${level("zone")}`),
    )
    expect(await refused(session.signIn("cli", {}, { pins: { zone: "x" } }))).toEqual(
      invalid(`signIn: ${level("zone")}`),
    )
    expect(
      await refused(
        session.detect([{ kind: "env" }], {
          pins: { zone: "x", tenant: "not a tenant", aaa: "y", subscription: "s" },
          requirements: [
            { kind: "scopes", scopes: ["a"] },
            { kind: "roles", roles: [{ role: "Owner" }, { role: " " }] },
          ],
        }),
      ),
    ).toEqual(
      invalid(
        `detect: ${level("aaa")}; pins.tenant ${NOT_A_TENANT}, not "not a tenant"; ${level("zone")}; requirements of kind scopes are not supported: Azure checks roles; a required role has no name`,
      ),
    )
  })

  it("takes a tenant pin that is a GUID or a domain, and a blank pin as none", async () => {
    const { session } = await openFake(AZURE_FAKE)
    // The plugin shows the pin without the white space at its ends.
    for (const [pin, shown] of [
      ["contoso", "contoso"],
      ["-contoso.com", "-contoso.com"],
      ["contoso..com", "contoso..com"],
      ["--tenant", "--tenant"],
      ["00000000-0000-0000-0000-00000000000", "00000000-0000-0000-0000-00000000000"],
      [" bad value\n", "bad value"],
    ] as const)
      expect(await refused(session.detect([], { pins: { tenant: pin } }))).toEqual(
        invalid(`detect: pins.tenant ${NOT_A_TENANT}, not "${shown}"`),
      )
    for (const pin of [
      "",
      "  ",
      "00000000-0000-0000-0000-0000000C0501",
      "Contoso.onmicrosoft.com",
      "a-b.c",
    ])
      expect(await session.detect([], { pins: { tenant: pin } })).toEqual({
        result: { found: false },
      })
  })
})
