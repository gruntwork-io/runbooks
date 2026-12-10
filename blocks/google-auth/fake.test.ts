import { describe, expect, it } from "bun:test"
import { type FakeAnswer, openFake, refusalOf } from "@runbooks/core/test-utils/fakePluginCalls"
import { GOOGLE_FAKE, googleFake } from "./fake.ts"
import { GOOGLE_REGIONS } from "./regions.ts"

// What the Google fake answers to a call a block never sends, in the words
// of the Google plugin's refusals.
// The refusal texts that are the plugin's are copied from its source at
// runbooks-plugins 6cb860a: crates/credential-google/src/{files,oauth,plugin,session,settings}.rs.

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

describe("the Google fake's refusal of a sign-in's fields", () => {
  const lacks = (method: string, names: string, fields: string) =>
    invalid(`${method} has no field ${names}; its fields are ${fields}`)

  it("names every field its method lacks, sorted and shown only as an identifier, with the method's own", async () => {
    const { session } = await openFake(GOOGLE_FAKE)
    expect(await refused(session.signIn("service_account", { zz: "1", aa: "2" }))).toEqual(
      lacks("service_account", "aa, zz", "key, keyFile, project, defaultRegion"),
    )
    expect(await refused(session.signIn("oauth", { zz: "1", aa: "2" }))).toEqual(
      lacks("oauth", "aa, zz", "clientId, clientSecret, clientFile, defaultRegion"),
    )
    expect(await refused(session.signIn("gcloud", { "a b": "1", "c d": "2" }))).toEqual(
      lacks(
        "gcloud",
        "(a name that is not an identifier), (a name that is not an identifier)",
        "configuration, defaultRegion",
      ),
    )
  })

  it("says what a service account needs of its key and key file, once the region is read", async () => {
    const { session } = await openFake(GOOGLE_FAKE)
    const needs = invalid(
      "service_account needs key (the key's JSON) or keyFile (the key file's path).",
    )
    expect(await refused(session.signIn("service_account", {}))).toEqual(needs)
    expect(await refused(session.signIn("service_account", { key: " ", keyFile: "\t" }))).toEqual(
      needs,
    )
    expect(
      await refused(session.signIn("service_account", { key: "k", keyFile: "/key.json" })),
    ).toEqual(invalid("Give key or keyFile, not both."))
    expect(await refused(session.signIn("service_account", { defaultRegion: "BAD" }))).toEqual(
      invalid(
        "The defaultRegion field must be empty or a Google Cloud region, such as us-central1: up to 63 lower case letters, digits and hyphens, starting with a letter and ending with a letter or digit",
      ),
    )
  })
})

describe("the Google fake's refusal of a gcloud configuration set up for another account", () => {
  const OTHER = `gcloud configuration production is set up for "ops@example.com", but the Application Default Credentials sign in as "fake-gcloud@example.com". Choose a configuration set up for "fake-gcloud@example.com", or sign in without one.`
  const notSignedIn = (message: string) => ({ kind: "notSignedIn", message })

  it("refuses a configuration the sign-in names, and the active one when it names none, naming both accounts", async () => {
    const { session } = await openFake(GOOGLE_FAKE)
    expect(await refused(session.signIn("gcloud", { configuration: "production" }))).toEqual(
      notSignedIn(OTHER),
    )
    const active = await openFake(GOOGLE_FAKE, {
      environment: { CLOUDSDK_ACTIVE_CONFIG_NAME: "production" },
    })
    expect(await refused(active.session.signIn("gcloud", {}))).toEqual(notSignedIn(OTHER))
  })

  it("takes a configuration set up for the same account, in another case, and no configuration", async () => {
    const { session } = await openFake(GOOGLE_FAKE)
    for (const configuration of ["dev", "default", ""])
      expect(await session.signIn("gcloud", { configuration })).toMatchObject({
        result: { principal: expect.any(String) },
      })
    const shouting = await openFake(
      googleFake({
        configurations: [{ name: "dev", account: "FAKE-GCLOUD@Example.com" }],
        adc: { kind: "user", account: "fake-gcloud@example.com" },
      }),
    )
    expect(await shouting.session.signIn("gcloud", { configuration: "dev" })).toMatchObject({
      result: { principal: expect.any(String) },
    })
  })

  it("compares only a user's login, and none that Google can't name", async () => {
    for (const adc of [{ kind: "serviceAccount" }, { kind: "tokeninfoFails" }] as const) {
      const { session } = await openFake(
        googleFake({ configurations: [{ name: "production", account: "ops@example.com" }], adc }),
      )
      expect(await session.signIn("gcloud", { configuration: "production" })).toMatchObject({
        result: { principal: expect.any(String) },
      })
    }
  })

  it("passes a source whose configuration is set up for another account to the next, answering it if none finds a login", async () => {
    const environment = { CLOUDSDK_ACTIVE_CONFIG_NAME: "production" }
    const { session } = await openFake(GOOGLE_FAKE, { environment })
    expect(await refused(session.detect([{ kind: "named", name: "gcloud" }]))).toEqual(
      notSignedIn(`Credentials were found but can't be used: ${OTHER}`),
    )
    expect(
      await session.detect([
        { kind: "named", name: "gcloud" },
        { kind: "named", name: "adc" },
      ]),
    ).toMatchObject({ result: { found: true, source: "adc" } })
  })
})

