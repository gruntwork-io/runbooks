import { describe, expect, it } from "bun:test"
import { Effect, Layer, Option, Redacted, Stream } from "effect"
import { type CredentialBlock, CredentialError } from "@runbooks/blocks-core/contract"
import { blocksOf } from "@runbooks/blocks-core/registry"
import {
  type FakeLogin,
  type FakeScript,
  fakeCredentialProviders,
  fakeName,
} from "@runbooks/core/credential/fake"
import { withInProcess } from "@runbooks/core/credential/inProcess"
import { CredentialProviders, type Identity } from "@runbooks/core/credential/provider"
import { isSecretName } from "@runbooks/core/domain/vcs/redact"
import type { Caller } from "@runbooks/core/protocol"
import { type EnvSession, withEnvSession } from "@runbooks/core/test-utils/envSessions"
import { eventually } from "@runbooks/core/test-utils/eventually"
import { makeTestFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { makeRecordingSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { takesTypedSecret, typedSecretMethod } from "@runbooks/core/test-utils/typedSecret"
import { asCredential } from "@runbooks/core/test-utils/views"
import * as fakes from "./fakes.ts"
import * as inProcess from "./inProcess.ts"
import * as registry from "./index.ts"

const credentialTags = Object.keys(registry).flatMap((tag) =>
  blocksOf(registry, tag).flatMap((block) =>
    block.class === "credential" ? [{ tag, block }] : [],
  ),
)
const scripts: { readonly [provider: string]: FakeScript } = fakes

const providerLayer = withInProcess(
  Object.fromEntries(Object.entries(inProcess).map(([name, form]) => [name, form.faceValue])),
  fakeCredentialProviders(fakes),
)

const fromVariablesOnly = new Set<string>()
for (const { tag, block } of credentialTags)
  if (!Object.hasOwn(scripts, block.provider) && !(await takesTypedSecret(block, providerLayer)))
    fromVariablesOnly.add(tag)

const RUNBOOK = "/rb/runbook.mdx"
const PREFIX = "LOGIN_"
const TYPED_SECRET = "fake-typed-secret-0002"
const BASE = { PATH: "/usr/bin:/bin", HOME: "/home/someone" }

const ownValues = (block: CredentialBlock<unknown>) =>
  Object.fromEntries(block.envNames.map((name) => [name, `own-${name}`]))

const EVERY_OWN = Object.assign({}, ...credentialTags.map(({ block }) => ownValues(block)))

const without = (env: Readonly<Record<string, string>>, names: ReadonlyArray<string>) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !names.includes(name)))

const secretsOf = (block: CredentialBlock<unknown>, prefix: string) =>
  Object.fromEntries(
    block.envNames.filter(isSecretName).map((name) => [`${prefix}${name}`, TYPED_SECRET]),
  )

const loginEnvironment = (script: FakeScript, login: FakeLogin, prefix: string) => ({
  ...Object.fromEntries(
    fakeName(script, "token")
      .slice(0, 1)
      .map((name) => [`${prefix}${name}`, login.token]),
  ),
  ...Object.fromEntries(
    Object.entries(login.values ?? {}).flatMap(([part, value]) =>
      fakeName(script, part).map((name) => [`${prefix}${name}`, value]),
    ),
  ),
})

const ready = (rb: EnvSession) =>
  Effect.gen(function* () {
    const chosen = new Set<string>()
    for (let tries = 0; tries < 500; tries++) {
      const { credential } = asCredential(yield* rb.view("login"))
      if (credential?._tag === "Ready") return
      const first = credential?._tag === "ChoosingTarget" ? credential.options[0] : undefined
      if (
        credential?._tag === "ChoosingTarget" &&
        first !== undefined &&
        !chosen.has(credential.level.name)
      ) {
        chosen.add(credential.level.name)
        yield* rb.act("login", { _tag: "ChooseTarget", level: credential.level.name, id: first.id })
      }
      yield* Effect.sleep("10 millis")
    }
    return yield* Effect.die("the block was never Ready")
  })

const withRunbook = <A>(
  runbook: string,
  processEnvironment: Readonly<Record<string, string>>,
  use: (rb: EnvSession) => Effect.Effect<A, unknown, Caller>,
  providers = providerLayer,
) =>
  withEnvSession(
    {
      file: RUNBOOK,
      workingFolders: "/work",
      processEnvironment,
      fileSystem: makeTestFileSystem({ [RUNBOOK]: runbook }),
      spawner: makeRecordingSpawner(() => ({ lines: [], exitCode: 0 })).layer,
      providers,
      blocks: registry,
    },
    use,
  )

const envOfRun = (rb: EnvSession, block: string) =>
  Effect.gen(function* () {
    expect(yield* rb.run(block)).toEqual({ _tag: "Done", outcome: "success" })
    return rb.envOf(block)
  })

