import { describe, expect, it } from "bun:test"
import { type FakeAnswer, openFake, refusalOf } from "@runbooks/core/test-utils/fakePluginCalls"
import { GOOGLE_FAKE, googleFake } from "./fake.ts"
import { GOOGLE_REGIONS } from "./regions.ts"

// What the Google fake answers to a call a block never sends, in the words
// of the Google plugin's refusals.
// The refusal texts that are the plugin's are copied from its source at
// runbooks-plugins v0.4.0: crates/credential-google/src/{api,files,gcloud,oauth,plugin,session,settings}.rs
// and crates/transport/src/{declared,untrusted}.rs.

const invalid = (message: string) => ({ kind: "invalidParams", message })
const refused = async (answer: Promise<FakeAnswer>) => refusalOf(await answer)
const ROLES = [{ kind: "roles", roles: [{ role: "r" }] }]

describe("the Google fake's refusal of a call's pins and requirements", () => {
  it("names a pin level but project, then a project pin with every requirement but scopes", async () => {
    const { session } = await openFake(GOOGLE_FAKE)
    const roles = `requirements has kind "roles"; this plugin checks only "scopes"`
    const level = (call: string, name: string) =>
      invalid(`${call}: this plugin has no level ${name}`)
    expect(await refused(session.detect([{ kind: "env" }], { pins: { zone: "x" } }))).toEqual(
      level("detect", "zone"),
    )
    expect(
      await refused(session.signIn("service_account", { key: "k" }, { pins: { zone: "x" } })),
    ).toEqual(level("signIn", "zone"))
    expect(await refused(session.detect([{ kind: "env" }], { requirements: ROLES }))).toEqual(
      invalid(roles),
    )
    expect(
      await refused(
        session.detect([{ kind: "env" }], {
          pins: { zone: "x", aaa: "y", project: "p p" },
          requirements: ROLES,
        }),
      ),
    ).toEqual(level("detect", "aaa"))
    expect(
      await refused(
        session.detect([{ kind: "env" }], { pins: { project: "p p" }, requirements: ROLES }),
      ),
    ).toEqual(
      invalid(
        `pins.project must be a Google Cloud project ID, such as my-project-123456; ${roles}`,
      ),
    )
  })

  it("takes a project pin of up to 256 visible ASCII characters, and a blank one as none", async () => {
    const { session } = await openFake(GOOGLE_FAKE)
    const notAnId = invalid(
      "pins.project must be a Google Cloud project ID, such as my-project-123456",
    )
    for (const project of ["p".repeat(257), ".", "..", "a b", "caf\u00e9", "a\u001bb"])
      expect(await refused(session.detect([], { pins: { project } }))).toEqual(notAnId)
    for (const project of ["p".repeat(256), "...", "!~", " p\n", "  "])
      expect(await session.detect([], { pins: { project } })).toEqual({ result: { found: false } })
  })

  it("checks a level it lacks before the sources, and a field the method lacks before that", async () => {
    const { session } = await openFake(GOOGLE_FAKE)
    expect(
      await refused(session.detect([{ kind: "env", prefix: "x" }], { pins: { zone: "x" } })),
    ).toEqual(invalid("detect: this plugin has no level zone"))
    expect(
      await refused(session.signIn("service_account", { aaa: "1" }, { pins: { zone: "x" } })),
    ).toEqual(invalid("signIn: method service_account has no field aaa"))
  })
})

