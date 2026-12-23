import { describe, expect, it } from "bun:test"
import { Effect, Redacted, Schema, Stream } from "effect"
import { defineTask } from "@runbooks/blocks-core/contract"
import { fakeCredentialProviders, fakeName } from "@runbooks/core/credential/fake"
import type { Caller } from "@runbooks/core/protocol"
import { type EnvSession, withEnvSession } from "@runbooks/core/test-utils/envSessions"
import { makeTestFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { testPlaintext } from "@runbooks/core/test-utils/TestSessionCipher"
import { memorySessionDatabase } from "@runbooks/core/test-utils/TestSessionDatabase"
import { makeRecordingSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { awsAuth } from "./block.ts"
import { AWS_FAKE } from "./fake.ts"

const RUNBOOK = "/rb/runbook.mdx"
const PREFIX = "LOGIN_"
const SIGN_IN = `<AwsAuth id="login" title="Sign in" detectCredentials={[{ env: { prefix: "${PREFIX}" } }]} />`
const SENSITIVE = "sensitive-region-0001"

const echo = defineTask({
  name: "Echo",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ variable: Schema.String }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run", "env"],
  effects: ["process"],
  outputs: () => ({}),
  run: ({ variable }, input) => {
    const held = input.env[variable]
    return Stream.succeed({
      _tag: "Log" as const,
      stream: "stdout" as const,
      line: `printed ${held === undefined ? "nothing" : Redacted.value(held)}`,
    })
  },
  instruction: () => [],
})

const session = <A>(
  runs: string,
  use: (rb: EnvSession) => Effect.Effect<A, unknown, Caller>,
  database = memorySessionDatabase(),
) => {
  const login = AWS_FAKE.logins[0]!
  const found = [
    ...fakeName(AWS_FAKE, "token"),
    ...(AWS_FAKE.tokenVariable === undefined ? [] : [AWS_FAKE.tokenVariable]),
  ].map((name) => [name, login.token] as const)
  const parts = Object.entries(login.values ?? {}).flatMap(([part, value]) =>
    fakeName(AWS_FAKE, part).map((name) => [name, value] as const),
  )
  return withEnvSession(
    {
      file: RUNBOOK,
      workingFolders: "/work",
      processEnvironment: Object.fromEntries([
        ["PATH", "/usr/bin:/bin"],
        ...[...found, ...parts].map(([name, value]) => [`${PREFIX}${name}`, value]),
      ]),
      fileSystem: makeTestFileSystem({ [RUNBOOK]: `${SIGN_IN}\n\n${runs}` }),
      spawner: makeRecordingSpawner(() => ({ lines: [], exitCode: 0 })).layer,
      providers: fakeCredentialProviders({ aws: AWS_FAKE }),
      blocks: { AwsAuth: awsAuth, Echo: echo },
      database,
    },
    (rb) =>
      Effect.gen(function* () {
        yield* rb.until("login", "Found")
        yield* rb.act("login", { _tag: "Confirm" })
        yield* rb.until("login", "Ready")
        return yield* use(rb)
      }),
  )
}

const done = { _tag: "Done", outcome: "success" } as const

describe("a region a block's env reads from a sensitive output", () => {
  const SOURCE = `<Script id="s" label="s" writesOutput={["secret_region=${SENSITIVE}"]} declares={["secret_region"]} />`
  const env = 'envFrom={["login"]} env={{ AWS_REGION: "{{ .outputs.s.secret_region }}" }}'

  it("reaches the script under both names, and is in no view or event, and in nothing saved of the run", async () => {
    const database = memorySessionDatabase()
    const seen = await session(
      `${SOURCE}\n\n<Run id="quiet" command="quiet" ${env} />`,
      (rb) =>
        Effect.gen(function* () {
          expect(yield* rb.run("s")).toEqual(done)
          expect(yield* rb.run("quiet")).toEqual(done)
          const views = [yield* rb.view("s"), yield* rb.view("quiet"), yield* rb.view("login")]
          return { env: rb.envOf("quiet"), shown: [views, yield* rb.close] }
        }),
      database,
    )
    expect([seen.env["AWS_REGION"], seen.env["AWS_DEFAULT_REGION"]]).toEqual([SENSITIVE, SENSITIVE])
    expect(JSON.stringify(seen.shown)).not.toContain(SENSITIVE)
    const saved = database.events().map(({ block, payload }) => ({
      block,
      text: testPlaintext(payload),
    }))
    expect(saved.map(({ block }) => String(block))).toContain("quiet")
    const holding = saved.filter(({ text }) => JSON.stringify(text).includes(SENSITIVE))
    expect([...new Set(holding.map(({ block }) => String(block)))]).toEqual(["s"])
  })

  it("is in the log of a script that prints it under the name that follows, as under the name the env set", async () => {
    const lines = await session(
      [
        SOURCE,
        `<Echo id="named" variable="AWS_REGION" ${env} />`,
        `<Echo id="follows" variable="AWS_DEFAULT_REGION" ${env} />`,
      ].join("\n\n"),
      (rb) =>
        Effect.gen(function* () {
          for (const block of ["s", "named", "follows"]) expect(yield* rb.run(block)).toEqual(done)
          return (yield* rb.close).flatMap(({ event }) =>
            event._tag === "LogLines"
              ? event.lines.map(({ text }) => [String(event.block), text])
              : [],
          )
        }),
    )
    expect(lines).toEqual([
      ["named", `printed ${SENSITIVE}`],
      ["follows", `printed ${SENSITIVE}`],
    ])
  })
})

describe("a profile an earlier block wrote, before a sign-in to AWS", () => {
  const warnings = (runs: string, blocks: ReadonlyArray<string>) =>
    session(runs, (rb) =>
      Effect.gen(function* () {
        for (const block of blocks) expect(yield* rb.run(block)).toEqual(done)
        return (yield* rb.close).flatMap(({ event }) =>
          event._tag === "Warning" ? [[event.warning.code, event.warning.message]] : [],
        )
      }),
    )

  it("is left out of the run, which warns once, naming both blocks", async () => {
    expect(
      await warnings(
        '<Run id="target" command="target" args={["AWS_PROFILE=other"]} />\n\n<Run id="c" command="c" envFrom={["target", "login"]} />',
        ["target", "c"],
      ),
    ).toEqual([
      [
        "envConflict",
        "AWS_PROFILE from target is left out, as login, later in envFrom, sets its own login and gives no AWS_PROFILE.",
      ],
    ])
  })
})
