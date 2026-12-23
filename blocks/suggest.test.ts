import { describe, expect, it } from "bun:test"
import { Effect, Layer, Option, Redacted, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { blocksOf } from "@runbooks/blocks-core/registry"
import { fakeCredentialProviders } from "@runbooks/core/credential/fake"
import type { CredentialAction } from "@runbooks/core/credential/lifecycle"
import { loadRunbook } from "@runbooks/core/document/load"
import { RunbookReloads, serveEngine } from "@runbooks/core/handlers"
import type { FieldView, SuggestReply } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { once, openTrusted, type TrustedSession } from "@runbooks/core/test-utils/credentialSession"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import {
  makeTestBoilerplate,
  makeTestGitClient,
  makeTestGitHubClient,
  makeTestGitLabClient,
} from "@runbooks/core/test-utils/TestLayer"
import { testPlaintext } from "@runbooks/core/test-utils/TestSessionCipher"
import { memorySessionDatabase } from "@runbooks/core/test-utils/TestSessionDatabase"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import * as fakeScripts from "./fakes.ts"
import * as registry from "./index.ts"
import { CONTOSO, FABRIKAM, MANAGEMENT, WORKLOAD } from "./azure-auth/fake.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const tagWhere = (is: (block: ReturnType<typeof blocksOf>[number]) => boolean): string => {
  const tag = Object.keys(registry).find((each) => blocksOf(registry, each).some(is))
  if (tag === undefined) throw new Error("No block is the one this test needs.")
  return tag
}
const FORM = tagWhere(({ children, class: kind }) => kind === "form" && children.kind === "yaml")
const TEMPLATE = tagWhere((block) => block.class === "task" && block.inheritsFields === true)
const RUNS = tagWhere((block) => block.class === "task" && block.outputsProp !== undefined)
const signInOf = (provider: string) =>
  tagWhere((block) => block.class === "credential" && block.provider === provider)

const field = (name: string, from: string, more = "") =>
  `  - name: ${name}\n    type: string\n    x-suggest: { from: ${from}${more} }`

interface Form {
  readonly asks: (
    field: string,
    query?: string,
    block?: string,
  ) => Effect.Effect<SuggestReply, unknown>
  readonly run: (block: string) => Effect.Effect<unknown, unknown>
  readonly status: (block: string) => Effect.Effect<unknown, unknown>
  readonly typeIn: (
    block: string,
    values: Readonly<Record<string, string>>,
  ) => Effect.Effect<unknown, unknown>
  readonly shows: (field: string, block?: string) => Effect.Effect<FieldView | undefined, unknown>
  readonly type: (values: Readonly<Record<string, string>>) => Effect.Effect<unknown, unknown>
  readonly act: (
    action: CredentialAction,
    state: string,
    block?: string,
  ) => Effect.Effect<unknown, unknown>
  readonly save: (runbook: string) => Effect.Effect<unknown, unknown>
}

const startOf = (shown: FieldView | undefined) =>
  shown?.resolvedValue?._tag === "Shown" ? shown.resolvedValue.value : shown?.unresolved

const withForm = (
  provider: string,
  fields: ReadonlyArray<string>,
  use: (form: Form) => Effect.Effect<void, unknown>,
  linked = "",
): Promise<void> => {
  const config = `variables:\n${fields.join("\n")}\n`
  const page = [
    `<${signInOf(provider)} id="login" title="Sign in" detectCredentials={false} />`,
    `<${FORM} id="form" suggestFrom={["login"]}>\n\`\`\`yaml\n${config}\`\`\`\n</${FORM}>`,
    `<${TEMPLATE} id="files" path="files" suggestFrom="login" />`,
    `<${TEMPLATE} id="inherits" path="files" inputsId="form" suggestFrom="login" />`,
    `<${RUNS} id="make" command="make" outputs={["region"]} />`,
    `<${TEMPLATE} id="linked" path="linked" />`,
  ]
  const folders = {
    files: config,
    linked: `variables:\n  - name: Linked\n    default: "${linked}"\n`,
  }
  return onPage(page, folders, (form) =>
    Effect.andThen(once(form.trusted, "login", "SignedOut"), use(form)),
  )
}

