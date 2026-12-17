import { beforeEach, describe, expect, it } from "bun:test"
import { Effect, Layer, Option, Redacted, Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { blocksOf } from "@runbooks/blocks-core/registry"
import { type FakeScript, fakeCredentialProviders } from "@runbooks/core/credential/fake"
import { CredentialProviders } from "@runbooks/core/credential/provider"
import { MASK } from "@runbooks/core/domain/exec/outputValues"
import { serveEngine } from "@runbooks/core/handlers"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import type { CredentialAction, CredentialState } from "@runbooks/core/credential/lifecycle"
import { type TrustedSession, openTrusted } from "@runbooks/core/test-utils/credentialSession"
import { firstLeak } from "@runbooks/core/test-utils/secretLeaks"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestBoilerplate, makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { makeTestSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asCredential } from "@runbooks/core/test-utils/views"
import * as fakes from "./fakes.ts"
import { googleFake } from "./google-auth/fake.ts"
import * as registry from "./index.ts"

const credentialBlocks = Object.keys(registry).flatMap((tag) =>
  blocksOf(registry, tag).flatMap((block) => (block.class === "credential" ? [block] : [])),
)

const stringProps = (props: Schema.Top): ReadonlyArray<string> => {
  const { schema } = Schema.toJsonSchemaDocument(props)
  const fields = "properties" in schema ? schema.properties : undefined
  return Object.entries(fields ?? {}).flatMap(([prop, field]) =>
    typeof field === "object" && field !== null && "type" in field && field.type === "string"
      ? [prop]
      : [],
  )
}

describe("a credential block's request, given props where a prop that read a sensitive value holds <redacted>", () => {
  it("has a credential block to hold to it", () => {
    expect(credentialBlocks.length).toBeGreaterThan(0)
  })

  for (const block of credentialBlocks) {
    describe(block.name, () => {
      const props = stringProps(block.props)

      it("takes <redacted> in each string prop, alone, without throwing", () => {
        expect(props.length).toBeGreaterThan(0)
        for (const prop of props) {
          expect(() => block.request({ [prop]: MASK } as never)).not.toThrow()
        }
      })

      it("takes <redacted> in every string prop at once, without throwing", () => {
        const all = Object.fromEntries(props.map((prop) => [prop, MASK]))
        expect(() => block.request(all as never)).not.toThrow()
      })
    })
  }
})

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const GCLOUD_USER = "fake-gcloud@example.com"

interface Listing {
  readonly provider: string
  readonly script: FakeScript
  readonly prop: string
  readonly method: string
  readonly field: string
  readonly held: string
}

const LISTINGS: ReadonlyArray<Listing> = [
  {
    provider: "aws",
    script: fakes.aws,
    prop: "ssoRoleName",
    method: "profile",
    field: "profile",
    held: "fake-dev",
  },
  {
    provider: "google",
    script: googleFake({
      configurations: [
        { name: "prod-config-01", account: GCLOUD_USER },
        { name: "dev", account: GCLOUD_USER },
      ],
      adc: { kind: "user", account: GCLOUD_USER },
    }),
    prop: "gcloudConfiguration",
    method: "gcloud",
    field: "configuration",
    held: "prod-config-01",
  },
]

const trusted = <A>(
  tag: string,
  fake: { readonly provider: string; readonly script: FakeScript },
  runbook: string,
  use: (s: TrustedSession) => Effect.Effect<A, unknown>,
  environment: Readonly<Record<string, string>> = {},
  around: <R>(
    providers: Layer.Layer<CredentialProviders, never, R>,
  ) => Layer.Layer<CredentialProviders, never, R> = (providers) => providers,
): Promise<A> => {
  const block = credentialBlocks.find((each) => each.name === tag)
  if (block === undefined) throw new Error(`No credential block is named ${tag}.`)
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        return yield* use(yield* openTrusted(RUNBOOK))
      }).pipe(
        Effect.provide(
          serveEngine({
            registry: { ...TOY_REGISTRY, [tag]: block },
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone", ...environment },
          }),
        ),
        Effect.provide(around(fakeCredentialProviders({ [fake.provider]: fake.script }))),
        Effect.provide(testSettingsStore()),
        Effect.provide(makeTestBoilerplate()),
        Effect.provide(makeTestGitClient()),
        Effect.provide(testSessionStore()),
        Effect.provide(makeTestSpawner()),
        Effect.provide(
          Layer.succeed(
            FileSystem,
            testFileSystem({ [RUNBOOK]: runbook }, [
              "/rb",
              "/state",
              "/state/s1",
              "/state/s1/login",
            ]),
          ),
        ),
      ),
    ),
  )
}

