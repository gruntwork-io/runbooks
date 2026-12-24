import { describe, expect, it } from "bun:test"
import { Effect, Fiber, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { BlockId } from "@runbooks/blocks-core/contract"
import { blocksOf } from "@runbooks/blocks-core/registry"
import { fakeCredentialProviders } from "@runbooks/core/credential/fake"
import { withInProcess } from "@runbooks/core/credential/inProcess"
import { type Constraints, CredentialProviders } from "@runbooks/core/credential/provider"
import { type CredentialAction } from "@runbooks/core/credential/lifecycle"
import { serveEngine } from "@runbooks/core/handlers"
import { type BlockView, SubmitName } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { openTrusted } from "@runbooks/core/test-utils/credentialSession"
import { heldRenders } from "@runbooks/core/test-utils/heldRenders"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import {
  makeTestGitClient,
  makeTestGitHubClient,
  makeTestGitLabClient,
} from "@runbooks/core/test-utils/TestLayer"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asCredential } from "@runbooks/core/test-utils/views"
import * as fakes from "./fakes.ts"
import * as inProcess from "./inProcess.ts"
import * as registry from "./index.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)
const NAMED = SubmitName.make("00000000-0000-4000-8000-000000000001")

const tagOf = (provider: string): string => {
  const found = Object.keys(registry).find((tag) =>
    blocksOf(registry, tag).some(
      (block) => block.class === "credential" && block.provider === provider,
    ),
  )
  if (found === undefined) throw new Error(`No credential block uses ${provider}.`)
  return found
}

interface SignIn {
  readonly provider: "aws" | "google" | "azure" | "git"
  /** The attributes through which it reads the form's `Pin`. */
  readonly reads: string
  readonly pin: string
  readonly pressed: string
  readonly later: string
  /** Submitted before the press. */
  readonly older: string
}

const SIGN_INS: ReadonlyArray<SignIn> = [
  {
    provider: "aws",
    reads: 'ssoAccountId="{{ .inputs.Pin }}" ssoRoleName="Admin"',
    pin: "account",
    pressed: "111111111111",
    later: "222222222222",
    older: "333333333333",
  },
  {
    provider: "google",
    reads: 'project="{{ .inputs.Pin }}"',
    pin: "project",
    pressed: "pressed-project",
    later: "later-project",
    older: "older-project",
  },
  {
    provider: "azure",
    reads: 'tenantId="{{ .inputs.Pin }}"',
    pin: "tenant",
    pressed: "11111111-1111-1111-1111-111111111111",
    later: "22222222-2222-2222-2222-222222222222",
    older: "33333333-3333-3333-3333-333333333333",
  },
  {
    provider: "git",
    reads: 'provider="github" host="{{ .inputs.Pin }}"',
    pin: "host",
    pressed: "pressed.example.com",
    later: "later.example.com",
    older: "older.example.com",
  },
]

const field = (name: string, value: string) => [
  `- name: ${name}`,
  "  type: string",
  `  default: '${value}'`,
]

const formBlock = (id: string, fields: ReadonlyArray<ReadonlyArray<string>>) =>
  [`<Form id="${id}">`, "```yaml", ...fields.flat(), "```", "</Form>"].join("\n")

/** `cfg`, which shows until a submitted `toggle` turns it off. */
const hideable = (form: string) =>
  [
    formBlock("toggle", [field("Mode", "on")]),
    '<When of="toggle" key="Mode" is={["on"]}>',
    form,
    "</When>",
  ].join("\n\n")

const runbook = (
  { provider, reads }: SignIn,
  fields: ReadonlyArray<ReadonlyArray<string>>,
  around: (form: string) => string = (form) => form,
) =>
  [
    around(formBlock("cfg", fields)),
    `<${tagOf(provider)} id="login" title="Sign in" inputsId="cfg" ${reads} />`,
  ].join("\n\n")

const settle = Effect.gen(function* () {
  for (let round = 0; round < 10; round++) {
    for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow
    yield* TestClock.adjust(10)
  }
})

/** The fakes, noting the pins of each request to find or make a login. */
const notingPins = (pins: Array<Constraints["pins"]>) =>
  Layer.effect(
    CredentialProviders,
    Effect.map(CredentialProviders, (providers) => ({
      open: (...args: Parameters<typeof providers.open>) =>
        Effect.map(providers.open(...args), (provider) => ({
          ...provider,
          detect: (...[sources, constraints]: Parameters<typeof provider.detect>) =>
            Effect.suspend(() => {
              pins.push(constraints.pins)
              return provider.detect(sources, constraints)
            }),
          signIn: (...[method, fields, constraints]: Parameters<typeof provider.signIn>) => {
            pins.push(constraints.pins)
            return provider.signIn(method, fields, constraints)
          },
        })),
    })),
  ).pipe(
    Layer.provide(withInProcess({ git: inProcess.git.faceValue }, fakeCredentialProviders(fakes))),
  )

