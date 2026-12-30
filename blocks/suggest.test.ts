import { describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"
import { Effect, Layer, Option, Redacted, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { blocksOf } from "@runbooks/blocks-core/registry"
import { fakeCredentialProviders } from "@runbooks/core/credential/fake"
import type { CredentialAction } from "@runbooks/core/credential/lifecycle"
import { loadRunbook } from "@runbooks/core/document/load"
import { RunbookReloads, serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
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
import { eventually } from "@runbooks/core/test-utils/eventually"
import { makeRecordingSpawner, makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import * as fakeScripts from "./fakes.ts"
import * as registry from "./index.ts"
import { CONTOSO, FABRIKAM, MANAGEMENT, WORKLOAD } from "./azure-auth/fake.ts"

const RUNBOOK = "/rb/runbook.mdx"
const CLI = nodePath.resolve(import.meta.dirname, "../packages/cli/src/main.ts")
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

type PartValues = Readonly<
  Record<string, ReadonlyArray<{ readonly key: string; readonly value: string | null }>>
>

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
    parts?: PartValues,
  ) => Effect.Effect<unknown, unknown>
  readonly shows: (field: string, block?: string) => Effect.Effect<FieldView | undefined, unknown>
  readonly type: (values: Readonly<Record<string, string>>) => Effect.Effect<unknown, unknown>
  /** Writes the runbook and its templates again, and reloads it. */
  readonly save: (
    runbook: ReadonlyArray<string>,
    templates?: Readonly<Record<string, string>>,
  ) => Effect.Effect<unknown, unknown>
  readonly agentSees: (block: string) => Effect.Effect<unknown, unknown>
  readonly agentTypes: (parts: PartValues) => Effect.Effect<unknown, unknown>
  readonly act: (
    action: CredentialAction,
    state: string,
    block?: string,
  ) => Effect.Effect<unknown, unknown>
  readonly trusted: TrustedSession
}

const startOf = (shown: FieldView | undefined) =>
  shown?.resolvedValue?._tag === "Shown" ? shown.resolvedValue.value : shown?.unresolved

const withRunbook = (
  runbook: ReadonlyArray<string>,
  templates: Readonly<Record<string, string>>,
  use: (form: Form) => Effect.Effect<void, unknown>,
  { database = memorySessionDatabase(), spawner = makeTestSpawner() } = {},
): Promise<void> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const session = yield* openTrusted(RUNBOOK)
        const { client } = session
        const agent = yield* makeInProcessClient("agent")
        const form = { session: session.session, block: blockId("form") }
        const files = yield* FileSystem
        const reloads = yield* RunbookReloads
        yield* once(session, "login", "SignedOut")
        yield* use({
          trusted: session,
          run: (block) => client.RunBlock({ ...form, block: blockId(block) }),
          status: (block) =>
            Effect.map(session.view(block), (view) => ("status" in view ? view.status : undefined)),
          typeIn: (block, values, parts) =>
            client.SetValues({
              ...form,
              block: blockId(block),
              values,
              ...(parts === undefined ? {} : { parts }),
            }),
          asks: (name, query = "", block = "form") =>
            client.Suggest({ ...form, block: blockId(block), field: name, query }),
          shows: (name, block = "form") =>
            Effect.map(session.view(block), (view) =>
              "fields" in view ? view.fields?.find((each) => each.name === name) : undefined,
            ),
          type: (values) => client.SetValues({ ...form, values }),
          save: (next, changed = {}) =>
            Effect.gen(function* () {
              yield* files.writeFile(RUNBOOK, next.join("\n\n"))
              for (const [folder, text] of Object.entries(changed))
                yield* files.writeFile(`/rb/${folder}/boilerplate.yml`, text)
              return yield* reloads.reload(session.session, "read", "watcher")
            }),
          agentSees: (block) =>
            Effect.map(agent.GetBlock({ ...form, block: blockId(block) }), (view) =>
              "status" in view ? view.status : undefined,
            ),
          agentTypes: (parts) => agent.SetValues({ ...form, values: {}, parts }),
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
      Effect.provide(testSettingsStore({ agentAccess: true })),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(makeTestGitClient()),
      Effect.provide(Layer.merge(makeTestGitHubClient(), makeTestGitLabClient())),
      Effect.provide(testSessionStore({ database })),
      Effect.provide(spawner),
      Effect.provide(
        Layer.succeed(
          FileSystem,
          testFileSystem(
            {
              [RUNBOOK]: runbook.join("\n\n"),
              ...Object.fromEntries(
                Object.entries(templates).map(([folder, text]) => [
                  `/rb/${folder}/boilerplate.yml`,
                  text,
                ]),
              ),
            },
            ["/rb", ...Object.keys(templates).map((folder) => `/rb/${folder}`), "/state"],
          ),
        ),
      ),
    ),
  )

const withForm = (
  provider: string,
  fields: ReadonlyArray<string>,
  use: (form: Form) => Effect.Effect<void, unknown>,
  linked = "",
): Promise<void> => {
  const config = `variables:\n${fields.join("\n")}\n`
  return withRunbook(
    [
      `<${signInOf(provider)} id="login" title="Sign in" detectCredentials={false} />`,
      `<${FORM} id="form" suggestFrom={["login"]}>\n\`\`\`yaml\n${config}\`\`\`\n</${FORM}>`,
      `<${TEMPLATE} id="files" path="files" suggestFrom="login" />`,
      `<${TEMPLATE} id="inherits" path="files" inputsId="form" suggestFrom="login" />`,
      `<${RUNS} id="make" command="make" outputs={["region"]} />`,
      `<${TEMPLATE} id="linked" path="linked" />`,
    ],
    { files: config, linked: `variables:\n  - name: Linked\n    default: "${linked}"\n` },
    use,
  )
}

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
    withRunbook(
      [
        signInBlock("aws", "login"),
        signInBlock("google", "gcp"),
        formOf(
          "form",
          [
            field("Account", "aws/account", prefilled),
            field("Project", "google/project", prefilled),
            '  - name: Bucket\n    default: "{{ .Account }}-{{ .Project }}"',
            '  - name: Only\n    default: seen\n    x-show-when: { Account: "111111111111" }',
          ],
          'suggestFrom={["login", "gcp"]}',
        ),
        formOf(
          "next",
          ['  - name: Path\n    default: "s3://{{ .inputs.Bucket }}"'],
          'inputsId="form"',
        ),
        `<${TEMPLATE} id="inherits" path="files" inputsId="next" />`,
        `<${RUNS} id="make" command="make" inputsId="form" envFrom={["login", "gcp"]} env={{ BUCKET: "{{ .inputs.Bucket }}" }} />`,
      ],
      { files: "variables:\n  - name: Path\n" },
      ({ act, run, shows, status, trusted }) =>
        Effect.gen(function* () {
          const waits = (block: string, capability: string) => ({
            _tag: "WaitingFor",
            block: blockId(block),
            capability,
          })
          yield* once(trusted, "gcp", "SignedOut")
          yield* run("form")
          expect(yield* shows("Only")).toBeUndefined()
          expect(yield* status("make")).toEqual({
            _tag: "Blocked",
            by: [waits("form", "values"), waits("login", "env"), waits("gcp", "env")],
          })
          yield* act(withAwsKeys, "Ready", "login")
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
    withRunbook(
      [
        signInBlock("azure", "login"),
        formOf("form", [field("Tenant", "azure/tenant", prefilled)], 'suggestFrom="login"'),
        signInBlock("azure", "second", 'tenantId="{{ .inputs.Tenant }}" inputsId="form" '),
      ],
      {},
      ({ act, asks, run, status, trusted, type }) =>
        Effect.gen(function* () {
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
    return withRunbook(page("aws"), {}, ({ act, asks, save, trusted }) =>
      Effect.gen(function* () {
        const { client, session } = trusted
        yield* act(withAwsKeys, "Ready")
        expect(values(yield* asks("Region", "us-east"))).toEqual(["us-east-1"])
        yield* save(page("google"))
        expect(yield* asks("Region")).toEqual({ _tag: "SignIn", block: blockId("login") })
        const { trust } = yield* client.GetSession({ session })
        yield* client.TrustSession({ session, hash: trust.hash })
        yield* googleCli(act)
        expect(values(yield* asks("Region", "us-"))).toEqual(["us-central1", "us-hostile1"])
      }),
    )
  })

  it("saves the link a field starts with, and nothing of a list it was shown", async () => {
    const database = memorySessionDatabase()
    await withRunbook(
      [
        signInBlock("google", "login"),
        formOf(
          "form",
          [field("Project", "google/project", prefilled), field("Region", "google/region")],
          'suggestFrom="login"',
        ),
      ],
      {},
      ({ act, asks, run, type }) =>
        Effect.gen(function* () {
          yield* googleCli(act)
          expect(values(yield* asks("Project"))).toContain("fake-project-prod")
          expect(values(yield* asks("Region"))).toContain("europe-west1")
          yield* type({ Region: "us-central1" })
          yield* run("form")
        }),
      { database },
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

type Hidden = Readonly<{
  form?: ReadonlyArray<string>
  own?: ReadonlyArray<string>
  more?: ReadonlyArray<string>
}>

const SHOW = "  - name: Show\n    type: bool"
const UNSHOWN = '\n    x-show-when: { Show: "true" }'
const hiddenProject = `${field("Project", "google/project", ", prefill: current")}${UNSHOWN}`
const reading = (name: string, text: string, more = "") =>
  `  - name: ${name}\n    type: string\n    default: "${text}"${more}`
const yamlOf = (fields: ReadonlyArray<string>) => `variables:\n${fields.join("\n")}\n`

/** A form, a template with its own fields, and two commands, one of which gives an output. */
const withHidden = (
  { form = [SHOW], own = [SHOW], more = [] }: Hidden,
  use: (form: Form) => Effect.Effect<void, unknown>,
): Promise<void> =>
  withRunbook(
    [
      `<${signInOf("google")} id="login" title="Sign in" detectCredentials={false} />`,
      `<${FORM} id="form" suggestFrom={["login"]}>\n\`\`\`yaml\n${yamlOf(form)}\`\`\`\n</${FORM}>`,
      `<${TEMPLATE} id="files" path="files" suggestFrom="login" />`,
      `<${TEMPLATE} id="inherits" path="files" inputsId="form" suggestFrom="login" />`,
      `<${RUNS} id="make" command="make" outputs={["region"]} />`,
      `<${RUNS} id="reads" inputsId="form" command="echo {{ .inputs.Project }}" />`,
      ...more,
    ],
    { files: yamlOf(own) },
    use,
  )

const heldBy = (...by: ReadonlyArray<object>) => ({ _tag: "Blocked", by })
const empty = (block: string, input: string) => ({ _tag: "EmptyInput", block, input })
const waitsFor = (block: string, capability = "run") => ({ _tag: "WaitingFor", block, capability })
const FREE = { _tag: "Idle" }

describe("a field with `prefill: current` that the form doesn't show", () => {
  it("holds nothing where no field reads it, though the block names it", () =>
    withHidden({ form: [SHOW, hiddenProject], own: [SHOW, hiddenProject] }, ({ status, run }) =>
      Effect.gen(function* () {
        yield* run("form")
        for (const block of ["files", "inherits", "reads"])
          expect(yield* status(block)).toEqual(FREE)
      }),
    ))

  it("holds the shown field that reads it, at once or through hidden ones, until it has the value", () =>
    withHidden(
      {
        own: [
          SHOW,
          hiddenProject,
          reading("Middle", "{{ .Project }}", UNSHOWN),
          reading("Bucket", "logs-{{ .Middle }}"),
        ],
      },
      ({ act, agentSees, status, shows, typeIn }) =>
        Effect.gen(function* () {
          const held = heldBy(empty("files", "Bucket"))
          expect(yield* status("files")).toEqual(held)
          expect(yield* agentSees("files")).toEqual(held)
          yield* googleCli(act)
          expect(yield* status("files")).toEqual(FREE)
          expect(startOf(yield* shows("Bucket", "files"))).toBe("logs-fake-project-dev")
          yield* act({ _tag: "SignOut" }, "SignedOut")
          expect(yield* status("files")).toEqual(held)
          yield* typeIn("files", { Bucket: "typed" })
          expect(yield* status("files")).toEqual(FREE)
        }),
    ))

  it("names the shown field in the middle of a chain, and not the one that reads it", () =>
    withHidden(
      {
        own: [
          SHOW,
          hiddenProject,
          reading("Middle", "{{ .Project }}"),
          reading("Bucket", "logs-{{ .Middle }}"),
        ],
      },
      ({ status }) =>
        Effect.gen(function* () {
          expect(yield* status("files")).toEqual(heldBy(empty("files", "Middle")))
        }),
    ))

  it("names only the prefilled field where it is shown", () =>
    withHidden(
      {
        own: [
          field("Project", "google/project", ", prefill: current"),
          reading("Bucket", "logs-{{ .Project }}"),
        ],
      },
      ({ status }) =>
        Effect.gen(function* () {
          expect(yield* status("files")).toEqual(heldBy(empty("files", "Project")))
        }),
    ))

  it("holds a value typed with the field's name in it", () =>
    withHidden(
      { own: [SHOW, hiddenProject, "  - name: Bucket\n    default: plain"] },
      ({ status, typeIn }) =>
        Effect.gen(function* () {
          expect(yield* status("files")).toEqual(FREE)
          yield* typeIn("files", { Bucket: "x-{{ .Project }}" })
          expect(yield* status("files")).toEqual(heldBy(empty("files", "Bucket")))
        }),
    ))

  it("holds a field of another form that reads it", () =>
    withHidden(
      {
        form: [SHOW, hiddenProject],
        own: [reading("Bucket", "logs-{{ .Project }}")],
        more: [
          `<${FORM} id="mid" inputsId="form">\n\`\`\`yaml\n${yamlOf([reading("Name", "x-{{ .inputs.Project }}")])}\`\`\`\n</${FORM}>`,
          `<${RUNS} id="last" inputsId="mid" command="echo {{ .inputs.Name }}" />`,
        ],
      },
      ({ act, status, run }) =>
        Effect.gen(function* () {
          yield* run("form")
          expect(yield* status("inherits")).toEqual(heldBy(empty("inherits", "Bucket")))
          expect(yield* status("last")).toEqual(heldBy(waitsFor("mid", "values")))
          yield* googleCli(act)
          yield* run("mid")
          expect(yield* status("inherits")).toEqual(FREE)
          expect(yield* status("last")).toEqual(FREE)
        }),
    ))

  it("names the sign-in where the forms between are further down the page than the block that reads them", () => {
    const locked = "\n    x-locked: true"
    return withRunbook(
      [
        `<${RUNS} id="reads" inputsId="middle" command="echo {{ .inputs.Name }}" />`,
        formOf("middle", [reading("Name", "x-{{ .inputs.Project }}", locked)], 'inputsId="low"'),
        formOf("low", [SHOW, hiddenProject], 'suggestFrom="login"'),
        signInBlock("google", "login"),
      ],
      {},
      ({ act, run, status }) =>
        Effect.gen(function* () {
          for (const form of ["low", "middle"]) yield* run(form)
          const held = heldBy(waitsFor("middle", "values"), waitsFor("login"))
          expect(yield* status("reads")).toEqual(held)
          yield* googleCli(act)
          expect(yield* status("reads")).toEqual(FREE)
        }),
    )
  })

  it("names the sign-in for a locked field two forms away from the prefilled one", () =>
    withHidden(
      {
        form: [SHOW, hiddenProject],
        more: [
          `<${FORM} id="mid" inputsId="form">\n\`\`\`yaml\n${yamlOf([reading("Name", "x-{{ .inputs.Project }}", "\n    x-locked: true")])}\`\`\`\n</${FORM}>`,
          `<${RUNS} id="last" inputsId="mid" command="echo {{ .inputs.Name }}" />`,
        ],
      },
      ({ status, run }) =>
        Effect.gen(function* () {
          yield* run("form")
          yield* run("mid")
          expect(yield* status("last")).toEqual(
            heldBy(waitsFor("mid", "values"), waitsFor("login")),
          )
        }),
    ))

  it("gives both reasons to a field that reads it and an output, each once", () =>
    withHidden(
      {
        own: [
          SHOW,
          hiddenProject,
          reading("Bucket", `{{ .Project }}-{{ .outputs.aws.AWS_REGION }}`),
        ],
        more: [`<${signInOf("aws")} id="aws" title="AWS" detectCredentials={false} />`],
      },
      ({ act, status }) =>
        Effect.gen(function* () {
          const aws = waitsFor("aws")
          expect(yield* status("files")).toEqual(heldBy(aws, empty("files", "Bucket")))
          yield* googleCli(act)
          expect(yield* status("files")).toEqual(heldBy(aws))
          yield* awsSso((action, state) => act(action, state, "aws"))
          expect(yield* status("files")).toEqual(FREE)
        }),
    ))

  it("leaves a hidden field that reads it and an output to wait for the output alone", () => {
    const fields = [
      SHOW,
      hiddenProject,
      reading("Middle", "{{ .Project }}-{{ .outputs.aws.AWS_REGION }}", UNSHOWN),
    ]
    return withHidden(
      {
        form: fields,
        own: fields,
        more: [`<${signInOf("aws")} id="aws" title="AWS" detectCredentials={false} />`],
      },
      ({ status, run }) =>
        Effect.gen(function* () {
          yield* run("form")
          expect(yield* status("files")).toEqual(heldBy(waitsFor("aws")))
          expect(yield* status("reads")).toEqual(heldBy(waitsFor("form", "values")))
        }),
    )
  })

  it("leaves a hidden default that reads an output to hold its readers", () =>
    withHidden(
      { form: [SHOW, reading("Project", "{{ .outputs.make.region }}", UNSHOWN)] },
      ({ status, run }) =>
        Effect.gen(function* () {
          yield* run("form")
          expect(yield* status("reads")).toEqual(heldBy(waitsFor("form", "values")))
        }),
    ))

  const UNDECIDED = [
    SHOW,
    hiddenProject,
    reading("Extra", "on", "\n    x-show-when: { Project: fake-project-dev }"),
    reading("More", "on", "\n    x-show-when: { Extra: 'on' }"),
  ]

  it("holds, and names the sign-in, where `x-show-when` reads it", () =>
    withHidden({ form: UNDECIDED, own: UNDECIDED }, ({ act, status, run, shows }) =>
      Effect.gen(function* () {
        const login = waitsFor("login")
        yield* run("form")
        expect(yield* status("files")).toEqual(heldBy(login))
        expect(yield* status("inherits")).toEqual(heldBy(waitsFor("form", "values"), login))
        expect(yield* status("reads")).toEqual(heldBy(waitsFor("form", "values"), login))
        yield* googleCli(act)
        for (const block of ["files", "inherits", "reads"])
          expect(yield* status(block)).toEqual(FREE)
        expect(yield* shows("More", "files")).toBeDefined()
      }),
    ))

  it("holds nothing where another condition of the `x-show-when` is false", () => {
    const fields = [
      SHOW,
      hiddenProject,
      reading("Extra", "on", '\n    x-show-when: { Project: fake-project-dev, Show: "true" }'),
    ]
    return withHidden({ form: fields, own: fields }, ({ status, run }) =>
      Effect.gen(function* () {
        yield* run("form")
        for (const block of ["files", "inherits", "reads"])
          expect(yield* status(block)).toEqual(FREE)
      }),
    )
  })

  it("names the sign-in, and not the field, where nobody can type in it", () => {
    const fields = [
      `${field("Project", "google/project", ", prefill: current")}\n    x-hidden: true`,
    ]
    return withHidden({ form: fields, own: fields }, ({ act, status, run }) =>
      Effect.gen(function* () {
        const login = waitsFor("login")
        yield* run("form")
        expect(yield* status("files")).toEqual(heldBy(login))
        expect(yield* status("reads")).toEqual(heldBy(waitsFor("form", "values"), login))
        yield* googleCli(act)
        expect(yield* status("files")).toEqual(FREE)
        expect(yield* status("reads")).toEqual(FREE)
      }),
    )
  })

  it("names the sign-in for a locked field that reads it", () =>
    withHidden(
      {
        own: [SHOW, hiddenProject, reading("Bucket", "{{ .Project }}", "\n    x-locked: true")],
      },
      ({ status }) =>
        Effect.gen(function* () {
          expect(yield* status("files")).toEqual(heldBy(waitsFor("login")))
        }),
    ))

  it("holds for the other cloud's field only while that cloud is chosen and submitted", () => {
    const form = [
      "  - name: Cloud\n    type: enum\n    options: [aws, google]\n    default: aws",
      `${field("Project", "aws/account", ", prefill: current")}\n    x-show-when: { Cloud: aws }`,
      `${field("Other", "google/project", ", prefill: current")}\n    x-show-when: { Cloud: google }`,
    ]
    return withRunbook(
      [
        `<${signInOf("google")} id="login" title="Sign in" detectCredentials={false} />`,
        `<${signInOf("aws")} id="aws" title="AWS" detectCredentials={false} />`,
        `<${FORM} id="form" suggestFrom={["aws", "login"]}>\n\`\`\`yaml\n${yamlOf(form)}\`\`\`\n</${FORM}>`,
        `<${RUNS} id="reads" inputsId="form" command="echo {{ .inputs.Project }}" />`,
      ],
      {},
      ({ status, run, type }) =>
        Effect.gen(function* () {
          yield* type({ Project: "123" })
          yield* run("form")
          expect(yield* status("reads")).toEqual(FREE)
          yield* type({ Cloud: "google" })
          yield* run("form")
          expect(yield* status("reads")).toEqual(heldBy(waitsFor("form", "values")))
          yield* type({ Cloud: "aws" })
          yield* run("form")
          expect(yield* status("reads")).toEqual(FREE)
        }),
    )
  })
})

describe("`runbooks test` and a hidden field with `prefill: current`", () => {
  it("leaves a block that reads it through a shown field blocked, and names the field", () => {
    const runbook = nodeFs.mkdtempSync(`${nodeFs.realpathSync(os.tmpdir())}/runbooks-prefill-`)
    const files = {
      "runbook.mdx": `<${signInOf("google")} id="login" title="Sign in" detectCredentials={false} />\n\n<${TEMPLATE} id="files" path="files" suggestFrom="login" />\n`,
      "files/boilerplate.yml": yamlOf([SHOW, hiddenProject, reading("Bucket", "{{ .Project }}")]),
      "files/out.txt": "{{ .Bucket }}",
      "runbook_test.yml": `version: 1\nsettings:\n  use_temp_working_dir: true\ntests:\n  - name: unsigned\n    steps:\n      - block: login\n        expect: skip\n      - block: files\n        expect: success\n`,
    }
    nodeFs.mkdirSync(`${runbook}/files`)
    for (const [file, text] of Object.entries(files))
      nodeFs.writeFileSync(`${runbook}/${file}`, text)
    const ran = spawnSync(
      "/bin/bash",
      [
        "-c",
        'exec env -i PATH="$PATH" HOME="$1" RUNBOOKS_FAKE_CREDENTIALS=1 bun "$2" test "$1"',
        "-",
        runbook,
        CLI,
      ],
      { encoding: "utf8", timeout: 60_000 },
    )
    nodeFs.rmSync(runbook, { recursive: true, force: true })
    expect(ran.stdout + ran.stderr).toContain(
      "got blocked: Waiting for a value for Bucket in files",
    )
    expect(ran.status).toBe(1)
  })
})

const PREFILL = ", prefill: current"
const AWS_ACCOUNT = field("Account", "aws/account", PREFILL)
const BUCKET = reading("Bucket", "logs")

interface Page {
  readonly provider?: string
  readonly signIn?: string
  readonly fields?: ReadonlyArray<string>
  readonly more?: ReadonlyArray<string>
}

const pageOf = ({
  provider = "aws",
  signIn = "login",
  fields = [AWS_ACCOUNT, BUCKET],
  more = [],
}: Page = {}) => [
  `<${signInOf(provider)} id="${signIn}" title="Sign in" detectCredentials={false} />`,
  `<${FORM} id="form" suggestFrom={["${signIn}"]}>\n\`\`\`yaml\n${yamlOf(fields)}\`\`\`\n</${FORM}>`,
  `<${RUNS} id="reads" inputsId="form" command="echo {{ .inputs.Account }}" />`,
  `<${TEMPLATE} id="files" path="files" suggestFrom="${signIn}" />`,
  ...more,
]

const heldIn = (shown: FieldView | undefined) => {
  const held = shown?.resolvedValue ?? shown?.value
  return held?._tag === "Shown" ? held.value : held?._tag
}
const linkTo = (signIn: string) => `{{ .outputs.${signIn}.AWS_ACCOUNT_ID }}`

const enteredIn = (shown: FieldView | undefined) =>
  JSON.stringify(shown?.parts ?? []).includes('"Entered"')

describe("a field with `prefill: current`, after a Reload", () => {
  const onPage = (before: Page, use: (form: Form) => Effect.Effect<void, unknown>, own = [SHOW]) =>
    withRunbook(pageOf(before), { files: yamlOf(own) }, use)

  it.each([
    ["aws", "google", undefined],
    ["google", "aws", "111111111111"],
  ])("starts as a fresh session does, the sign-in changed from %s to %s", (before, after, value) =>
    onPage({ provider: before }, ({ act, run, save, shows, status }) =>
      Effect.gen(function* () {
        const signIn = (provider: string) => (provider === "aws" ? awsSso : googleCli)(act)
        yield* signIn(before)
        yield* run("form")
        yield* save(pageOf({ provider: after }))
        expect(yield* status("form")).toEqual(FREE)
        yield* signIn(after)
        expect(heldIn(yield* shows("Account"))).toBe(value)
        expect((yield* shows("Account"))?.unresolved).toEqual([])
      }),
    ),
  )

  it("takes the new link where nobody edited it, and waits for the sign-in that is there", () =>
    onPage({}, ({ act, run, save, shows, status, typeIn }) =>
      Effect.gen(function* () {
        yield* awsSso(act)
        yield* run("form")
        yield* typeIn("form", { Bucket: "mine" })
        yield* run("form")
        yield* save(pageOf({ signIn: "cloud" }))
        expect((yield* shows("Account"))?.value).toEqual({ _tag: "Shown", value: linkTo("cloud") })
        expect(heldIn(yield* shows("Bucket"))).toBe("mine")
        expect(yield* status("form")).toEqual(FREE)
        expect(yield* status("reads")).toEqual(heldBy(waitsFor("form", "values")))
        yield* awsSso((action, state) => act(action, state, "cloud"))
        expect(yield* status("reads")).toEqual(heldBy({ _tag: "Unsubmitted", block: "form" }))
        yield* run("form")
        expect(yield* status("reads")).toEqual(FREE)
      }),
    ))

  it.each(["typed", ""])("keeps what a person entered: %j", (entered) =>
    onPage({}, ({ act, save, shows, typeIn }) =>
      Effect.gen(function* () {
        yield* awsSso(act)
        yield* typeIn("form", { Account: entered })
        yield* save(pageOf({ signIn: "cloud" }))
        expect(heldIn(yield* shows("Account"))).toBe(entered)
      }),
    ),
  )

  it("takes the new link where a person set it back to its default", () =>
    onPage({}, ({ act, save, shows, typeIn }) =>
      Effect.gen(function* () {
        yield* awsSso(act)
        yield* typeIn("form", { Account: "typed" })
        yield* typeIn("form", { Account: linkTo("login") })
        yield* save(pageOf({ signIn: "cloud" }))
        expect((yield* shows("Account"))?.value).toEqual({ _tag: "Shown", value: linkTo("cloud") })
      }),
    ))

  it.each([
    ["no default", field("Account", "aws/account"), undefined],
    ["a default", `${field("Account", "aws/account")}\n    default: "given"`, "given"],
  ])("comes and goes with the runbook, on a field that otherwise has %s", (_, plain, start) =>
    onPage({ fields: [plain] }, ({ act, save, shows }) =>
      Effect.gen(function* () {
        yield* awsSso(act)
        yield* save(pageOf({ fields: [AWS_ACCOUNT] }))
        expect(heldIn(yield* shows("Account"))).toBe("111111111111")
        yield* save(pageOf({ fields: [plain] }))
        expect(heldIn(yield* shows("Account"))).toBe(start)
      }),
    ),
  )

  const PART = { Account: [{ key: "outputs.login.AWS_ACCOUNT_ID", value: "part" }] }
  it("keeps a part entered in a link that is gone as the field's own value", () =>
    onPage({}, ({ save, shows, typeIn }) =>
      Effect.gen(function* () {
        yield* typeIn("form", {}, PART)
        expect(enteredIn(yield* shows("Account"))).toBe(true)
        yield* save(pageOf({ signIn: "cloud" }))
        const account = yield* shows("Account")
        expect(account?.value).toEqual({ _tag: "Shown", value: "part" })
        expect(enteredIn(account)).toBe(false)
      }),
    ))

  it("keeps a part of a link that is still there", () =>
    onPage(
      {},
      ({ save, shows, typeIn }) =>
        Effect.gen(function* () {
          yield* typeIn("files", {}, PART)
          yield* save(pageOf(), { files: yamlOf([AWS_ACCOUNT, BUCKET]) })
          expect(enteredIn(yield* shows("Account", "files"))).toBe(true)
        }),
      [AWS_ACCOUNT],
    ))

  it("keeps the form and its submit where the Reload changes something else", () =>
    onPage({}, ({ act, run, save, status }) =>
      Effect.gen(function* () {
        yield* awsSso(act)
        yield* run("form")
        yield* save(pageOf({ more: ["Another paragraph."] }))
        expect(yield* status("form")).toEqual({ _tag: "Done", outcome: "success" })
      }),
    ))

  it("does so in a template's own form, the sign-in alone changed", () =>
    onPage(
      {},
      ({ act, save, shows }) =>
        Effect.gen(function* () {
          yield* awsSso(act)
          yield* save(pageOf({ signIn: "cloud" }))
          expect((yield* shows("Account", "files"))?.value).toEqual({
            _tag: "Shown",
            value: linkTo("cloud"),
          })
        }),
      [AWS_ACCOUNT],
    ))

  it("does so in a template's own form, its boilerplate.yml alone changed", () =>
    onPage(
      {},
      ({ act, save, shows }) =>
        Effect.gen(function* () {
          yield* awsSso(act)
          yield* save(pageOf(), { files: yamlOf([field("Account", "aws/account")]) })
          expect(heldIn(yield* shows("Account", "files"))).toBeUndefined()
        }),
      [AWS_ACCOUNT],
    ))
})

describe("what a person entered in a prefilled field, after a Reload", () => {
  const STEP = `<${RUNS} id="step" inputsId="form" command="make" env={{ V: "{{ .inputs.Account }}" }} />`
  const entering = (value: string) => ({
    Account: [{ key: "outputs.login.AWS_ACCOUNT_ID", value }],
  })
  const renamed = { signIn: "cloud", more: [STEP] }

  const onPage = (
    use: (form: Form, spawned: () => unknown) => Effect.Effect<void, unknown>,
    fields: ReadonlyArray<string> = [AWS_ACCOUNT, BUCKET],
  ) => {
    const spawner = makeRecordingSpawner(() => ({ lines: [], exitCode: 0 }), {
      answersGitVersion: true,
    })
    return withRunbook(
      pageOf({ fields, more: [STEP] }),
      { files: yamlOf(fields) },
      (form) => use(form, () => spawner.calls.at(-1)?.env?.["V"]),
      { spawner: spawner.layer },
    )
  }

  const ran = (run: Form["run"], status: Form["status"], block = "step") =>
    Effect.gen(function* () {
      yield* run(block)
      const done = JSON.stringify({ _tag: "Done", outcome: "success" })
      yield* eventually(status(block), (now) => JSON.stringify(now) === done)
    })

  it.each([
    ["signed in", "form"],
    ["signed in", "files"],
    ["signed out", "form"],
    ["signed out", "files"],
  ])("keeps a part of a renamed sign-in's link, %s, entered in %s", (signed, block) =>
    onPage(({ act, run, save, shows, status, typeIn }, spawned) =>
      Effect.gen(function* () {
        if (signed === "signed in") yield* awsSso(act)
        yield* typeIn(block, {}, entering("999999999999"))
        if (block === "form") yield* run("form")
        yield* save(pageOf(renamed))
        expect(heldIn(yield* shows("Account", block))).toBe("999999999999")
        expect(enteredIn(yield* shows("Account", block))).toBe(false)
        if (block === "files") return expect(yield* status("files")).toEqual(FREE)
        expect(yield* status("form")).toEqual({ _tag: "Done", outcome: "success" })
        expect(yield* status("step")).toEqual(FREE)
        yield* ran(run, status)
        expect(spawned()).toBe("999999999999")
      }),
    ),
  )

  const GOOGLE_ACCOUNT = field("Account", "google/project", PREFILL)

  it("fills a sign-in block from the form as submitted, with the new link where it held the old", () => {
    const PINNED = `<${signInOf("aws")} id="pinned" title="Pinned" inputsId="form" accountId="{{ .inputs.Account }}" detectCredentials={false} />`
    return onPage(({ act, run, save, status, type }) =>
      Effect.gen(function* () {
        yield* awsSso(act)
        yield* run("form")
        yield* type({ Account: "999999999999" })
        yield* save(pageOf({ signIn: "cloud", more: [PINNED] }))
        yield* awsSso((action, state) => act(action, state, "cloud"))
        expect(yield* status("pinned")).toEqual(FREE)
      }),
    )
  })

  it.each([
    ["the sign-in becomes another cloud's", { provider: "google", fields: [GOOGLE_ACCOUNT] }],
    ["`prefill` is taken out", { fields: [field("Account", "aws/account")] }],
    [
      "the field becomes sensitive as the sign-in is renamed",
      {
        signIn: "cloud",
        fields: [
          "  - name: Account\n    type: string\n    sensitive: true",
          BUCKET,
          field("Region", "aws/region"),
        ],
      },
    ],
  ])("keeps a part as the value the step reads where %s", (_, after) =>
    onPage(
      ({ run, save, status, typeIn }, spawned) =>
        Effect.gen(function* () {
          yield* typeIn("form", {}, entering("999999999999"))
          yield* run("form")
          yield* save(pageOf({ ...after, more: [STEP] }))
          yield* run("form")
          yield* ran(run, status)
          expect(spawned()).toBe("999999999999")
        }),
      [AWS_ACCOUNT],
    ),
  )

  it("keeps a part a part where the link is the same, and taking it out brings the link back", () =>
    onPage(({ save, shows, typeIn }) =>
      Effect.gen(function* () {
        yield* typeIn("form", {}, entering("999999999999"))
        yield* save(pageOf({ fields: [AWS_ACCOUNT, BUCKET, SHOW], more: [STEP] }))
        expect(enteredIn(yield* shows("Account"))).toBe(true)
        yield* typeIn(
          "form",
          {},
          { Account: [{ key: "outputs.login.AWS_ACCOUNT_ID", value: null }] },
        )
        const account = yield* shows("Account")
        expect(account?.value).toEqual({ _tag: "Shown", value: linkTo("login") })
        expect(enteredIn(account)).toBe(false)
      }),
    ))

  it("follows the runbook again once the value is set to the new link", () =>
    onPage(({ save, shows, typeIn }) =>
      Effect.gen(function* () {
        yield* typeIn("form", {}, entering("999999999999"))
        yield* save(pageOf(renamed))
        yield* typeIn("form", { Account: linkTo("cloud") })
        yield* save(pageOf({ signIn: "third", more: [STEP] }))
        expect((yield* shows("Account"))?.value).toEqual({ _tag: "Shown", value: linkTo("third") })
      }),
    ))

  const OTHER = field("Other", "aws/account", PREFILL)

  it("starts the form over for a field left alone beside it, which follows", () =>
    onPage(
      ({ run, save, shows, status, typeIn }) =>
        Effect.gen(function* () {
          yield* typeIn("form", { Other: "1" })
          yield* typeIn("form", { Other: linkTo("login") })
          yield* typeIn("form", {}, entering("999999999999"))
          yield* run("form")
          yield* save(pageOf({ signIn: "cloud", fields: [AWS_ACCOUNT, OTHER], more: [STEP] }))
          expect(heldIn(yield* shows("Account"))).toBe("999999999999")
          expect((yield* shows("Other"))?.value).toEqual({
            _tag: "Shown",
            value: linkTo("cloud"),
          })
          expect(yield* status("form")).toEqual(FREE)
        }),
      [AWS_ACCOUNT, OTHER],
    ))

  it("keeps a part that an agent entered", () =>
    onPage(({ agentTypes, save, shows }) =>
      Effect.gen(function* () {
        yield* agentTypes(entering("999999999999"))
        const { reviewed } = (yield* shows("Account"))!
        expect(reviewed).toBe(true)
        yield* save(pageOf(renamed))
        expect(heldIn(yield* shows("Account"))).toBe("999999999999")
        expect((yield* shows("Account"))?.reviewed).toBe(reviewed)
      }),
    ))

  it("keeps a value typed over the whole link, and the submit", () =>
    onPage(({ run, save, shows, status, typeIn }) =>
      Effect.gen(function* () {
        yield* typeIn("form", { Account: "9" })
        yield* typeIn("form", { Account: "999999999999" })
        yield* run("form")
        yield* save(pageOf(renamed))
        expect(heldIn(yield* shows("Account"))).toBe("999999999999")
        expect(yield* status("form")).toEqual({ _tag: "Done", outcome: "success" })
      }),
    ))

  const RENAMED = { signIn: "cloud" }
  const ANOTHERS = { provider: "google", fields: [GOOGLE_ACCOUNT, BUCKET] }
  const TAKEN_OUT = { signIn: "cloud", fields: [field("Account", "aws/account"), BUCKET] }

  it.each(
    ["{{ .inputs.Bucket }}", "a-{{ .outputs.login.AWS_ACCOUNT_ID }}-{{ .inputs.Bucket }}"].flatMap(
      (text) => [
        ["renamed", text, RENAMED] as const,
        ["another cloud's", text, ANOTHERS] as const,
        ["renamed as `prefill` is taken out", text, TAKEN_OUT] as const,
      ],
    ),
  )("keeps a part as text that nothing renders, the sign-in %s: %s", (_, text, after) =>
    onPage(({ run, save, shows, status, typeIn }, spawned) =>
      Effect.gen(function* () {
        yield* typeIn("form", {}, entering(text))
        yield* typeIn("files", {}, entering(text))
        yield* run("form")
        yield* save(pageOf({ ...after, more: [STEP] }))
        for (const block of ["form", "files"])
          expect(heldIn(yield* shows("Account", block))).toBe(text)
        expect(yield* status("files")).toEqual(FREE)
        yield* run("form")
        yield* ran(run, status)
        expect(spawned()).toBe(text)
      }),
    ),
  )

  it("lists from the sign-in that `suggestFrom` names now, and keeps the submit", () => {
    const signIn = (provider: string, id: string) =>
      `<${signInOf(provider)} id="${id}" title="${id}" detectCredentials={false} />`
    const form = (from: string) => [
      signIn("aws", "login"),
      signIn("aws", "second"),
      `<${FORM} id="form" suggestFrom={["${from}"]}>\n\`\`\`yaml\n${yamlOf([field("Account", "aws/account")])}\`\`\`\n</${FORM}>`,
    ]
    return withRunbook(form("login"), {}, ({ act, asks, run, save, status, type }) =>
      Effect.gen(function* () {
        yield* awsSso(act)
        yield* type({ Account: "111111111111" })
        yield* run("form")
        expect((yield* asks("Account"))._tag).toBe("Items")
        yield* save(form("second"))
        expect(yield* status("form")).toEqual({ _tag: "Done", outcome: "success" })
        expect(yield* asks("Account")).toEqual({ _tag: "SignIn", block: blockId("second") })
        yield* awsSso((action, state) => act(action, state, "second"))
        expect((yield* asks("Account"))._tag).toBe("Items")
      }),
    )
  })
})