const onPage = (
  page: ReadonlyArray<string>,
  folders: Readonly<Record<string, string>>,
  use: (form: Form & { readonly trusted: TrustedSession }) => Effect.Effect<void, unknown>,
  database = memorySessionDatabase(),
): Promise<void> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const session = yield* openTrusted(RUNBOOK)
        const { client } = session
        const form = { session: session.session, block: blockId("form") }
        const files = yield* FileSystem
        const reloads = yield* RunbookReloads
        yield* use({
          trusted: session,
          save: (runbook) =>
            Effect.andThen(
              files.writeFile(RUNBOOK, runbook),
              reloads.reload(session.session, "read"),
            ),
          run: (block) => client.RunBlock({ ...form, block: blockId(block) }),
          status: (block) =>
            Effect.map(session.view(block), (view) => ("status" in view ? view.status : undefined)),
          typeIn: (block, values) => client.SetValues({ ...form, block: blockId(block), values }),
          asks: (name, query = "", block = "form") =>
            client.Suggest({ ...form, block: blockId(block), field: name, query }),
          shows: (name, block = "form") =>
            Effect.map(session.view(block), (view) =>
              "fields" in view ? view.fields?.find((each) => each.name === name) : undefined,
            ),
          type: (values) => client.SetValues({ ...form, values }),
          act: (action, state, block = "login") =>
            Effect.andThen(
              client.ActOnCredential({ ...form, block: blockId(block), action }),
              once(session, block, state),
            ),
        })
      }),
    ).pipe(
      Effect.provide(
        serveEngine({
          registry,
          appVersion: "0.36.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone" },
        }),
      ),
      Effect.provide(fakeCredentialProviders(fakeScripts)),
      Effect.provide(testSettingsStore()),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(makeTestGitClient()),
      Effect.provide(Layer.merge(makeTestGitHubClient(), makeTestGitLabClient())),
      Effect.provide(testSessionStore({ database })),
      Effect.provide(makeTestSpawner()),
      Effect.provide(
        Layer.succeed(
          FileSystem,
          testFileSystem(
            {
              [RUNBOOK]: page.join("\n\n"),
              ...Object.fromEntries(
                Object.entries(folders).map(([name, text]) => [
                  `/rb/${name}/boilerplate.yml`,
                  text,
                ]),
              ),
            },
            ["/rb", ...Object.keys(folders).map((name) => `/rb/${name}`), "/state"],
          ),
        ),
      ),
    ),
  )

const signInWith = (method: string, fields: Readonly<Record<string, string>> = {}) =>
  ({
    _tag: "SignIn",
    method,
    fields: Object.fromEntries(
      Object.entries(fields).map(([name, value]) => [name, Redacted.make(value)]),
    ),
  }) as const
const choose = (level: string, id: string) => ({ _tag: "ChooseTarget", level, id }) as const

const values = (reply: SuggestReply) =>
  reply._tag === "Items" ? reply.items.map(({ value }) => value) : reply

const awsSso = (act: Form["act"]) =>
  Effect.gen(function* () {
    const start = { ssoStartUrl: "https://fake.awsapps.com/start" }
    yield* act(signInWith("sso", start), "ChoosingTarget")
    yield* act(choose("account", "111111111111"), "ChoosingTarget")
    yield* act(choose("role", "Admin"), "Ready")
  })
const awsKeys = (act: Form["act"]) =>
  act(
    signInWith("credentials", {
      accessKeyId: "AKIAFAKE0001",
      secretAccessKey: "fake-aws-secret-0001",
    }),
    "Ready",
  )
const awsRoleKeys = (act: Form["act"]) =>
  act(
    signInWith("credentials", {
      accessKeyId: "ASIAFAKE0001",
      secretAccessKey: "fake-aws-role-0001",
      sessionToken: "fake-aws-session-0001",
      defaultRegion: "eu-west-1",
    }),
    "Ready",
  )