const runbookFor = (tag: string, { prop, held }: Listing) =>
  [
    `<Form id="cfg">\n\`\`\`yaml\n- name: c\n  type: string\n  sensitive: true\n  default: ${held}\n\`\`\`\n</Form>`,
    `<${tag} id="login" title="Sign in" detectCredentials={false} ${prop}="{{ .inputs.c }}" inputsId="cfg" />`,
  ].join("\n\n")

const credentialOf = (s: TrustedSession) =>
  Effect.map(s.view("login"), (view) => asCredential(view).credential)

const settled = (s: TrustedSession, done: (state: CredentialState) => boolean) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 200; tries++) {
      const state = yield* credentialOf(s)
      if (state !== undefined && done(state)) return state
      yield* s.client.WaitForBlock({
        session: s.session,
        block: blockId("login"),
        timeoutMillis: 50,
      })
    }
    return yield* Effect.die(new Error("The block never got there."))
  })

const signIn = (s: TrustedSession, { method, field }: Listing, text: string) =>
  s.client.ActOnCredential({
    session: s.session,
    block: blockId("login"),
    action: {
      _tag: "SignIn",
      method,
      fields: { [field]: Redacted.make(text) },
    } satisfies CredentialAction,
  })

const everythingRead = (s: TrustedSession) =>
  Effect.gen(function* () {
    const view = yield* s.view("login")
    const document = yield* s.document()
    const sent = yield* s.sent()
    return JSON.stringify([view, document, sent])
  })

describe("a credential block that reads a sensitive input a provider also lists as a choice", () => {
  for (const listing of LISTINGS) {
    const block = credentialBlocks.find((each) => each.provider === listing.provider)
    if (block === undefined) throw new Error(`No credential block uses ${listing.provider}.`)
    const run = <A>(use: (s: TrustedSession) => Effect.Effect<A, unknown>) =>
      trusted(block.name, listing, runbookFor(block.name, listing), use)

    describe(listing.provider, () => {
      it("lists the choice masked in its value and label, with the real one in no view, document or event", async () => {
        const [choices, text] = await run((s) =>
          Effect.gen(function* () {
            const state = yield* settled(s, (each) => each._tag === "SignedOut")
            const field =
              state._tag === "SignedOut"
                ? state.methods
                    .find((each) => each.name === listing.method)
                    ?.fields.find((each) => each.name === listing.field)
                : undefined
            return [field?.choices, yield* everythingRead(s)] as const
          }),
        )
        expect(
          choices?.some((choice) => choice.value === MASK && choice.label.includes(MASK)),
        ).toBe(true)
        expect(choices?.some((choice) => choice.value === listing.held)).toBe(false)
        expect(firstLeak(text, [listing.held])).toBeUndefined()
      })

      it("signs in with the real choice when the form sends the masked one, and leaks it nowhere after", async () => {
        const [state, text] = await run((s) =>
          Effect.gen(function* () {
            yield* settled(s, (each) => each._tag === "SignedOut")
            expect(yield* signIn(s, listing, MASK)).toEqual({ _tag: "Accepted" })
            const now = yield* settled(
              s,
              (each) =>
                each._tag !== "SignedOut" && each._tag !== "SigningIn" && each._tag !== "Detecting",
            )
            return [now._tag, yield* everythingRead(s)] as const
          }),
        )
        expect(["Found", "Confirming", "ChoosingTarget", "Ready"]).toContain(state)
        expect(firstLeak(text, [listing.held])).toBeUndefined()
      })

      it("sends a value that is no choice as typed, which the provider refuses in its own words", async () => {
        const message = await run((s) =>
          Effect.gen(function* () {
            yield* settled(s, (each) => each._tag === "SignedOut")
            yield* signIn(s, listing, "no-such-choice")
            const now = yield* settled(
              s,
              (each) => each._tag === "SignedOut" && each.lastError !== undefined,
            )
            return now._tag === "SignedOut" ? (now.lastError?.message ?? "") : ""
          }),
        )
        expect(message).toContain("no-such-choice")
        expect(firstLeak(message, [listing.held])).toBeUndefined()
      })
    })
  }
})