describe("the Google fake's answer when each source holds a login it refuses", () => {
  const cannotRead = (principal: string) =>
    `The block uses project locked-9999, which ${principal} can't read. Sign in as an identity with access to it.`

  it("joins the refusals with a semicolon, each led by the variable it was read from, in the order the sources are given", async () => {
    const { session } = await openFake(GOOGLE_FAKE, {
      environment: {
        A_GOOGLE_CREDENTIALS: "fake-google-key-0001",
        B_GOOGLE_CREDENTIALS: "fake-google-user-0001",
      },
    })
    const pins = { project: "locked-9999" }
    expect(
      await refused(
        session.detect(
          [
            { kind: "env", prefix: "A_" },
            { kind: "env", prefix: "B_" },
          ],
          { pins },
        ),
      ),
    ).toEqual({
      kind: "pinMismatch",
      message: `Credentials were found but can't be used: A_GOOGLE_CREDENTIALS: ${cannotRead("fake-deployer@fake-project-prod.iam.gserviceaccount.com")}; B_GOOGLE_CREDENTIALS: ${cannotRead("fake-user@example.com")}`,
    })
  })
})

describe("the Google fake's gcloud source", () => {
  const gcloud = { kind: "named", name: "gcloud" }

  it("holds no login when the active configuration is gone, and passes to the next source", async () => {
    const { session } = await openFake(GOOGLE_FAKE, {
      environment: { CLOUDSDK_ACTIVE_CONFIG_NAME: "gone-9999" },
    })
    expect(await session.detect([gcloud])).toEqual({ result: { found: false } })
    expect(await session.detect([gcloud, { kind: "named", name: "adc" }])).toMatchObject({
      result: { found: true, source: "adc" },
    })
  })

  it("holds none when no configuration is active and the machine has no default", async () => {
    const { session } = await openFake(
      googleFake({
        configurations: [{ name: "dev", account: "fake-gcloud@example.com" }],
        adc: { kind: "user", account: "fake-gcloud@example.com" },
      }),
    )
    expect(await session.detect([gcloud])).toEqual({ result: { found: false } })
  })

  it("holds the active configuration's login, or default's", async () => {
    for (const environment of [{}, { CLOUDSDK_ACTIVE_CONFIG_NAME: "dev" }]) {
      const { session } = await openFake(GOOGLE_FAKE, { environment })
      expect(await session.detect([gcloud])).toMatchObject({ result: { found: true } })
    }
  })
})