const awsProfile = (act: Form["act"]) =>
  act(signInWith("profile", { profile: "fake-dev" }), "Ready")
const googleCli = (act: Form["act"]) => act(signInWith("gcloud"), "Ready")
const googleProduction = (act: Form["act"]) =>
  act(
    signInWith("service_account", {
      key: "fake-google-key-0001",
      defaultRegion: "europe-west1",
    }),
    "Ready",
  )
const azureCli = (act: Form["act"]) =>
  Effect.gen(function* () {
    yield* act(signInWith("cli"), "ChoosingTarget")
    yield* act(choose("tenant", CONTOSO), "ChoosingTarget")
    yield* act(choose("subscription", WORKLOAD), "Ready")
  })

describe("what a form suggests from the cloud its sign-in block is signed in to", () => {
  it("suggests AWS's accounts, an account's roles and the regions, in a template's own form too, and nothing in a field that another form fills", () =>
    withForm(
      "aws",
      [
        field("Account", "aws/account"),
        field("Role", "aws/role", ', parent: "{{ .Account }}"'),
        field("Region", "aws/region"),
      ],
      ({ act, asks, type }) =>
        Effect.gen(function* () {
          expect(yield* asks("Account")).toEqual({ _tag: "SignIn", block: blockId("login") })
          yield* awsSso(act)
          expect(yield* asks("Account", "staging")).toEqual({
            _tag: "Items",
            items: [{ value: "222222222222", label: "fake-staging", detail: "222222222222" }],
            more: false,
          })
          yield* type({ Account: "222222222222" })
          expect(values(yield* asks("Role"))).toEqual(["Admin"])
          expect(values(yield* asks("Region", "west"))).toEqual(["eu-west-1", "us-west-2"])
          const hostile = `\u0000\n\u202E\uD800`
          yield* type({ Account: `${"9".repeat(200)}${hostile}` })
          expect(values(yield* asks("Role"))).toEqual([])
          yield* type({ Account: `${"9".repeat(100_000)}${hostile}` })
          expect(yield* asks("Role")).toMatchObject({ _tag: "Unavailable" })
          expect(values(yield* asks("Account", "stag", "files"))).toEqual(["222222222222"])
          expect(yield* asks("Account", "stag", "inherits")).toEqual({ _tag: "NotOffered" })
        }),
    ))

  it("suggests only the account of AWS keys, whose account is fixed, and says why, and that account's regions", () =>
    withForm(
      "aws",
      [field("Account", "aws/account"), field("Region", "aws/region")],
      ({ act, asks }) =>
        Effect.gen(function* () {
          yield* act(
            signInWith("credentials", {
              accessKeyId: "AKIAFAKE0001",
              secretAccessKey: "fake-aws-secret-0001",
            }),
            "Ready",
          )
          expect(yield* asks("Account")).toEqual({
            _tag: "Items",
            items: [
              { value: "111111111111", label: "fake-alias-production", detail: "111111111111" },
            ],
            more: false,
            note: expect.stringContaining("targets are fixed"),
          })
          expect(values(yield* asks("Region", "us-east"))).toEqual(["us-east-1"])
        }),
    ))

  it("suggests Google's projects, regions and a region's zones", () =>
    withForm(
      "google",
      [
        field("Project", "google/project"),
        field("Region", "google/region"),
        field("Zone", "google/zone", ', parent: "{{ .Region }}"'),
        field("Made", "google/zone", ', parent: "{{ .outputs.make.region }}"'),
      ],
      ({ act, asks, type }) =>
        Effect.gen(function* () {
          yield* googleCli(act)
          const projects = values(yield* asks("Project"))
          expect(projects).toEqual(["fake-project-dev", "fake-project-prod"])
          expect(yield* asks("Zone")).toEqual({ _tag: "Waiting", on: ["Region"] })
          expect(yield* asks("Made")).toEqual({ _tag: "Waiting", on: ["make.region"] })
          yield* type({ Region: "us-central1" })
          expect(values(yield* asks("Zone"))).toEqual(["us-central1-a", "us-central1-f"])
          expect(yield* asks("Region", "hostile")).toMatchObject({
            items: [{ detail: "two\nlines" }],
          })
        }),
    ))

  it("suggests Azure's tenants, a tenant's subscriptions and the locations, and says why a tenant that wants another sign-in lists none", () =>
    withForm(
      "azure",
      [
        field("Tenant", "azure/tenant"),
        field("Subscription", "azure/subscription"),
        field("OtherSubscription", "azure/subscription", ', parent: "{{ .Tenant }}"'),
        field("Location", "azure/location"),
      ],
      ({ act, asks, type }) =>
        Effect.gen(function* () {
          yield* azureCli(act)
          expect(values(yield* asks("Tenant"))).toEqual([CONTOSO, FABRIKAM])
          expect(values(yield* asks("Subscription"))).toEqual([MANAGEMENT, WORKLOAD])
          expect(values(yield* asks("Location"))).toEqual(["eastus", "hostile", "westeurope"])
          yield* type({ Tenant: FABRIKAM })
          expect(yield* asks("OtherSubscription")).toEqual({
            _tag: "Unavailable",
            message: "Sign in to Fake Fabrikam to use it: this sign-in holds no account there.",
          })
        }),
    ))

  it("suggests no location for an Azure sign-in with no subscription, and says why", () =>
    withForm("azure", [field("Location", "azure/location")], ({ act, asks }) =>
      Effect.gen(function* () {
        yield* act(signInWith("cli"), "ChoosingTarget")
        yield* act(choose("tenant", CONTOSO), "ChoosingTarget")
        yield* act({ _tag: "ChooseTarget", level: "subscription", id: null }, "Ready")
        expect(yield* asks("Location")).toEqual({
          _tag: "Unavailable",
          message: "The sign-in's Subscription is None, so nothing is listed.",
        })
      }),
    ))

  it("suggests no region or zone for a Google sign-in with no project, and says why", () =>
    withForm(
      "google",
      [field("Region", "google/region"), field("Zone", "google/zone", ', parent: "{{ .Region }}"')],
      ({ act, asks, type }) =>
        Effect.gen(function* () {
          yield* googleCli(act)
          yield* act({ _tag: "ChangeTarget", level: "project" }, "ChoosingTarget")
          yield* act({ _tag: "ChooseTarget", level: "project", id: null }, "Ready")
          yield* type({ Region: "us-central1" })
          for (const name of ["Region", "Zone"])
            expect(yield* asks(name)).toEqual({
              _tag: "Unavailable",
              message: "The sign-in's Project is None, so nothing is listed.",
            })
        }),
    ))

  it.each([
    ["aws", "account", "id", awsSso, "111111111111"],
    ["aws", "account", "name", awsSso, "fake-production"],
    ["aws", "role", "id", awsSso, "Admin"],
    ["aws", "region", "id", awsSso, "us-east-1"],
    [
      "aws",
      "principal",
      "id",
      awsSso,
      "arn:aws:sts::111111111111:assumed-role/AWSReservedSSO_Admin_fake/fake-sso@example.com",
    ],
    ["google", "project", "id", googleCli, "fake-project-dev"],
    ["google", "project", "name", googleCli, "Fake Development"],
    ["google", "region", "id", googleCli, ""],
    ["google", "principal", "id", googleCli, "fake-gcloud@example.com"],
    ["azure", "tenant", "id", azureCli, CONTOSO],
    ["azure", "subscription", "id", azureCli, WORKLOAD],
    ["azure", "tenant", "name", azureCli, "Fake Contoso"],
    ["azure", "subscription", "name", azureCli, "Fake Workload"],
    ["azure", "principal", "id", azureCli, "fake-user@contoso.example"],
    ["google", "region", "id", googleProduction, "europe-west1"],
  ] as const)(
    "starts a field with the %s sign-in's current %s, its %s, once signed in, and empty where it has none",
    (provider, list, value, signIn, current) => {
      const settings = `${value === "id" ? "" : `, value: ${value}`}, prefill: current`
      return withForm(
        provider,
        [field("Started", `${provider}/${list}`, settings)],
        ({ act, shows }) =>
          Effect.gen(function* () {
            expect(startOf(yield* shows("Started"))).toEqual([
              expect.stringContaining("Waits for login"),
            ])
            yield* signIn(act)
            expect(startOf(yield* shows("Started"))).toBe(current)
          }),
      )
    },
  )

  it.each([
    [
      "a user's keys",
      awsKeys,
      ["111111111111", "fake-alias-production", "", "arn:aws:iam::111111111111:user/fake-dev"],
      "us-east-1",
    ],
    [
      "a role's keys",
      awsRoleKeys,
      [
        "111111111111",
        "fake-alias-production",
        "Admin",
        "arn:aws:sts::111111111111:assumed-role/Admin/fake-session",
      ],
      "eu-west-1",
    ],
    [
      "a profile",
      awsProfile,
      ["111111111111", "fake-alias-production", "", "arn:aws:iam::111111111111:user/fake-dev"],
      "us-east-1",
    ],
  ] as const)(
    "starts each field with what %s give, empty for a role they have none of, and holds no template for it",
    (_, signIn, [account, name, role, signer], region) =>
      withForm(
        "aws",
        [
          field("Account", "aws/account", ", prefill: current"),
          field("Name", "aws/account", ", value: name, prefill: current"),
          field("Role", "aws/role", ", prefill: current"),
          field("Signer", "aws/principal", ", prefill: current"),
          field("Region", "aws/region", ", prefill: current"),
        ],
        ({ act, shows, status }) =>
          Effect.gen(function* () {
            yield* signIn(act)
            const starts = yield* Effect.forEach(
              ["Account", "Name", "Role", "Signer", "Region"],
              (each) => Effect.map(shows(each), startOf),
            )
            expect(starts).toEqual([account, name, role, signer, region])
            expect(yield* status("files")).toEqual({ _tag: "Idle" })
          }),
      ),
  )

  it("holds a template until its own field, or the form's it takes, has what the sign-in gives, and never the form", () =>
    withForm(
      "google",
      [
        field("Project", "google/project", ", prefill: current"),
        "  - name: Named\n    type: bool",
        `${field("ProjectName", "google/project", ", prefill: current")}\n    x-show-when: { Named: "true" }`,
      ],
      ({ act, run, shows, status, typeIn }) =>
        Effect.gen(function* () {
          const heldBy = (by: object) => ({ _tag: "Blocked", by: [by] })
          const own = heldBy({ _tag: "EmptyInput", block: "files", input: "Project" })
          const form = heldBy({ _tag: "WaitingFor", block: "form", capability: "values" })
          expect(yield* status("files")).toEqual(own)
          expect(yield* status("linked")).toEqual(
            heldBy({ _tag: "WaitingFor", block: "login", capability: "run" }),
          )
          yield* run("form")
          expect(yield* status("form")).toEqual({ _tag: "Done", outcome: "success" })
          expect(yield* status("inherits")).toEqual(form)
          yield* googleCli(act)
          expect(yield* status("files")).toEqual({ _tag: "Idle" })
          expect(yield* status("inherits")).toEqual({ _tag: "Idle" })
          expect(yield* shows("Project", "inherits")).toMatchObject({
            readOnly: "inherited",
            value: { _tag: "Shown", value: "fake-project-dev" },
          })
          yield* act({ _tag: "SignOut" }, "SignedOut")
          expect(yield* status("files")).toEqual(own)
          expect(yield* status("inherits")).toEqual(form)
          yield* typeIn("files", { Project: "typed" })
          expect(yield* status("files")).toEqual({ _tag: "Idle" })
          expect(yield* status("inherits")).toEqual(form)
          yield* typeIn("form", { Project: "from-form" })
          yield* run("form")
          yield* googleCli(act)
          expect(yield* status("inherits")).toEqual({ _tag: "Idle" })
          expect(yield* shows("Project", "inherits")).toMatchObject({
            value: { _tag: "Shown", value: "from-form" },
          })
        }),
      "{{ .outputs.login.GOOGLE_CLOUD_PROJECT }}",
    ))
})

