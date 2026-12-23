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
  before: (rb: EnvSession) => Effect.Effect<void, unknown, Caller> = () => Effect.void,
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
        yield* before(rb)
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

const instructionOf = (rb: EnvSession, block: string) =>
  Effect.map(rb.view(block), (view) => ("instruction" in view ? view.instruction : undefined))

const printed = (rb: EnvSession, blocks: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const exported: Record<string, Record<string, string>> = {}
    for (const block of blocks) {
      const code = ((yield* instructionOf(rb, block)) ?? []).flatMap((step) =>
        step.kind === "code" ? [step.code] : [],
      )
      exported[block] = Object.fromEntries(
        Array.from(code.join("\n").matchAll(/^export (\w+)='(.*)'$/gm), ([, name, value]) => [
          name!,
          value!,
        ]),
      )
    }
    return exported
  })

const FORM = `<Form id="form">
\`\`\`yaml
- name: zone
  type: string
  default: typed
\`\`\`
</Form>`

describe("the printed commands of a block whose env sets a name of a group", () => {
  for (const { tag, block, groups } of grouped)
    for (const group of groups) {
      const [first, last] = [group[0]!, group.at(-1)!]
      const written: Readonly<Record<string, Readonly<Record<string, string>>>> = {
        ...Object.fromEntries(group.map((name) => [`literal_${name}`, { [name]: "set" }])),
        ...Object.fromEntries(
          [first, last].flatMap((name) => [
            [`field_${name}`, { [name]: "{{ .inputs.zone }}" }],
            [`output_${name}`, { [name]: "{{ .outputs.pick.zone }}" }],
          ]),
        ),
        both: { [first]: "one", [last]: "two" },
      }
      const ids = Object.keys(written)
      const valuesOf = (id: string): ReadonlyArray<string> =>
        id === "both"
          ? ["one", "two"]
          : [{ literal: "set", field: "typed", output: "picked" }[id.split("_")[0]!]!]

      it(`${tag}: ${group.join(", ")} are set by what is printed as a run sets them, before a sign-in and after one`, async () => {
        const runs = [
          FORM,
          '<Script id="pick" label="pick" writesOutput={["zone=picked"]} declares={["zone"]} />',
          ...Object.entries(written).map(([id, env]) => {
            const entries = Object.entries(env).map(
              ([name, value]) => `${name}: ${JSON.stringify(value)}`,
            )
            return `<Run id="${id}" command="${id}" envFrom={["login"]} inputsId="form" env={{ ${entries.join(", ")} }} />`
          }),
          `<Run id="unsigned" command="unsigned" env={{ ${first}: "set" }} />`,
          '<Run id="alone" command="alone" envFrom={["login"]} />',
        ].join("\n\n")
        let early: Record<string, Record<string, string>> = {}
        const seen = await signedIn(
          tag,
          scripts[block.provider]!,
          runs,
          (rb) =>
            Effect.gen(function* () {
              yield* rb.submit("form")
              const ran: Record<string, Record<string, string>> = {}
              for (const id of [...ids, "alone"]) ran[id] = yield* envOfRun(rb, id)
              const late = yield* printed(rb, [...ids, "unsigned", "alone"])
              const instructions: unknown[] = []
              for (const id of ids) instructions.push(yield* instructionOf(rb, id))
              return { ran, late, text: JSON.stringify(instructions) }
            }),
          (rb) =>
            Effect.gen(function* () {
              yield* envOfRun(rb, "pick")
              early = yield* printed(rb, ids)
            }),
        )
        for (const id of ids) {
          const values = valuesOf(id)
          const run = Object.entries(seen.ran[id]!).filter(([, value]) => values.includes(value))
          expect([id, seen.late[id]]).toEqual([id, Object.fromEntries(run)])
          const [lead] = values
          expect([id, early[id]]).toEqual([
            id,
            {
              ...Object.fromEntries(group.map((name) => [name, lead!])),
              ...(id === "both" ? { [last]: "two" } : {}),
            },
          ])
        }
        expect(seen.late["unsigned"]).toEqual({ [first]: "set" })
        expect(seen.late["alone"]).toEqual({})
        const gave = Object.entries(seen.ran["alone"]!).filter(
          ([name, value]) => name !== "PATH" && value.length >= 6,
        )
        expect(gave.length).toBeGreaterThan(0)
        expect(gave.filter(([, value]) => seen.text.includes(value)).map(([name]) => name)).toEqual(
          [],
        )
      })
    }
})