const served =
  (
    text: string,
    renders: ReturnType<typeof heldRenders>,
    providers: ReturnType<typeof notingPins>,
    processEnvironment: Readonly<Record<string, string>> = {},
  ) =>
  <A, E, R>(program: Effect.Effect<A, E, R>) =>
    program.pipe(
      Effect.provide(
        serveEngine({
          registry: { ...TOY_REGISTRY, ...registry },
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment,
        }),
      ),
      Effect.provide(providers),
      Effect.provide(testSettingsStore()),
      Effect.provide(renders.layer),
      Effect.provide(makeTestGitClient()),
      Effect.provide(makeTestGitHubClient()),
      Effect.provide(makeTestGitLabClient()),
      Effect.provide(testSessionStore()),
      Effect.provide(makeTestSpawner()),
      Effect.provide(
        Layer.succeed(
          FileSystem,
          testFileSystem({ [RUNBOOK]: text }, ["/rb", "/state", "/state/s1"]),
        ),
      ),
      Effect.provide(TestClock.layer()),
    )

interface Press {
  readonly fields: ReadonlyArray<ReadonlyArray<string>>
  readonly first: Readonly<Record<string, string>>
  readonly before: Readonly<Record<string, string>>
  readonly after: Readonly<Record<string, string>>
  readonly held: string
}

const PRESSES: ReadonlyArray<readonly [name: string, press: (signIn: SignIn) => Press]> = [
  [
    "a value entered while the Submit waits for another field's render",
    ({ pressed, later, older }) => ({
      first: { Pin: older },
      fields: [field("Pin", ""), field("Name", "web"), field("Slow", "{{ .Name | upper }}")],
      before: { Name: "api", Pin: pressed },
      after: { Pin: later },
      held: "api",
    }),
  ],
  [
    "a value whose own render ends after a newer one came",
    ({ pressed, later, older }) => ({
      first: { Name: older },
      fields: [field("Name", later), field("Pin", "{{ .Name | lower }}")],
      before: { Name: pressed },
      after: { Name: later },
      held: pressed,
    }),
  ],
]

describe("a sign-in that reads a form, while the form's Submit waits", () => {
  for (const signIn of SIGN_INS)
    for (const [name, pressOf] of PRESSES)
      it(`${signIn.provider} gets the values of the press: ${name}`, async () => {
        const press = pressOf(signIn)
        const renders = heldRenders()
        const pins: Array<Constraints["pins"]> = []
        const text = runbook(signIn, press.fields)
        const found = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const { client, session, view } = yield* openTrusted(RUNBOOK)
              const cfg = { session, block: blockId("cfg") }
              const enter = (values: Readonly<Record<string, string>>) =>
                Effect.andThen(Effect.forkChild(client.SetValues({ ...cfg, values })), settle)
              yield* settle
              yield* enter(press.first)
              yield* client.RunBlock(cfg)
              yield* settle
              yield* renders.hold(press.held)
              yield* enter(press.before)
              pins.length = 0
              const submit = yield* Effect.forkChild(client.RunBlock({ ...cfg, submit: NAMED }))
              yield* settle
              yield* enter(press.after)
              const waited = submit.pollUnsafe() === undefined
              const early = pins.length
              yield* renders.release(press.held)
              yield* settle
              const answered = yield* Fiber.join(submit)
              return { waited, early, answered, form: JSON.stringify(yield* view("cfg")) }
            }),
          ).pipe(served(text, renders, notingPins(pins))),
        )
        expect(found).toMatchObject({
          waited: true,
          early: 0,
          answered: { _tag: "Submitted" },
        })
        expect(found.form).toContain(signIn.later)
        expect(pins.map((each) => each[signIn.pin])).not.toContain(signIn.later)
        expect(pins.at(-1)?.[signIn.pin]).toBe(signIn.pressed)
      })
})

/** The sign-in method, and the pin and environment variables with which the fake finds a login. */
const FOUND: Readonly<
  Record<
    SignIn["provider"],
    {
      readonly method: string
      readonly pin: string
      readonly environment: Readonly<Record<string, string>>
    }
  >
> = {
  aws: {
    method: "credentials",
    pin: "111111111111",
    environment: {
      AWS_ACCESS_KEY_ID: "ASIAFAKE0001",
      AWS_SECRET_ACCESS_KEY: "fake-aws-role-0001",
      AWS_SESSION_TOKEN: "fake-session-token",
    },
  },
  google: {
    method: "service_account",
    pin: "fake-project-dev",
    environment: { GOOGLE_OAUTH_ACCESS_TOKEN: "fake-google-access-0001" },
  },
  azure: {
    method: "cli",
    pin: "00000000-0000-0000-0000-0000000c0501",
    environment: {
      ARM_CLIENT_ID: "00000000-0000-0000-0000-0000000a9901",
      ARM_CLIENT_SECRET: "fake-azure-secret-0001",
      ARM_TENANT_ID: "00000000-0000-0000-0000-0000000c0501",
    },
  },
  git: { method: "pat", pin: "github.com", environment: { GITHUB_TOKEN: "ghp_fake0001" } },
}