const random = (seed: number) => {
  let state = seed
  return (below: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fff_ffff
    return Math.floor((state / 0x8000_0000) * below)
  }
}

type Keeps = "all" | "no suggestions"

const ROWS = [
  { list: "aws/account" },
  { list: "aws/role", above: "aws/account" },
  { list: "aws/region" },
  { list: "google/project" },
  { list: "google/region" },
  { list: "google/zone", above: "google/region" },
] as const

const MAKES = ["make", "other"] as const

const madeForm = (pick: (below: number) => number) => {
  const fields = Array.from({ length: 1 + pick(5) }, (_, at) => {
    const row = ROWS[pick(ROWS.length)]!
    const output = `{{ .outputs.${MAKES[pick(2)]}.region }}`
    const kind = pick(8)
    const prefill = pick(2) === 0
    const parent = "above" in row && pick(2) === 0 ? output : undefined
    return { at, row, output, kind, prefill, parent, shownWhen: pick(4) === 0 }
  })
  const order = pick(2) === 0
  return { fields, order, fromFile: pick(2) === 0, readBySignIn: pick(4) }
}
type Made = ReturnType<typeof madeForm>

const configOf = ({ fields }: Made, keeps: Keeps): string => {
  const lines = ["variables:", "  - name: On", "    type: bool"]
  for (const { at, row, output, kind, prefill, parent, shownWhen } of fields) {
    lines.push(`  - name: F${at}`)
    if (shownWhen) lines.push('    x-show-when: { On: "true" }')
    if (kind === 0) {
      lines.push(`    type: enum`, `    options: "${output}"`)
      continue
    }
    if (kind === 1) {
      lines.push(`    default: "${output}"`)
      continue
    }
    if (kind === 2) lines.push(`    description: "${output}"`)
    if (keeps === "no suggestions") continue
    const more = [
      ...(prefill ? ["prefill: current"] : []),
      ...(parent !== undefined ? [`parent: "${parent}"`] : []),
    ]
    lines.push(`    x-suggest: { ${[`from: ${row.list}`, ...more].join(", ")} }`)
  }
  return `${lines.join("\n")}\n`
}