describe("the Google fake's refusal of detection sources", () => {
  const prefix = (shown: string) => `env prefix ${shown} must match ^[A-Z][A-Z0-9_]*_$`
  const named = (shown: string) =>
    `this plugin has no detection source named ${shown}; its named sources are adc and gcloud`

  const HIDDEN = "(a name that is not an identifier)"

  it("refuses a prefix that is not upper-case letters, digits and underscores ending in one, shown only as an identifier", async () => {
    const { session } = await openFake(GOOGLE_FAKE)
    for (const [bad, shown] of [
      ["prod", "prod"],
      ["PROD", "PROD"],
      ["1PROD_", "1PROD_"],
      ["_", "_"],
      ['P"_', HIDDEN],
      ["P".repeat(64), "P".repeat(64)],
      ["P".repeat(65), HIDDEN],
    ] as const)
      expect(await refused(session.detect([{ kind: "env", prefix: bad }]))).toEqual(
        invalid(prefix(shown)),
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
    ).toEqual(invalid(`${prefix("a")}; ${named("zzz")}; ${prefix("B")}`))
    for (const [name, shown] of [
      ['a"b\n', HIDDEN],
      ["n".repeat(64), "n".repeat(64)],
      ["n".repeat(65), HIDDEN],
    ] as const)
      expect(await refused(session.detect([{ kind: "named", name }]))).toEqual(
        invalid(named(shown)),
      )
  })

  it("names 8 sources it can't read, and counts the ones past them", async () => {
    const { session } = await openFake(GOOGLE_FAKE)
    const names = Array.from({ length: 9 }, (_, at) => `s${at}`)
    const sources = names.map((name) => ({ kind: "named", name }))
    const problems = names.slice(0, 8).map(named).join("; ")
    expect(await refused(session.detect(sources.slice(0, 8)))).toEqual(invalid(problems))
    expect(await refused(session.detect(sources))).toEqual(invalid(`${problems} and 1 more`))
  })
})

