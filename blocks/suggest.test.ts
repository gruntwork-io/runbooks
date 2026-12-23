import { describe, expect, it } from "bun:test"
import { Effect, Layer, Redacted, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { blocksOf } from "@runbooks/blocks-core/registry"
import { fakeCredentialProviders } from "@runbooks/core/credential/fake"
import type { CredentialAction } from "@runbooks/core/credential/lifecycle"
import { serveEngine } from "@runbooks/core/handlers"
import type { FieldView, SuggestReply } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { once, openTrusted } from "@runbooks/core/test-utils/credentialSession"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import {
  makeTestBoilerplate,
  makeTestGitClient,
  makeTestGitHubClient,
  makeTestGitLabClient,
} from "@runbooks/core/test-utils/TestLayer"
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
  readonly act: (action: CredentialAction, state: string) => Effect.Effect<unknown, unknown>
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
  const runbook = [
    `<${signInOf(provider)} id="login" title="Sign in" detectCredentials={false} />`,
    `<${FORM} id="form" suggestFrom={["login"]}>\n\`\`\`yaml\n${config}\`\`\`\n</${FORM}>`,
    `<${TEMPLATE} id="files" path="files" suggestFrom="login" />`,
    `<${TEMPLATE} id="inherits" path="files" inputsId="form" suggestFrom="login" />`,
    `<${RUNS} id="make" command="make" outputs={["region"]} />`,
    `<${TEMPLATE} id="linked" path="linked" />`,
  ].join("\n\n")
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const session = yield* openTrusted(RUNBOOK)
        const { client } = session
        const form = { session: session.session, block: blockId("form") }
        yield* once(session, "login", "SignedOut")
        yield* use({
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
          act: (action, state) =>
            Effect.andThen(
              client.ActOnCredential({ ...form, block: blockId("login"), action }),
              once(session, "login", state),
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
      Effect.provide(testSessionStore()),
      Effect.provide(makeTestSpawner()),
      Effect.provide(
        Layer.succeed(
          FileSystem,
          testFileSystem(
            {
              [RUNBOOK]: runbook,
              "/rb/files/boilerplate.yml": config,
              "/rb/linked/boilerplate.yml": `variables:\n  - name: Linked\n    default: "${linked}"\n`,
            },
            ["/rb", "/rb/files", "/rb/linked", "/state"],
          ),
        ),
      ),
    ),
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
const googleCli = (act: Form["act"]) => act(signInWith("gcloud"), "Ready")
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