const loadWith = (runbook: Made, keeps: Keeps) => {
  const config = configOf(runbook, keeps)
  const from = keeps === "no suggestions" ? "" : ' suggestFrom={["cloud", "web"]}'
  const reads = runbook.readBySignIn === 0 ? ' inputsId="form"' : ""
  const signIns = [
    `<${signInOf("aws")} id="cloud" title="Sign in"${reads} />`,
    `<${signInOf("google")} id="web" title="Sign in" />`,
  ]
  const form = runbook.fromFile
    ? `<${FORM} id="form" path="files"${from} />`
    : `<${FORM} id="form"${from}>\n\`\`\`yaml\n${config}\`\`\`\n</${FORM}>`
  const page = [
    ...(runbook.order ? signIns : []),
    ...MAKES.map((id) => `<${RUNS} id="${id}" command="make" outputs={["region"]} />`),
    form,
    `<${TEMPLATE} id="files" path="files"${from} />`,
    `<${TEMPLATE} id="inherits" path="files" inputsId="form"${from} />`,
    ...(runbook.order ? [] : signIns),
  ].join("\n\n")
  return Effect.runPromise(
    loadRunbook(RUNBOOK, registry, { appVersion: "0.36.0", homeFolders: [] }).pipe(
      Effect.provide(
        Layer.succeed(
          FileSystem,
          testFileSystem(
            { [RUNBOOK]: page, "/rb/files/boilerplate.yml": config, "/rb/files/a.tf": "" },
            ["/rb", "/rb/files"],
          ),
        ),
      ),
    ),
  )
}

