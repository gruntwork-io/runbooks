import { describe, expect, it } from "bun:test"
import { Effect, Layer, Redacted, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { blocksOf } from "@runbooks/blocks-core/registry"
import { fakeCredentialProviders } from "@runbooks/core/credential/fake"
import type { CredentialAction } from "@runbooks/core/credential/lifecycle"
import { serveEngine } from "@runbooks/core/handlers"
import type { SuggestReply } from "@runbooks/core/protocol"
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
  readonly type: (values: Readonly<Record<string, string>>) => Effect.Effect<unknown, unknown>
  readonly act: (action: CredentialAction, state: string) => Effect.Effect<unknown, unknown>
}

const withForm = (
  provider: string,
  fields: ReadonlyArray<string>,
  use: (form: Form) => Effect.Effect<void, unknown>,
): Promise<void> => {
  const config = `variables:\n${fields.join("\n")}\n`
  const runbook = [
    `<${signInOf(provider)} id="login" title="Sign in" detectCredentials={false} />`,
    `<${FORM} id="form" suggestFrom={["login"]}>\n\`\`\`yaml\n${config}\`\`\`\n</${FORM}>`,
    `<${TEMPLATE} id="files" path="files" suggestFrom="login" />`,
    `<${TEMPLATE} id="inherits" path="files" inputsId="form" suggestFrom="login" />`,
    `<${RUNS} id="make" command="make" outputs={["region"]} />`,
  ].join("\n\n")
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const session = yield* openTrusted(RUNBOOK)
        const { client } = session
        const form = { session: session.session, block: blockId("form") }
        yield* once(session, "login", "SignedOut")
        yield* use({
          asks: (name, query = "", block = "form") =>
            client.Suggest({ ...form, block: blockId(block), field: name, query }),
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
          testFileSystem({ [RUNBOOK]: runbook, "/rb/files/boilerplate.yml": config }, [
            "/rb",
            "/rb/files",
            "/state",
          ]),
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
          yield* type({ Account: `${"9".repeat(100_000)}\u0000\n\u202E\uD800` })
          expect(values(yield* asks("Role"))).toEqual([])
          expect(values(yield* asks("Account", "stag", "files"))).toEqual(["222222222222"])
          expect(yield* asks("Account", "stag", "inherits")).toEqual({ _tag: "NotOffered" })
        }),
    ))

  it("suggests only the account of AWS keys, whose account is fixed, and says why", () =>
    withForm("aws", [field("Account", "aws/account")], ({ act, asks }) =>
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
})