describe("the Google fake's service account key file", () => {
  const KEY = "fake-google-key-0001"
  const fileOn = (options: Parameters<typeof openFake>[1] = {}) => openFake(GOOGLE_FAKE, options)

  it("reads the key from the file, expanding a leading ~ to HOME, else USERPROFILE", async () => {
    for (const [environment, path] of [
      [{ HOME: "/home/me" }, "~/keys/sa.json"],
      [{ HOME: "/home/me/" }, "~/keys/sa.json"],
      [{ HOME: " ", USERPROFILE: "/home/me" }, " ~/keys/sa.json "],
      [{}, "/home/me/keys/sa.json"],
    ] as const) {
      const { session } = await fileOn({
        environment,
        files: { "/home/me/keys/sa.json": `${KEY}\n` },
      })
      expect(await session.signIn("service_account", { keyFile: path })).toMatchObject({
        result: { principal: "fake-deployer@fake-project-prod.iam.gserviceaccount.com" },
      })
    }
  })

  it("refuses a path that is not absolute, and a ~ with no home to expand", async () => {
    const { session } = await fileOn({ environment: { HOME: "/home/me" } })
    for (const path of ["rel.json", "~x/k.json", "./k.json"])
      expect(await refused(session.signIn("service_account", { keyFile: path }))).toEqual(
        invalid(`keyFile must be an absolute path, not ${path}`),
      )
    const homeless = await fileOn({ environment: { HOME: "", USERPROFILE: "\t" } })
    expect(
      await refused(homeless.session.signIn("service_account", { keyFile: "~/k.json" })),
    ).toEqual(invalid("keyFile starts with ~, but no home directory is set to expand it"))
  })

  it("says why a file can't be read: absent is notSignedIn, a folder or a large file invalidParams", async () => {
    const { session } = await fileOn({
      environment: { HOME: "/home/me" },
      files: { "/big.json": "x".repeat(65537), "/ok.json": KEY },
      folders: ["/keys"],
    })
    const read = (path: string) => refused(session.signIn("service_account", { keyFile: path }))
    expect(await read("/home/me/missing.json")).toEqual({
      kind: "notSignedIn",
      message: "keyFile /home/me/missing.json: the file does not exist",
    })
    expect(await read("~/missing.json")).toEqual({
      kind: "notSignedIn",
      message: "keyFile /home/me/missing.json: the file does not exist",
    })
    expect(await read("/keys")).toEqual(
      invalid("keyFile /keys: the file is a directory, FIFO, socket or device, not a regular file"),
    )
    expect(await read("/big.json")).toEqual(
      invalid("keyFile /big.json: the file is larger than 65536 bytes"),
    )
  })
})