const waitsIn = (loaded: Awaited<ReturnType<typeof loadWith>>) => {
  if (loaded._tag !== "Parsed") throw new Error(JSON.stringify(loaded.errors))
  const { blocks, edges } = loaded.document
  return {
    codes: blocks.flatMap((block) =>
      block._tag === "Misconfigured" ? block.errors.map(({ code }) => `${block.id}: ${code}`) : [],
    ),
    edges: edges
      .map(({ from, to, source, filledIn }) => JSON.stringify([from, to, source, filledIn]))
      .sort(),
  }
}

it.each(Array.from({ length: 60 }, (_, at) => at + 1))(
  "a block waits for the same with the suggestions of its form as without them, and is refused only where a sign-in it starts from reads it (%i)",
  async (seed) => {
    const runbook = madeForm(random(seed * 104_729))
    const all = waitsIn(await loadWith(runbook, "all"))
    const without = waitsIn(await loadWith(runbook, "no suggestions"))
    expect(all.edges).toEqual(without.edges)
    const loops =
      runbook.readBySignIn === 0 &&
      runbook.fields.some(
        ({ kind, prefill, row }) => kind > 1 && prefill && row.list.startsWith("aws/"),
      )
    if (loops) {
      expect(all.codes.length).toBeGreaterThan(0)
      expect(new Set(all.codes.map((code) => code.split(": ")[1]))).toEqual(new Set(["cycle"]))
    } else expect(all.codes).toEqual([])
    expect(without.codes).toEqual([])
  },
)