describe("a credential block whose detection env prefix reads a sensitive input", () => {
  const HELD_PREFIX = "SECRETPFX_"
  const PLAIN_PREFIX = "PLAINPFX_"
  const awsBlock = credentialBlocks.find((each) => each.provider === "aws")
  if (awsBlock === undefined) throw new Error("No credential block uses aws.")
  const KEYS = {
    AWS_ACCESS_KEY_ID: "AKIAFAKE0001",
    AWS_SECRET_ACCESS_KEY: "fake-aws-secret-0001",
  }
  const environment = Object.fromEntries(
    [HELD_PREFIX, PLAIN_PREFIX].flatMap((prefix) =>
      Object.entries(KEYS).map(([name, value]) => [`${prefix}${name}`, value] as const),
    ),
  )
  const runbookWith = (prefix: string, reads: boolean) =>
    [
      `<Form id="cfg">\n\`\`\`yaml\n- name: c\n  type: string\n  sensitive: true\n  default: ${HELD_PREFIX}\n\`\`\`\n</Form>`,
      `<${awsBlock.name} id="login" title="Sign in" detectCredentials={[{ env: { prefix: ${JSON.stringify(reads ? "{{ .inputs.c }}" : prefix)} } }]} inputsId="cfg" />`,
    ].join("\n\n")
  const aws = { provider: "aws", script: fakes.aws }
  const sought: Array<string> = []
  const namingItsPrefix = <R>(inner: Layer.Layer<CredentialProviders, never, R>) =>
    Layer.effect(
      CredentialProviders,
      Effect.gen(function* () {
        const providers = yield* CredentialProviders
        return {
          open: (name, config) =>
            Effect.map(providers.open(name, config), (provider) => ({
              ...provider,
              detect: (sources, constraints) => {
                const prefix = sources.flatMap((source) =>
                  source.kind === "env" && Option.isSome(source.prefix)
                    ? [source.prefix.value]
                    : [],
                )[0]
                sought.push(prefix ?? "")
                return Effect.map(
                  provider.detect(sources, constraints),
                  Option.map((found) => ({
                    ...found,
                    identity: {
                      ...found.identity,
                      method: prefix === undefined ? "env" : `env:${prefix}`,
                    },
                  })),
                )
              },
            })),
        } satisfies CredentialProviders["Service"]
      }),
    ).pipe(Layer.provide(inner))

  const identityMethods = (s: TrustedSession) =>
    Effect.gen(function* () {
      const methods: Array<string> = []
      const found = yield* settled(s, (each) => each._tag === "Found")
      if (found._tag === "Found") methods.push(found.identity.method)
      yield* s.client.ActOnCredential({
        session: s.session,
        block: blockId("login"),
        action: { _tag: "Confirm" },
      })
      const ready = yield* settled(s, (each) => each._tag === "Ready")
      if (ready._tag === "Ready") methods.push(ready.identity.method)
      return [methods, yield* everythingRead(s)] as const
    })

  beforeEach(() => {
    sought.length = 0
  })

  it("shows the identity's method with the prefix as <redacted> in each state that has an identity, and leaks the prefix nowhere", async () => {
    const [methods, text] = await trusted(
      awsBlock.name,
      aws,
      runbookWith(HELD_PREFIX, true),
      identityMethods,
      environment,
      namingItsPrefix,
    )
    expect(methods).toEqual([`env:${MASK}`, `env:${MASK}`])
    expect(firstLeak(text, [HELD_PREFIX])).toBeUndefined()
  })

  it("detects through the real prefix, which a login only the real prefix holds shows", async () => {
    const [methods] = await trusted(
      awsBlock.name,
      aws,
      runbookWith(HELD_PREFIX, true),
      identityMethods,
      Object.fromEntries(
        Object.entries(environment).filter(([name]) => name.startsWith(HELD_PREFIX)),
      ),
    )
    expect(methods).toHaveLength(2)
  })

  it("shows the method of a prefix that is no held value as it is written", async () => {
    const [methods] = await trusted(
      awsBlock.name,
      aws,
      runbookWith(PLAIN_PREFIX, false),
      identityMethods,
      environment,
      namingItsPrefix,
    )
    expect(methods).toEqual([`env:${PLAIN_PREFIX}`, `env:${PLAIN_PREFIX}`])
  })
})
