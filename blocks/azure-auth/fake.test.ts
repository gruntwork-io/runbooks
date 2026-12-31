import { describe, expect, it } from "bun:test"
import { type FakeAnswer, openFake, refusalOf } from "@runbooks/core/test-utils/fakePluginCalls"
import { AZURE_FAKE } from "./fake.ts"

// What the Azure fake answers to a call a block never sends, or to a value
// it never builds, in the words of the Azure plugin's refusals.
// The refusal texts that are the plugin's are copied from its source at
// runbooks-plugins v0.4.1: crates/credential-azure/src/{cloud,params,plugin,shown}.rs and
// crates/transport/src/{declared,untrusted}.rs.

const invalid = (message: string) => ({ kind: "invalidParams", message })
const refused = async (answer: Promise<FakeAnswer>) => refusalOf(await answer)
const NOT_A_TENANT = "must be a tenant ID (a GUID) or a domain such as contoso.onmicrosoft.com"

describe("the Azure fake's refusal of a call's pins and requirements", () => {
  it("names every problem in one refusal, led by the call, pins by level then requirements", async () => {
    const { session } = await openFake(AZURE_FAKE)
    const level = (name: string) => `this plugin has no level ${name}`
    expect(await refused(session.detect([{ kind: "env" }], { pins: { zone: "x" } }))).toEqual(
      invalid(`detect: ${level("zone")}`),
    )
    expect(await refused(session.signIn("cli", {}, { pins: { zone: "x" } }))).toEqual(
      invalid(`signIn: ${level("zone")}`),
    )
    expect(
      await refused(session.detect([], { pins: { zone: "x", tenant: "not a tenant", aaa: "y" } })),
    ).toEqual(invalid(`detect: ${level("aaa")}`))
    expect(
      await refused(
        session.detect([{ kind: "env" }], {
          pins: { tenant: "not a tenant", subscription: "s" },
          requirements: [
            { kind: "scopes", scopes: ["a"] },
            { kind: "roles", roles: [{ role: "Owner" }, { role: " " }] },
          ],
        }),
      ),
    ).toEqual(
      invalid(
        `detect: pins.tenant ${NOT_A_TENANT}, not "not a tenant"; requirements of kind scopes are not supported: Azure checks roles; a required role has no name`,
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

describe("the Azure fake's refusal of detection sources", () => {
  const prefix = (shown: string) =>
    `the env source's prefix must be capital letters, digits and underscores, starting with a letter and ending with _, such as CI_, not ${shown}`
  const named = (shown: string) => `source ${shown} is not one this plugin names: it names "cli"`

  it("refuses a prefix that is not capital letters, digits and underscores ending in one, quoted", async () => {
    const { session } = await openFake(AZURE_FAKE)
    for (const bad of ["prod", "PROD", "1PROD_", "_", 'P"_'])
      expect(await refused(session.detect([{ kind: "env", prefix: bad }]))).toEqual(
        invalid(`detect: ${prefix(`"${bad.replace('"', '\\"')}"`)}`),
      )
    expect(
      await session.detect([
        { kind: "env", prefix: "" },
        { kind: "env", prefix: "CI_" },
        { kind: "values", values: {}, from: "keys" },
      ]),
    ).toEqual({ result: { found: false } })
  })

  it("names every source it can't read, in the order given, in one refusal", async () => {
    const { session } = await openFake(AZURE_FAKE)
    expect(
      await refused(
        session.detect([
          { kind: "env", prefix: "a" },
          { kind: "named", name: "zzz" },
          { kind: "named", name: "cli" },
          { kind: "env", prefix: "B" },
        ]),
      ),
    ).toEqual(invalid(`detect: ${prefix('"a"')}; ${named('"zzz"')}; ${prefix('"B"')}`))
    expect(await refused(session.detect([{ kind: "named", name: 'a"b\n' }]))).toEqual(
      invalid(`detect: ${named('"a\\"b\\n"')}`),
    )
  })
})

describe("the Azure fake's refusal of a sign-in's fields", () => {
  const CLIENT = "00000000-0000-0000-0000-0000000a9901"
  const TENANT = "00000000-0000-0000-0000-0000000c0501"
  const sp = (fields: { readonly [name: string]: string }) =>
    refused(openFake(AZURE_FAKE).then(({ session }) => session.signIn("service_principal", fields)))
  const signIn = (message: string) => invalid(`signIn: ${message}`)

  it("names every field its method lacks, sorted, ahead of anything else", async () => {
    const { session } = await openFake(AZURE_FAKE)
    expect(await refused(session.signIn("cli", { bbb: "2", aaa: "1" }))).toEqual(
      signIn("method cli has no field aaa, bbb"),
    )
    expect(await refused(session.signIn("device_code", { aaa: "1" }))).toEqual(
      signIn("method device_code has no field aaa"),
    )
    expect(await sp({ zz: "1", clientId: "x" })).toEqual(
      signIn("method service_principal has no field zz"),
    )
  })

  it("refuses a tenant that is neither a GUID nor a domain, without showing it", async () => {
    const { session } = await openFake(AZURE_FAKE)
    const bad = signIn(`fields.tenantId ${NOT_A_TENANT}`)
    expect(await refused(session.signIn("cli", { tenantId: " bad tenant " }))).toEqual(bad)
    expect(await refused(session.signIn("device_code", { tenantId: "bad" }))).toEqual(bad)
    expect(await sp({ clientId: "x", tenantId: " x y ", clientSecret: "s" })).toEqual(bad)
  })

  it("names what a service principal lacks all at once: its client, its tenant, and a secret, certificate or token", async () => {
    const lacks = signIn(
      "fields.clientId is required; fields.tenantId is required for a service principal; a service principal needs fields.clientSecret, fields.clientCertificatePath or fields.federatedToken",
    )
    expect(await sp({})).toEqual(lacks)
    expect(await sp({ clientId: " ", tenantId: " ", clientSecret: " " })).toEqual(lacks)
    expect(await sp({ clientId: " x ", clientSecret: "s" })).toEqual(
      signIn(
        "fields.clientId must be the app's client ID, a GUID; fields.tenantId is required for a service principal",
      ),
    )
  })

  it("takes only one of a secret, a certificate and a federated token, and a certificate that is a PEM file's absolute path", async () => {
    const both = signIn(
      "fill in only one of fields.clientSecret, fields.clientCertificatePath and fields.federatedToken",
    )
    const base = { clientId: CLIENT, tenantId: TENANT }
    expect(await sp({ ...base, clientSecret: "s", federatedToken: "t" })).toEqual(both)
    expect(
      await sp({
        ...base,
        clientSecret: "s",
        federatedToken: "t",
        clientCertificatePath: "/c.pem",
      }),
    ).toEqual(both)
    expect(await sp({ ...base, clientCertificatePath: " rel.pem " })).toEqual(
      signIn("fields.clientCertificatePath must be an absolute path to a PEM certificate"),
    )
    for (const path of ["/a/b.P12", "b.pfx"])
      expect(await sp({ ...base, clientCertificatePath: path })).toEqual(
        signIn(
          "fields.clientCertificatePath: The Azure CLI takes a PEM certificate, not a PKCS#12 file. Convert it with openssl pkcs12 -in <file> -out <file>.pem -nodes.",
        ),
      )
  })
})

describe("the Azure fake's refusal of a Tenant ID field that names another tenant than the pin", () => {
  const CONTOSO = "00000000-0000-0000-0000-0000000c0501"
  const FABRIKAM = "00000000-0000-0000-0000-0000000fab01"
  const answer = async (pin: string, typed: string) => {
    const { session } = await openFake(AZURE_FAKE)
    return refused(session.signIn("cli", { tenantId: typed }, { pins: { tenant: pin } }))
  }

  it("names both, and a domain for the tenant the pin names by its id", async () => {
    expect(await answer("fakecontoso.onmicrosoft.com", CONTOSO)).toEqual({
      kind: "pinMismatch",
      message: `The block pins tenant fakecontoso.onmicrosoft.com, but the Tenant ID field says ${CONTOSO}.`,
    })
    for (const typed of ["fakecontoso.onmicrosoft.com", FABRIKAM])
      expect(await answer(CONTOSO, typed)).toMatchObject({ kind: "pinMismatch" })
  })

  it("takes a field that names the tenant the pin does, in either case, and one left blank", async () => {
    for (const [pin, typed] of [
      ["fakecontoso.onmicrosoft.com", "FakeContoso.OnMicrosoft.Com"],
      [CONTOSO, CONTOSO.toUpperCase()],
      [CONTOSO, " "],
      [CONTOSO, "\u0085"],
    ] as const)
      expect(await answer(pin, typed)).toHaveProperty("result")
  })
})

describe("the Azure fake's refusal of the block's settings", () => {
  const configured = async (settings: { readonly [name: string]: string }) =>
    refusalOf((await openFake(AZURE_FAKE, { settings })).configured)

  it("names every setting it lacks, sorted, ahead of the value of cloud", async () => {
    expect(await configured({ foo: "1", bar: "2", cloud: "mars" })).toEqual(
      invalid("configure: Azure has no setting bar, foo: its only setting is cloud"),
    )
    expect(await configured({ "a b": "1" })).toEqual(
      invalid(
        "configure: Azure has no setting (a name that is not an identifier): its only setting is cloud",
      ),
    )
  })

  it("takes the cloud public or usgovernment only, as written, showing a value only if it is an identifier", async () => {
    const cloud = (shown: string) =>
      invalid(`configure: settings.cloud must be public or usgovernment, not ${shown}`)
    expect(await configured({ cloud: "mars" })).toEqual(cloud('"mars"'))
    expect(await configured({ cloud: "" })).toEqual(cloud('""'))
    expect(await configured({ cloud: "Public" })).toEqual(cloud('"Public"'))
    expect(await configured({ cloud: "us gov" })).toEqual(
      cloud('"(a name that is not an identifier)"'),
    )
    for (const taken of ["public", "usgovernment"])
      expect(await configured({ cloud: taken })).toMatchObject({
        result: { methods: expect.any(Array) },
      })
  })
})

describe("the Azure fake's limits on what a refusal shows", () => {
  const named = (shown: string) => `source ${shown} is not one this plugin names: it names "cli"`
  const detected = async (
    sources: ReadonlyArray<unknown>,
    constraints: Parameters<Awaited<ReturnType<typeof openFake>>["session"]["detect"]>[1] = {},
  ) => {
    const { session } = await openFake(AZURE_FAKE)
    return refused(session.detect(sources, constraints))
  }

  it("quotes a tenant pin, a source's name and a prefix, each cut to 64 characters", async () => {
    for (const [length, cut] of [
      [64, ""],
      [65, "…"],
    ] as const) {
      const long = (char: string) => char.repeat(length)
      const shown = (char: string) => `"${char.repeat(64)}${cut}"`
      expect(await detected([], { pins: { tenant: long("t") } })).toEqual(
        invalid(`detect: pins.tenant ${NOT_A_TENANT}, not ${shown("t")}`),
      )
      expect(await detected([{ kind: "named", name: long("n") }])).toEqual(
        invalid(`detect: ${named(shown("n"))}`),
      )
      expect(await detected([{ kind: "env", prefix: long("p") }])).toEqual(
        invalid(
          `detect: the env source's prefix must be capital letters, digits and underscores, starting with a letter and ending with _, such as CI_, not ${shown("p")}`,
        ),
      )
    }
  })

  it("names 10 wrong sources, or other problems, and counts the ones past them", async () => {
    const names = Array.from({ length: 11 }, (_, at) => `s${at + 10}`)
    const sources = names.map((name) => ({ kind: "named", name }))
    const problems = names.slice(0, 10).map((name) => named(`"${name}"`))
    expect(await detected(sources.slice(0, 10))).toEqual(invalid(`detect: ${problems.join("; ")}`))
    expect(await detected(sources)).toEqual(invalid(`detect: ${problems.join("; ")} and 1 more`))
    const unnamed = (count: number) => [
      { kind: "roles", roles: Array.from({ length: count }, () => ({ role: " " })) },
    ]
    const roles = Array(10).fill("a required role has no name").join("; ")
    expect(await detected([], { requirements: unnamed(10) })).toEqual(invalid(`detect: ${roles}`))
    expect(await detected([], { requirements: unnamed(11) })).toEqual(
      invalid(`detect: ${roles} and 1 more`),
    )
  })

  it("names 10 settings it lacks, and counts the ones past them", async () => {
    const names = Array.from({ length: 11 }, (_, at) => `s${at + 10}`)
    const configured = async (count: number) => {
      const settings = Object.fromEntries(names.slice(0, count).map((name) => [name, "1"]))
      return refusalOf((await openFake(AZURE_FAKE, { settings })).configured)
    }
    const lacks = (shown: string) =>
      invalid(`configure: Azure has no setting ${shown}: its only setting is cloud`)
    expect(await configured(10)).toEqual(lacks(names.slice(0, 10).join(", ")))
    expect(await configured(11)).toEqual(lacks(`${names.slice(0, 10).join(", ")} and 1 more`))
  })
})

describe("the Azure fake's words for reach, signInTo and a block that is not signed in", () => {
  const TENANT = "00000000-0000-0000-0000-0000000c0501"
  const callOf = async (method: string, params: unknown) => {
    const { session } = await openFake(AZURE_FAKE)
    return refused(session.call(method, params))
  }

  it("says a level without reach as the plugin does, showing it only if it is an identifier", async () => {
    expect(await callOf("reach", { level: "subscription", ids: [TENANT] })).toEqual(
      invalid("reach: level subscription does not offer reach"),
    )
    expect(await callOf("signInTo", { level: "a b", id: TENANT })).toEqual(
      invalid("signInTo: this plugin has no level (a name that is not an identifier)"),
    )
  })

  it("refuses more ids than a reach takes, and an id past the schema's length, in the plugin's words", async () => {
    expect(await callOf("reach", { level: "tenant", ids: Array(100).fill(TENANT) })).toEqual({
      kind: "notSignedIn",
      message: "This block isn't signed in to Azure. Sign in first.",
    })
    expect(await callOf("reach", { level: "tenant", ids: Array(101).fill(TENANT) })).toEqual(
      invalid("reach: ids holds 101 ids, more than 100"),
    )
    expect(await callOf("reach", { level: "tenant", ids: ["x".repeat(257)] })).toEqual(
      invalid("the params of reach do not match credential.schema.json#/$defs/reachParams"),
    )
  })

  it("gives the object ID that goes with the name, when the folder holds another login", async () => {
    const { session } = await openFake({
      ...AZURE_FAKE,
      reach: { level: "tenant", refused: {}, signsInAs: "fake-azure-cli-0001" },
    })
    const given = async () => {
      const answer = await session.call("env", {})
      return "result" in answer ? answer.result : answer
    }
    const adaWith = (token: string) => ({
      values: expect.arrayContaining(
        [
          ["ARM_CLIENT_SECRET", token],
          ["AZURE_PRINCIPAL_NAME", "fake-user@contoso.example"],
          ["AZURE_PRINCIPAL_OBJECT_ID", "00000000-0000-0000-0000-0000000e0001"],
        ].map(([name, value]) => expect.objectContaining({ name, value })),
      ),
    })
    await session.signIn("cli", {})
    expect(await given()).toMatchObject(adaWith("fake-azure-user-0001"))
    await session.call("signInTo", { level: "tenant", id: TENANT })
    expect(await given()).toMatchObject(adaWith("fake-azure-cli-0001"))
  })

  it("refuses params it can't read in the plugin's words, which name the method's params in the schema", async () => {
    expect(await callOf("reach", { level: "tenant", ids: TENANT })).toEqual(
      invalid("the params of reach do not match credential.schema.json#/$defs/reachParams"),
    )
    expect(await callOf("signInTo", { level: "tenant" })).toEqual(
      invalid("the params of signInTo do not match credential.schema.json#/$defs/signInToParams"),
    )
  })

  it("refuses a signInTo for what is no tenant, or from a service principal, in the plugin's words", async () => {
    const tenant = (shown: string) =>
      invalid(
        `signInTo: id is ${shown}, not a tenant ID (a GUID) or a domain such as contoso.onmicrosoft.com`,
      )
    expect(await callOf("signInTo", { level: "tenant", id: "contoso" })).toEqual(tenant("contoso"))
    expect(await callOf("signInTo", { level: "tenant", id: "x y" })).toEqual(
      tenant("(a name that is not an identifier)"),
    )
    const { session } = await openFake(AZURE_FAKE)
    await session.signIn("service_principal", {
      clientId: "00000000-0000-0000-0000-0000000a9901",
      tenantId: TENANT,
      clientSecret: "fake-azure-secret-0001",
    })
    expect(await refused(session.call("signInTo", { level: "tenant", id: TENANT }))).toEqual(
      invalid(
        "signInTo: a service principal signs in to its own tenant, with no person to sign in again",
      ),
    )
  })

  it("says the block is not signed in as the plugin does", async () => {
    for (const method of ["env", "targets", "select"])
      expect(
        await callOf(
          method,
          method === "targets"
            ? { level: "tenant" }
            : method === "select"
              ? { targets: { tenant: TENANT } }
              : {},
        ),
      ).toEqual({
        kind: "notSignedIn",
        message: "This block isn't signed in to Azure. Sign in first.",
      })
  })
})

describe("the Azure fake's detection of a service principal", () => {
  const whole = {
    ARM_CLIENT_ID: "00000000-0000-0000-0000-0000000a9901",
    ARM_TENANT_ID: "00000000-0000-0000-0000-0000000c0501",
    ARM_CLIENT_SECRET: "fake-azure-secret-0001",
  }
  const prefixed = (variables: { readonly [name: string]: string }) =>
    Object.fromEntries(Object.entries(variables).map(([name, value]) => [`CI_${name}`, value]))
  const detected = async (variables: { readonly [name: string]: string }) => {
    const env = await openFake(AZURE_FAKE, { environment: variables })
    const ci = await openFake(AZURE_FAKE, { environment: prefixed(variables) })
    const block = await openFake(AZURE_FAKE)
    const answers = [
      await env.session.detect([{ kind: "env" }]),
      await ci.session.detect([{ kind: "env", prefix: "CI_" }]),
      await block.session.detect([{ kind: "values", from: "create_sp", values: variables }]),
    ]
    return answers.map((answer) => ("result" in answer ? answer.result : answer))
  }

  it("takes the secret with its client and tenant", async () => {
    expect(await detected(whole)).toMatchObject([{ found: true }, { found: true }, { found: true }])
  })

  it.each(["ARM_CLIENT_ID", "ARM_TENANT_ID", "ARM_CLIENT_SECRET"] as const)(
    "finds nothing where %s is absent or empty",
    async (name) => {
      const { [name]: _, ...rest } = whole
      for (const variables of [rest, { ...whole, [name]: "" }])
        expect(await detected(variables)).toEqual([
          { found: false },
          { found: false },
          { found: false },
        ])
    },
  )
})