describe("the Google fake's refusal of a sign-in's fields", () => {
  const lacks = (method: string, names: string) =>
    invalid(`signIn: method ${method} has no field ${names}`)

  it("names every field its method lacks, sorted, each once, and only as an identifier", async () => {
    const { session } = await openFake(GOOGLE_FAKE)
    expect(await refused(session.signIn("service_account", { zz: "1", aa: "2" }))).toEqual(
      lacks("service_account", "aa, zz"),
    )
    expect(await refused(session.signIn("oauth", { zz: "1", aa: "2" }))).toEqual(
      lacks("oauth", "aa, zz"),
    )
    expect(await refused(session.signIn("gcloud", { "a b": "1", "c d": "2" }))).toEqual(
      lacks("gcloud", "(a name that is not an identifier)"),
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

  it("marks it among the choices, but none when the block looks for no login, and refuses its sign-in either way", async () => {
    const { session, configured } = await openFake(GOOGLE_FAKE)
    const off = await session.call("configure", {
      protocolVersion: "1",
      caller: "test",
      callTimeoutsMillis: {},
      stateDir: "/state/fake",
      detectionOff: true,
    })
    const mark = `"unavailable":"Set up for another account: `
    expect(JSON.stringify(configured)).toContain(mark)
    expect(JSON.stringify(off)).toContain(`"value":"production"`)
    expect(JSON.stringify(off)).not.toContain(mark)
    expect(await refused(session.signIn("gcloud", { configuration: "production" }))).toEqual(
      notSignedIn(OTHER),
    )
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
    `The block uses project "locked-9999", which "${principal}" can't read. Sign in as an identity with access to it.`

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
        invalid("keyFile must be an absolute path"),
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

describe("the Google fake's limits on what a refusal or a warning shows", () => {
  it("names 8 settings it lacks, and counts the ones past them", async () => {
    const names = Array.from({ length: 9 }, (_, at) => `s${at}`)
    const configured = async (count: number) => {
      const settings = Object.fromEntries(names.slice(0, count).map((name) => [name, "1"]))
      return refusalOf((await openFake(GOOGLE_FAKE, { settings })).configured)
    }
    const lacks = (shown: string) =>
      invalid(`settings has no ${shown}; this plugin's settings are defaultRegion and defaultZone`)
    expect(await configured(8)).toEqual(lacks(names.slice(0, 8).join(", ")))
    expect(await configured(9)).toEqual(lacks(`${names.slice(0, 8).join(", ")} and 1 more`))
  })

  it("shows a key file's path with what a terminal acts on escaped and its quotes left, cut to 1024 characters", async () => {
    const { session } = await openFake(GOOGLE_FAKE)
    const missing = (path: string) => refused(session.signIn("service_account", { keyFile: path }))
    const notThere = (shown: string) => ({
      kind: "notSignedIn",
      message: `keyFile ${shown}: the file does not exist`,
    })
    expect(await missing("/a\u001bb \"c\" 'd' \\e")).toEqual(notThere("/a\\u{1b}b \"c\" 'd' \\e"))
    const whole = `/${"k".repeat(1023)}`
    expect(await missing(whole)).toEqual(notThere(whole))
    expect(await missing(`${whole}k`)).toEqual(notThere(`${whole}…`))
  })

  it("shows the path the same way for a folder and for a file that is too large", async () => {
    const { session } = await openFake(GOOGLE_FAKE, {
      files: { "/big\u001b": "x".repeat(65537) },
      folders: ["/keys\u001b"],
    })
    const read = (path: string) => refused(session.signIn("service_account", { keyFile: path }))
    expect(await read("/keys\u001b")).toEqual(
      invalid(
        "keyFile /keys\\u{1b}: the file is a directory, FIFO, socket or device, not a regular file",
      ),
    )
    expect(await read("/big\u001b")).toEqual(
      invalid("keyFile /big\\u{1b}: the file is larger than 65536 bytes"),
    )
  })

  it("quotes the account and the project of one it can't read, each cut to 256 characters", () => {
    const fits = "a".repeat(256)
    for (const [text, shown] of [
      [fits, `"${fits}"`],
      [`${fits}a`, `"${fits}…"`],
    ] as const) {
      const refusedRead = { principal: text, level: "project", id: text }
      expect(GOOGLE_FAKE.refusedRead?.warning(refusedRead)).toBe(
        `${shown} can't read project ${shown}: commands that use it may be refused.`,
      )
      expect(GOOGLE_FAKE.refusedRead?.pinned(refusedRead)).toBe(
        `The block uses project ${shown}, which ${shown} can't read. Sign in as an identity with access to it.`,
      )
    }
  })

  it("quotes both accounts of a configuration set up for another, each cut to 256 characters", async () => {
    const fits = "a".repeat(256)
    const refusedFor = async (account: string, user: string) => {
      const { session } = await openFake(
        googleFake({
          configurations: [{ name: "dev", account }],
          adc: { kind: "user", account: user },
        }),
      )
      return refused(session.signIn("gcloud", { configuration: "dev" }))
    }
    const another = (account: string, user: string) => ({
      kind: "notSignedIn",
      message: `gcloud configuration dev is set up for ${account}, but the Application Default Credentials sign in as ${user}. Choose a configuration set up for ${user}, or sign in without one.`,
    })
    expect(await refusedFor(fits, "o'hara")).toEqual(another(`"${fits}"`, `"o'hara"`))
    expect(await refusedFor(`${fits}a`, "me")).toEqual(another(`"${fits}…"`, '"me"'))
    expect(await refusedFor("me", fits)).toEqual(another('"me"', `"${fits}"`))
    expect(await refusedFor("me", `${fits}a`)).toEqual(another('"me"', `"${fits}…"`))
  })
})

describe("the Google fake's warning of an active configuration it can't use", () => {
  const fallback = "so this sign-in uses the Application Default Credentials with no configuration."
  const gone = (name: string) =>
    `gcloud's active configuration "${name}" doesn't exist, ${fallback}`
  const notAName = (folder: string) =>
    `gcloud's active configuration, from CLOUDSDK_ACTIVE_CONFIG_NAME or ${folder}/active_config, isn't a gcloud configuration name: up to 248 lower case letters, digits and hyphens, starting with a letter, ${fallback}`
  const warned = async (environment: { readonly [name: string]: string }) => {
    const { session } = await openFake(GOOGLE_FAKE, { environment })
    const answered = (await session.signIn("gcloud", {})) as {
      result: { warnings?: ReadonlyArray<{ message: string }> }
    }
    return answered.result.warnings?.map(({ message }) => message)
  }

  it("names one gcloud would accept, of up to 248 characters, and not one past them or off its rule", async () => {
    const fits = "n".repeat(248)
    const named = (name: string) => warned({ HOME: "/home/me", CLOUDSDK_ACTIVE_CONFIG_NAME: name })
    expect(await named(fits)).toEqual([gone(fits)])
    for (const name of [`${fits}n`, "Dev", "1dev", "dev_2", 'd"v'])
      expect(await named(name)).toEqual([notAName("/home/me/.config/gcloud")])
  })

  it("names the file in gcloud's folder, CLOUDSDK_CONFIG or else under HOME, as a path is shown", async () => {
    const bad = { CLOUDSDK_ACTIVE_CONFIG_NAME: "Dev", HOME: "/home/me" }
    expect(await warned({ ...bad, CLOUDSDK_CONFIG: "/etc/g\u001b/" })).toEqual([
      notAName("/etc/g\\u{1b}"),
    ])
    expect(await warned({ ...bad, CLOUDSDK_CONFIG: " " })).toEqual([
      notAName("/home/me/.config/gcloud"),
    ])
  })
})

describe("the Google fake's OAuth client file", () => {
  const signIn = async (
    fields: { readonly [name: string]: string },
    environment: { readonly [name: string]: string },
  ) => {
    const { session } = await openFake(GOOGLE_FAKE, { environment })
    return session.signIn("oauth", fields)
  }
  const signedIn = { result: { principal: "fake-user@example.com" } }
  const VARIABLE = "GOOGLE_OAUTH_CLIENT_CREDENTIALS"

  it("refuses one whose path isn't absolute, in the field or else the variable", async () => {
    const home = { HOME: "/home/me" }
    for (const path of ["client.json", "./client.json", "~someone/client.json"]) {
      expect(await refused(signIn({ clientFile: path }, home))).toEqual(
        invalid("clientFile must be an absolute path"),
      )
      expect(await refused(signIn({}, { ...home, [VARIABLE]: path }))).toEqual(
        invalid(`${VARIABLE} must be an absolute path`),
      )
    }
  })

  it("takes an absolute path and one in the home folder, and reads no path a client's ID and secret stand in for", async () => {
    const home = { HOME: "/home/me" }
    for (const path of ["/c.json", "~", "~/c.json"]) {
      expect(await signIn({ clientFile: path }, home)).toMatchObject(signedIn)
      expect(await signIn({}, { ...home, [VARIABLE]: ` ${path} ` })).toMatchObject(signedIn)
    }
    expect(
      await signIn({ clientId: "i", clientSecret: "s" }, { [VARIABLE]: "c.json" }),
    ).toMatchObject(signedIn)
    expect(await signIn({ clientFile: "/c.json" }, { [VARIABLE]: "c.json" })).toMatchObject(
      signedIn,
    )
  })

  it("refuses a ~ with no home to expand, and leaves the tab available for a path it will refuse", async () => {
    expect(await refused(signIn({ clientFile: "~/c.json" }, {}))).toEqual(
      invalid("clientFile starts with ~, but no home directory is set to expand it"),
    )
    const { configured } = await openFake(GOOGLE_FAKE, {
      environment: { [VARIABLE]: "c.json" },
    })
    const methods = (configured as { result: { methods: ReadonlyArray<object> } }).result.methods
    expect(methods.filter((method) => "unavailable" in method)).toEqual([])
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
    expect(zones((await foundIn(held, { settings: { defaultZone: "\u0085" } })).values)).toEqual(
      Array(2).fill("europe-west1-b"),
    )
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
        'The block uses project "fake-project-dev", which "fake-deployer@fake-project-prod.iam.gserviceaccount.com" can\'t read. Sign in as an identity with access to it.',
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