describe("the Google fake's project, region and zone from a source", () => {
  const ADC = "fake-google-adc-0001"
  const KEY = "fake-google-key-0001"
  type Detected = {
    result: { found: boolean; identity?: { targets: { project?: { id: string; name: string } } } }
  }
  type Run = { result: { values: ReadonlyArray<{ name: string; value: string }> } }

  const foundIn = async (
    environment: { readonly [name: string]: string },
    options: {
      readonly settings?: { readonly [name: string]: string }
      readonly pins?: { readonly [level: string]: string }
    } = {},
  ) => {
    const { session } = await openFake(GOOGLE_FAKE, {
      environment,
      ...(options.settings === undefined ? {} : { settings: options.settings }),
    })
    const detected = (await session.detect([{ kind: "env" }], {
      pins: options.pins ?? {},
    })) as Detected
    const run = (await session.call("env", {})) as Run
    const values = Object.fromEntries(run.result.values.map(({ name, value }) => [name, value]))
    return { project: detected.result.identity?.targets.project, values }
  }

  it("uses the first project variable set, ahead of the credential's own project and behind the block's pin", async () => {
    const all = {
      GOOGLE_CREDENTIALS: KEY,
      GCLOUD_PROJECT: "p-4",
      GOOGLE_PROJECT: "p-3",
      GOOGLE_CLOUD_PROJECT: "p-2",
      CLOUDSDK_CORE_PROJECT: "p-1",
    }
    expect((await foundIn(all)).project).toEqual({ id: "p-1", name: "p-1" })
    expect((await foundIn({ ...all, CLOUDSDK_CORE_PROJECT: " " })).project?.id).toBe("p-2")
    expect((await foundIn({ GOOGLE_CREDENTIALS: KEY, GCLOUD_PROJECT: " p-4\n" })).project?.id).toBe(
      "p-4",
    )
    expect((await foundIn({ GOOGLE_CREDENTIALS: KEY })).project?.id).toBe("fake-project-prod")
    expect(
      (await foundIn({ GOOGLE_CREDENTIALS: ADC, CLOUDSDK_CORE_PROJECT: "fake-project-dev" }))
        .project,
    ).toEqual({ id: "fake-project-dev", name: "Fake Development" })
    expect(
      (
        await foundIn(
          { ...all, GOOGLE_CREDENTIALS: ADC },
          { pins: { project: "fake-project-dev" } },
        )
      ).project?.id,
    ).toBe("fake-project-dev")
  })

  it("names the project's run values, and finds nothing in a project alone", async () => {
    const { values } = await foundIn({ GOOGLE_CREDENTIALS: ADC, GOOGLE_PROJECT: "p-1" })
    expect([
      values["GOOGLE_CLOUD_PROJECT"],
      values["CLOUDSDK_CORE_PROJECT"],
      values["GOOGLE_PROJECT"],
    ]).toEqual(["p-1", "p-1", "p-1"])
    const { session } = await openFake(GOOGLE_FAKE, { environment: { GOOGLE_PROJECT: "p-1" } })
    expect(await session.detect([{ kind: "env" }])).toEqual({ result: { found: false } })
  })

  it("gives a run the first region variable set under its three names, behind the block's own region", async () => {
    const held = {
      GOOGLE_CREDENTIALS: ADC,
      GOOGLE_CLOUD_REGION: "europe-west2",
      CLOUDSDK_COMPUTE_REGION: "europe-west1",
    }
    const regions = (values: { readonly [name: string]: string }) =>
      ["GOOGLE_CLOUD_REGION", "CLOUDSDK_COMPUTE_REGION", "GOOGLE_REGION"].map(
        (name) => values[name],
      )
    expect(regions((await foundIn(held)).values)).toEqual(Array(3).fill("europe-west1"))
    expect(regions((await foundIn({ ...held, CLOUDSDK_COMPUTE_REGION: " " })).values)).toEqual(
      Array(3).fill("europe-west2"),
    )
    expect(
      regions((await foundIn(held, { settings: { defaultRegion: "us-central1" } })).values),
    ).toEqual(Array(3).fill("us-central1"))
  })

  it("gives a run the zone variable set under its two names, behind the block's own zone", async () => {
    const held = { GOOGLE_CREDENTIALS: ADC, CLOUDSDK_COMPUTE_ZONE: "europe-west1-b" }
    const zones = (values: { readonly [name: string]: string }) =>
      ["CLOUDSDK_COMPUTE_ZONE", "GOOGLE_ZONE"].map((name) => values[name])
    expect(zones((await foundIn(held)).values)).toEqual(Array(2).fill("europe-west1-b"))
    expect(
      zones((await foundIn(held, { settings: { defaultZone: "us-central1-a" } })).values),
    ).toEqual(Array(2).fill("us-central1-a"))
  })
})