const withAwsKeys = signInWith("credentials", {
  accessKeyId: "AKIAFAKE0001",
  secretAccessKey: "fake-aws-secret-0001",
})
const signInBlock = (provider: string, id: string, more = "") =>
  `<${signInOf(provider)} id="${id}" title="Sign in" detectCredentials={false} ${more}/>`
const formOf = (id: string, fields: ReadonlyArray<string>, more: string) =>
  `<${FORM} id="${id}" ${more}>\n\`\`\`yaml\nvariables:\n${fields.join("\n")}\n\`\`\`\n</${FORM}>`
const prefilled = ", prefill: current"

describe("a form that suggests, among the runbook's other blocks", () => {
  it("starts what other fields, forms, conditions and scripts read from two sign-ins, and holds each until both are signed in", () =>
    onPage(
      [
        signInBlock("aws", "cloud"),
        signInBlock("google", "gcp"),
        formOf(
          "form",
          [
            field("Account", "aws/account", prefilled),
            field("Project", "google/project", prefilled),
            '  - name: Bucket\n    default: "{{ .Account }}-{{ .Project }}"',
            '  - name: Only\n    default: seen\n    x-show-when: { Account: "111111111111" }',
          ],
          'suggestFrom={["cloud", "gcp"]}',
        ),
        formOf(
          "next",
          ['  - name: Path\n    default: "s3://{{ .inputs.Bucket }}"'],
          'inputsId="form"',
        ),
        `<${TEMPLATE} id="inherits" path="files" inputsId="next" />`,
        `<${RUNS} id="make" command="make" inputsId="form" envFrom={["cloud", "gcp"]} env={{ BUCKET: "{{ .inputs.Bucket }}" }} />`,
      ],
      { files: "variables:\n  - name: Path\n" },
      ({ act, run, shows, status, trusted }) =>
        Effect.gen(function* () {
          const waits = (block: string, capability: string) => ({
            _tag: "WaitingFor",
            block: blockId(block),
            capability,
          })
          yield* once(trusted, "cloud", "SignedOut")
          yield* once(trusted, "gcp", "SignedOut")
          yield* run("form")
          expect(yield* shows("Only")).toBeUndefined()
          expect(yield* status("make")).toEqual({
            _tag: "Blocked",
            by: [waits("form", "values"), waits("cloud", "env"), waits("gcp", "env")],
          })
          yield* act(withAwsKeys, "Ready", "cloud")
          expect(yield* status("make")).toEqual({
            _tag: "Blocked",
            by: [waits("form", "values"), waits("gcp", "env")],
          })
          expect(yield* status("inherits")).toEqual({
            _tag: "Blocked",
            by: [waits("next", "values")],
          })
          yield* act(signInWith("gcloud"), "Ready", "gcp")
          yield* run("next")
          expect(startOf(yield* shows("Only"))).toEqual([])
          expect(startOf(yield* shows("Bucket"))).toBe("111111111111-fake-project-dev")
          for (const block of ["make", "inherits"])
            expect({ block, is: yield* status(block) }).toEqual({ block, is: { _tag: "Idle" } })
          expect(yield* shows("Path", "inherits")).toMatchObject({
            readOnly: "inherited",
            value: { _tag: "Shown", value: "s3://111111111111-fake-project-dev" },
          })
        }),
    ))

  it("gives a second Azure sign-in the tenant the first one is in, once the form it starts is submitted", () =>
    onPage(
      [
        signInBlock("azure", "login"),
        formOf("form", [field("Tenant", "azure/tenant", prefilled)], 'suggestFrom="login"'),
        signInBlock("azure", "second", 'tenantId="{{ .inputs.Tenant }}" inputsId="form" '),
      ],
      {},
      ({ act, asks, run, status, trusted, type }) =>
        Effect.gen(function* () {
          yield* once(trusted, "login", "SignedOut")
          yield* run("form")
          expect(yield* status("second")).toMatchObject({ _tag: "Blocked" })
          yield* azureCli(act)
          expect(yield* status("second")).toEqual({ _tag: "Idle" })
          yield* act(signInWith("cli"), "ChoosingTarget", "second")
          expect(yield* trusted.view("second")).toMatchObject({
            credential: { level: { name: "subscription" }, chosen: { tenant: { id: CONTOSO } } },
          })
          yield* type({ Tenant: "" })
          expect(values(yield* asks("Tenant"))).toEqual([CONTOSO, FABRIKAM])
        }),
    ))

  it("reads the lists and the current item of the sign-in a reload puts in place of another, under the same id", () => {
    const page = (provider: string) => [
      signInBlock(provider, "login"),
      formOf(
        "form",
        [
          field("Region", `${provider}/region`),
          field("Current", `${provider}/principal`, prefilled),
        ],
        'suggestFrom="login"',
      ),
    ]
    return onPage(page("aws"), {}, ({ act, asks, save, trusted }) =>
      Effect.gen(function* () {
        const { client, session } = trusted
        yield* once(trusted, "login", "SignedOut")
        yield* act(withAwsKeys, "Ready")
        expect(values(yield* asks("Region", "us-east"))).toEqual(["us-east-1"])
        yield* save(page("google").join("\n\n"))
        expect(yield* asks("Region")).toEqual({ _tag: "SignIn", block: blockId("login") })
        const { trust } = yield* client.GetSession({ session })
        yield* client.TrustSession({ session, hash: trust.hash })
        yield* once(trusted, "login", "SignedOut")
        yield* googleCli(act)
        expect(values(yield* asks("Region", "us-"))).toEqual(["us-central1", "us-hostile1"])
      }),
    )
  })

  it("saves the link a field starts with, and nothing of a list it was shown", async () => {
    const database = memorySessionDatabase()
    await onPage(
      [
        signInBlock("google", "login"),
        formOf(
          "form",
          [field("Project", "google/project", prefilled), field("Region", "google/region")],
          'suggestFrom="login"',
        ),
      ],
      {},
      ({ act, asks, run, trusted, type }) =>
        Effect.gen(function* () {
          yield* once(trusted, "login", "SignedOut")
          yield* googleCli(act)
          expect(values(yield* asks("Project"))).toContain("fake-project-prod")
          expect(values(yield* asks("Region"))).toContain("europe-west1")
          yield* type({ Region: "us-central1" })
          yield* run("form")
        }),
      database,
    )
    const saved = database
      .events()
      .map(({ kind, payload }) => `${kind} ${Option.getOrThrow(testPlaintext(payload))}`)
    const project = "{{ .outputs.login.GOOGLE_CLOUD_PROJECT }}"
    expect(saved).toContain(
      `values ${JSON.stringify({ values: { Project: project, Region: "us-central1" }, unedited: ["Project"] })}`,
    )
    expect(saved.filter((row) => /fake-project-prod|europe-west1/u.test(row))).toEqual([])
  })
})