const runEnvironment = (
  runbook: string,
  processEnvironment: Readonly<Record<string, string>>,
  signIn: (rb: EnvSession) => Effect.Effect<void, unknown, Caller>,
) =>
  withRunbook(runbook, processEnvironment, (rb) => Effect.andThen(signIn(rb), envOfRun(rb, "run")))

type Naming = (identity: Identity) => Identity

const asGiven: Naming = (identity) => identity

const named: Naming = ({ unnamed, ...identity }) =>
  unnamed === true ? { ...identity, principal: "ada" } : identity

const somebodyElse: Naming = (identity) => {
  const known = named(identity)
  return { ...known, principal: `other-${known.principal}` }
}

/** After `lose`, `env` answers that nobody is signed in until the login is looked for again. */
const losable = (before: Naming, after: Naming) => {
  let lost = false
  let naming = before
  const looks: Array<string> = []
  const providers = Layer.effect(
    CredentialProviders,
    Effect.gen(function* () {
      const opening = yield* CredentialProviders
      return CredentialProviders.of({
        open: (provider, config) =>
          Effect.map(opening.open(provider, config), (opened) => ({
            ...opened,
            env: Effect.suspend(() =>
              lost
                ? Effect.fail(
                    new CredentialError({ kind: "notSignedIn", message: "Sign in first." }),
                  )
                : opened.env,
            ),
            detect: (...[sources, constraints]: Parameters<typeof opened.detect>) =>
              Effect.suspend(() => {
                if (lost) {
                  lost = false
                  naming = after
                  looks.push(...sources.map((source) => source.kind))
                }
                return Effect.map(
                  opened.detect(sources, constraints),
                  Option.map((found) => ({ ...found, identity: naming(found.identity) })),
                )
              }),
            signIn: (...request: Parameters<typeof opened.signIn>) =>
              Stream.map(opened.signIn(...request), (event) =>
                event._tag === "SignedIn" ? { ...event, identity: naming(event.identity) } : event,
              ),
            select: (targets: Parameters<typeof opened.select>[0]) =>
              Effect.map(opened.select(targets), (identity) => naming(identity)),
          })),
      })
    }),
  ).pipe(Layer.provide(providerLayer))
  return {
    providers,
    looks,
    lose: () => {
      lost = true
    },
  }
}