const unsubmittedRun = <A>(
  signIn: SignIn,
  attributes: string,
  environment: Readonly<Record<string, string>>,
  use: (on: {
    readonly view: Effect.Effect<ReturnType<typeof asCredential<BlockView>>, unknown>
    readonly enter: (pin: string) => Effect.Effect<unknown, unknown>
    readonly submit: Effect.Effect<unknown, unknown>
    readonly act: (action: CredentialAction) => Effect.Effect<unknown, unknown>
    readonly show: (mode: "on" | "off") => Effect.Effect<unknown, unknown>
  }) => Effect.Effect<A, unknown>,
  {
    around,
    pins = [],
  }: { around?: (form: string) => string; pins?: Array<Constraints["pins"]> } = {},
) => {
  const start = FOUND[signIn.provider].pin
  const reads = `${signIn.reads} ${attributes}`
  const text = runbook({ ...signIn, reads }, [field("Pin", start)], around)
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { client, session, view } = yield* openTrusted(RUNBOOK)
        const login = { session, block: blockId("login") }
        const cfg = { session, block: blockId("cfg") }
        yield* settle
        return yield* use({
          view: Effect.map(view("login"), (shown) => asCredential(shown)),
          enter: (pin) =>
            Effect.andThen(
              client.SetValues({ ...cfg, values: { Pin: pin === "" ? start : pin } }),
              settle,
            ),
          submit: Effect.andThen(client.RunBlock(cfg), settle),
          act: (action) => Effect.tap(client.ActOnCredential({ ...login, action }), () => settle),
          show: (mode) =>
            Effect.gen(function* () {
              const toggle = { session, block: blockId("toggle") }
              yield* client.RunBlock(toggle)
              yield* client.SetValues({ ...toggle, values: { Mode: mode } })
              yield* settle
            }),
        })
      }),
    ).pipe(served(text, heldRenders(), notingPins(pins), environment)),
  )
}

const HELD = { _tag: "Blocked", by: [{ _tag: "Unsubmitted", block: blockId("cfg") }] } as const
const REFUSED = { _tag: "Refused", reason: HELD } as const

describe("a sign-in that reads a form changed and never submitted", () => {
  for (const signIn of SIGN_INS) {
    const { method, environment } = FOUND[signIn.provider]
    const signInNow: CredentialAction = { _tag: "SignIn", method, fields: {} }

    it(`${signIn.provider} holds Sign in until the Submit`, async () => {
      await unsubmittedRun(
        signIn,
        "detectCredentials={false}",
        {},
        ({ view, enter, submit, act }) =>
          Effect.gen(function* () {
            expect((yield* view).credential?._tag).toBe("SignedOut")
            yield* enter(signIn.later)
            expect((yield* view).status).toEqual(HELD)
            expect(yield* act(signInNow)).toEqual(REFUSED)
            yield* submit
            expect((yield* view).status).not.toEqual(HELD)
            expect(yield* act(signInNow)).not.toMatchObject({ _tag: "Refused" })
          }),
      )
    })

    it(`${signIn.provider} holds nothing while the form is hidden, and signs in with its start`, async () => {
      const pins: Array<Constraints["pins"]> = []
      await unsubmittedRun(
        signIn,
        "detectCredentials={false}",
        {},
        ({ view, enter, show, act }) =>
          Effect.gen(function* () {
            yield* enter(signIn.later)
            expect((yield* view).status).toEqual(HELD)
            yield* show("off")
            expect((yield* view).status).not.toEqual(HELD)
            yield* show("on")
            expect((yield* view).status).toEqual(HELD)
            expect(yield* act(signInNow)).toEqual(REFUSED)
            yield* show("off")
            expect(yield* act(signInNow)).not.toMatchObject({ _tag: "Refused" })
            expect(pins.at(-1)?.[signIn.pin]).toBe(FOUND[signIn.provider].pin)
          }),
        { around: hideable, pins },
      )
    })

    it(`${signIn.provider} keeps the login it has while a value is typed`, async () => {
      await unsubmittedRun(signIn, "", environment, ({ view, enter, act }) =>
        Effect.gen(function* () {
          if ((yield* view).credential?._tag === "Found") yield* act({ _tag: "Confirm" })
          const made = yield* view
          expect(["Ready", "ChoosingTarget"]).toContain(made.credential?._tag ?? "")
          yield* enter(signIn.later)
          const after = yield* view
          expect([after.status, after.credential]).toEqual([made.status, made.credential])
        }),
      )
    })
  }

  it("aws holds Confirm of a login it found, until the change is undone", async () => {
    const aws = SIGN_INS.find(({ provider }) => provider === "aws")!
    const environment = {
      AWS_ACCESS_KEY_ID: "AKIAFAKE0001",
      AWS_SECRET_ACCESS_KEY: "fake-aws-secret-0001",
    }
    await unsubmittedRun({ ...aws, reads: "" }, "", environment, ({ view, enter, act }) =>
      Effect.gen(function* () {
        expect((yield* view).credential?._tag).toBe("Found")
        yield* enter(aws.later)
        expect((yield* view).status).toEqual(HELD)
        expect(yield* act({ _tag: "Confirm" })).toEqual(REFUSED)
        yield* enter("")
        expect(yield* act({ _tag: "Confirm" })).toEqual({ _tag: "Accepted" })
      }),
    )
  })
})
