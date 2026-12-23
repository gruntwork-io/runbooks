import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import { blocksOf } from "@runbooks/blocks-core/registry"
import { type FakeScript, fakeCredentialProviders, fakeName } from "@runbooks/core/credential/fake"
import type { Caller } from "@runbooks/core/protocol"
import { type EnvSession, withEnvSession } from "@runbooks/core/test-utils/envSessions"
import { makeTestFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { makeRecordingSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { asCredential } from "@runbooks/core/test-utils/views"
import * as fakes from "./fakes.ts"
import * as registry from "./index.ts"

const scripts: { readonly [provider: string]: FakeScript } = fakes
const grouped = Object.keys(registry).flatMap((tag) =>
  blocksOf(registry, tag).flatMap((block) =>
    block.class === "credential" && block.envGroups !== undefined
      ? [{ tag, block, groups: block.envGroups }]
      : [],
  ),
)

const RUNBOOK = "/rb/runbook.mdx"
const PREFIX = "LOGIN_"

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

const signedIn = <A>(
  tag: string,
  script: FakeScript,
  runs: string,
  use: (rb: EnvSession) => Effect.Effect<A, unknown, Caller>,
) => {
  const login = script.logins[0]!
  const found = Object.fromEntries(
    [
      ...[
        ...fakeName(script, "token"),
        ...(script.tokenVariable === undefined ? [] : [script.tokenVariable]),
      ].map((name) => [name, login.token] as const),
      ...Object.entries(login.values ?? {}).flatMap(([part, value]) =>
        fakeName(script, part).map((name) => [name, value] as const),
      ),
    ].map(([name, value]) => [`${PREFIX}${name}`, value]),
  )
  const signIn = `<${tag} id="login" title="Sign in" detectCredentials={[{ env: { prefix: "${PREFIX}" } }]} />`
  return withEnvSession(
    {
      file: RUNBOOK,
      workingFolders: "/work",
      processEnvironment: { PATH: "/usr/bin:/bin", ...found },
      fileSystem: makeTestFileSystem({ [RUNBOOK]: `${signIn}\n\n${runs}` }),
      spawner: makeRecordingSpawner(() => ({ lines: [], exitCode: 0 })).layer,
      providers: fakeCredentialProviders(fakes),
      blocks: registry,
    },
    (rb) =>
      Effect.gen(function* () {
        yield* rb.until("login", "Found")
        yield* rb.act("login", { _tag: "Confirm" })
        yield* ready(rb)
        return yield* use(rb)
      }),
  )
}

const envOfRun = (rb: EnvSession, block: string) =>
  Effect.gen(function* () {
    expect(yield* rb.run(block)).toEqual({ _tag: "Done", outcome: "success" })
    return rb.envOf(block)
  })

describe("each group of names a sign-in gives one value under", () => {
  it("has a group to hold to it", () => {
    expect(grouped.length).toBeGreaterThan(0)
  })

  for (const { tag, block, groups } of grouped)
    for (const group of groups) {
      const [first, last] = [group[0]!, group.at(-1)!]
      it(`${tag}: ${group.join(", ")} take what the block's env, or a later block in envFrom, sets one of them to`, async () => {
        const runs = [
          `<Run id="writer" command="writer" args={["${last}=written"]} />`,
          '<Run id="alone" command="alone" envFrom={["login"]} />',
          `<Run id="first" command="first" envFrom={["login"]} env={{ ${first}: "set" }} />`,
          `<Run id="last" command="last" envFrom={["login"]} env={{ ${last}: "set" }} />`,
          '<Run id="later" command="later" envFrom={["login", "writer"]} />',
        ].join("\n\n")
        const seen = await signedIn(tag, scripts[block.provider]!, runs, (rb) =>
          Effect.gen(function* () {
            yield* envOfRun(rb, "writer")
            return {
              alone: yield* envOfRun(rb, "alone"),
              first: yield* envOfRun(rb, "first"),
              last: yield* envOfRun(rb, "last"),
              later: yield* envOfRun(rb, "later"),
            }
          }),
        )
        const gave = group.filter((name) => seen.alone[name] !== undefined)
        const follow = gave.length === 0 ? group : gave
        const expected = (set: string, value: string) => ({
          ...seen.alone,
          ...Object.fromEntries([...follow, set].map((name) => [name, value])),
        })
        expect(seen.first).toEqual(expected(first, "set"))
        expect(seen.last).toEqual(expected(last, "set"))
        expect(seen.later).toEqual(expected(last, "written"))
      })
    }
})