describe("the person's own environment and the sign-in blocks", () => {
  it("has a credential block to hold to it", () => {
    expect(credentialTags.length).toBeGreaterThan(0)
  })

  for (const { tag, block } of credentialTags) {
    const UNNAMED = `<${tag} id="login" title="Sign in" detectCredentials={false} />\n\n<Run id="run" command="run" />`

    it(`${tag}: a run that doesn't name it, on a page with it, gets none of its names and keeps every other`, async () => {
      const person = { ...BASE, ...EVERY_OWN }
      const env = await runEnvironment(UNNAMED, person, () => Effect.void)
      expect(env).toEqual(without(person, block.envNames))
    })

    it(`${tag}: a run in a runbook with no sign-in block keeps the person's own value of each name it declares`, async () => {
      const person = { ...BASE, ...ownValues(block) }
      const env = await runEnvironment('<Run id="run" command="run" />', person, () => Effect.void)
      expect(env).toEqual(person)
    })

    const script = Object.hasOwn(scripts, block.provider) ? scripts[block.provider] : undefined
    const firstLogin = script?.logins[0]
    const detects = script !== undefined || fromVariablesOnly.has(tag)
    const signInBlock = !detects
      ? `<${tag} id="login" title="Sign in" detectCredentials={false} />`
      : `<${tag} id="login" title="Sign in" detectCredentials={[{ env: { prefix: "${PREFIX}" } }]} />`
    const prefixed =
      script !== undefined && firstLogin !== undefined
        ? loginEnvironment(script, firstLogin, PREFIX)
        : fromVariablesOnly.has(tag)
          ? secretsOf(block, PREFIX)
          : {}
    const signIn = (rb: EnvSession) =>
      Effect.gen(function* () {
        if (detects) {
          yield* rb.until("login", "Found")
          yield* rb.act("login", { _tag: "Confirm" })
        } else {
          const signedOut = yield* rb.until("login", "SignedOut")
          const methods = signedOut._tag === "SignedOut" ? signedOut.methods : []
          const method = typedSecretMethod({ methods })
          if (method === undefined) return yield* Effect.die(`${tag} takes no typed secret`)
          yield* rb.act("login", {
            _tag: "SignIn",
            method: method.name,
            fields: Object.fromEntries(
              method.fields.flatMap(({ name, secret }) =>
                secret ? [[name, Redacted.make(TYPED_SECRET)] as const] : [],
              ),
            ),
          })
        }
        yield* ready(rb)
      })

    it(`${tag}: a run that takes its environment from it gets each name it declares from it alone, never the person's own`, async () => {
      const env = await runEnvironment(
        `${signInBlock}\n\n<Run id="run" command="run" envFrom={["login"]} />`,
        { ...BASE, ...ownValues(block), ...prefixed },
        signIn,
      )
      expect(block.envNames.filter((name) => env[name] !== undefined)).not.toEqual([])
      expect(block.envNames.filter((name) => env[name] === `own-${name}`)).toEqual([])
    })

    it(`${tag}: a run gets each name it declares from the last block envFrom names, it or one that wrote them all, and from the run's own env before either`, async () => {
      const all = (value: string) =>
        Object.fromEntries(block.envNames.map((name) => [name, value] as const))
      const lines = JSON.stringify(block.envNames.map((name) => `${name}=written`))
      const own = JSON.stringify(all("set"))
      const seen = await withRunbook(
        [
          signInBlock,
          `<Run id="writer" command="writer" args={${lines}} />`,
          '<Run id="alone" command="alone" envFrom={["login"]} />',
          '<Run id="loginLast" command="loginLast" envFrom={["writer", "login"]} />',
          '<Run id="writerLast" command="writerLast" envFrom={["login", "writer"]} />',
          `<Run id="ownEnv" command="ownEnv" envFrom={["writer", "login"]} env={${own}} />`,
          `<Run id="ownEnvToo" command="ownEnvToo" envFrom={["login", "writer"]} env={${own}} />`,
        ].join("\n\n"),
        { ...BASE, ...prefixed },
        (rb) =>
          Effect.gen(function* () {
            yield* signIn(rb)
            yield* envOfRun(rb, "writer")
            return {
              alone: yield* envOfRun(rb, "alone"),
              loginLast: yield* envOfRun(rb, "loginLast"),
              writerLast: yield* envOfRun(rb, "writerLast"),
              ownEnv: yield* envOfRun(rb, "ownEnv"),
              ownEnvToo: yield* envOfRun(rb, "ownEnvToo"),
            }
          }),
      )
      expect(seen.loginLast).toEqual(seen.alone)
      expect(seen.writerLast).toEqual({ ...seen.alone, ...all("written") })
      expect(seen.ownEnv).toEqual({ ...seen.alone, ...all("set") })
      expect(seen.ownEnvToo).toEqual({ ...seen.alone, ...all("set") })
    })

    const runAfterLoss = (before: Naming, after: Naming) => {
      const login = losable(before, after)
      return withRunbook(
        [
          signInBlock,
          '<Run id="first" command="first" envFrom={["login"]} />',
          '<Run id="again" command="again" envFrom={["login"]} />',
        ].join("\n\n"),
        { ...BASE, ...prefixed },
        (rb) =>
          Effect.gen(function* () {
            yield* signIn(rb)
            const first = yield* envOfRun(rb, "first")
            login.lose()
            const run = yield* rb.run("again")
            const state = asCredential(yield* rb.view("login")).credential?._tag
            const again = rb.inputOf("again") === undefined ? undefined : rb.envOf("again")
            return { first, run, again, state, looks: login.looks }
          }),
        login.providers,
      )
    }

    it(`${tag}: a run gets the login that is found again by its own values`, async () => {
      const seen = await runAfterLoss(asGiven, asGiven)
      expect(seen.looks).toEqual(["values"])
      expect(seen.run).toEqual({ _tag: "Done", outcome: "success" })
      expect(seen.again).toEqual(seen.first)
      expect(seen.state).toBe("Ready")
    })

    const others = [
      { found: "under another name", before: named, after: somebodyElse },
      ...(block.provider === "git"
        ? [{ found: "with no name, after one with a name", before: named, after: asGiven }]
        : []),
    ]
    for (const { found, before, after } of others)
      it(`${tag}: no run gets a login found again ${found}, and the block is signed out`, async () => {
        const seen = await runAfterLoss(before, after)
        expect(seen.looks).toEqual(["values"])
        expect(seen.run).not.toEqual({ _tag: "Done", outcome: "success" })
        expect(seen.again).toBeUndefined()
        expect(seen.state).toBe("SignedOut")
      })

    it(`${tag}: finds a login in the person's own variables, which a run on the same page that doesn't name it gets none of`, async () => {
      const login = script?.logins[0]
      const found =
        script === undefined || login === undefined
          ? secretsOf(block, "")
          : loginEnvironment(script, login, "")
      expect(Object.keys(found).length).toBeGreaterThan(0)
      const env = await runEnvironment(
        `<${tag} id="login" title="Sign in" detectCredentials={["env"]} />\n\n<Run id="run" command="run" />`,
        { ...BASE, ...found },
        (rb) =>
          eventually(
            Effect.map(rb.view("login"), (view) => asCredential(view).credential?._tag),
            (state) => state === "Found" || state === "Ready",
          ),
      )
      expect(env).toEqual(without({ ...BASE, ...found }, block.envNames))
    })
  }
})