describe("the Google fake's project, region and zone from a gcloud configuration", () => {
  const ME = "fake-gcloud@example.com"
  const machine = googleFake({
    configurations: [
      { name: "default", account: ME },
      {
        name: "dev",
        account: ME,
        project: "fake-project-prod",
        region: "asia-east1",
        zone: "asia-east1-a",
      },
    ],
    adc: { kind: "user", account: ME },
  })
  type Run = { result: { values: ReadonlyArray<{ name: string; value: string }> } }
  type Targets = { targets: { project?: { id: string } } }
  type Identity = { result: Targets | { identity?: Targets } }

  const runAfter = async (
    signedIn: (session: Awaited<ReturnType<typeof openFake>>["session"]) => Promise<unknown>,
    options: Parameters<typeof openFake>[1] = {},
  ) => {
    const { session } = await openFake(machine, options)
    const answered = (await signedIn(session)) as Identity
    const run = (await session.call("env", {})) as Run
    const values = Object.fromEntries(run.result.values.map(({ name, value }) => [name, value]))
    return {
      project: ("targets" in answered.result ? answered.result : answered.result.identity)?.targets
        .project?.id,
      region: ["GOOGLE_CLOUD_REGION", "CLOUDSDK_COMPUTE_REGION", "GOOGLE_REGION"].map(
        (name) => values[name],
      ),
      zone: ["CLOUDSDK_COMPUTE_ZONE", "GOOGLE_ZONE"].map((name) => values[name]),
    }
  }
  const asia = {
    project: "fake-project-prod",
    region: Array(3).fill("asia-east1"),
    zone: Array(2).fill("asia-east1-a"),
  }
  const detectGcloud = (session: Awaited<ReturnType<typeof openFake>>["session"]) =>
    session.detect([{ kind: "named", name: "gcloud" }])

  it("gives a run the project, region and zone of the configuration a sign-in or the gcloud source uses", async () => {
    expect(await runAfter((s) => s.signIn("gcloud", { configuration: "dev" }))).toEqual(asia)
    expect(
      await runAfter(detectGcloud, { environment: { CLOUDSDK_ACTIVE_CONFIG_NAME: "dev" } }),
    ).toEqual({ ...asia, project: "fake-project-prod" })
  })

  it("gives it none of them for No configuration, or a configuration that holds none", async () => {
    const none = {
      project: "fake-project-dev",
      region: [undefined, undefined, undefined],
      zone: [undefined, undefined],
    }
    expect(await runAfter((s) => s.signIn("gcloud", { configuration: "default" }))).toEqual(none)
    expect(await runAfter((s) => s.signIn("gcloud", { configuration: "" }))).toMatchObject({
      region: none.region,
      zone: none.zone,
    })
  })

  it("puts a pin, a typed region and the block's own region and zone ahead of the configuration's", async () => {
    expect(
      await runAfter((s) =>
        s.signIn("gcloud", { configuration: "dev" }, { pins: { project: "fake-project-dev" } }),
      ),
    ).toMatchObject({ project: "fake-project-dev", region: asia.region })
    expect(
      await runAfter((s) =>
        s.signIn("gcloud", { configuration: "dev", defaultRegion: "us-central1" }),
      ),
    ).toMatchObject({ region: Array(3).fill("us-central1") })
    expect(
      await runAfter((s) => s.signIn("gcloud", { configuration: "dev" }), {
        settings: { defaultRegion: "us-east1", defaultZone: "us-east1-b" },
      }),
    ).toMatchObject({ region: Array(3).fill("us-east1"), zone: Array(2).fill("us-east1-b") })
  })

  it("keeps the configuration's region for a sign-in that clears the Default Region, as that asks for none from the block", async () => {
    expect(
      await runAfter((s) => s.signIn("gcloud", { configuration: "dev", defaultRegion: "" }), {
        settings: { defaultRegion: "us-east1" },
      }),
    ).toMatchObject({ region: asia.region })
  })
})

describe("the Google fake's refusal of a pin to a project the login can't read", () => {
  it("says a service account key can't read the project the block pins, as the plugin says Google refuses the read", async () => {
    const { session } = await openFake(GOOGLE_FAKE)
    expect(
      await refused(
        session.signIn(
          "service_account",
          { key: "fake-google-key-0001" },
          {
            pins: { project: "fake-project-dev" },
          },
        ),
      ),
    ).toEqual({
      kind: "pinMismatch",
      message:
        "The block uses project fake-project-dev, which fake-deployer@fake-project-prod.iam.gserviceaccount.com can't read. Sign in as an identity with access to it.",
    })
  })
})

describe("GoogleAuth's regions", () => {
  it("lists each region once, each a region name the fake takes as a default region", async () => {
    const values = GOOGLE_REGIONS.map(({ value }) => value)
    expect(new Set(values).size).toBe(values.length)
    for (const value of values) {
      const { configured } = await openFake(GOOGLE_FAKE, { settings: { defaultRegion: value } })
      expect([value, "result" in configured]).toEqual([value, true])
    }
  })
})
