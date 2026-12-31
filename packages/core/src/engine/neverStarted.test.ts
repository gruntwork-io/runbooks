import { describe, expect, it } from "bun:test"
import { Effect, Layer, Option, Redacted, Result, Schema, Stream } from "effect"
import { BlockId, CredentialError, defineTask, TaskFailed } from "@runbooks/blocks-core/contract"
import type { CredentialEnv } from "../credential/provider.ts"
import { FileWriteError } from "../errors/index.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { type EnvSession, withEnvSession } from "../test-utils/envSessions.ts"
import { eventually } from "../test-utils/eventually.ts"
import {
  type ScriptedProvider,
  testCredentialProviders,
} from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeRecordingSpawner } from "../test-utils/TestSpawner.ts"
import { Engine } from "./engine.ts"
import { type Caller, LIMITS } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

const toy = {
  since: "0.1.0",
  class: "task",
  children: { kind: "none" },
  effects: ["files"],
  references: {},
  outputs: () => ({}),
  run: () => Stream.empty,
  instruction: () => [],
} as const

const BLOCKS = {
  Hollow: defineTask({
    ...toy,
    name: "Hollow",
    props: Schema.Struct({}),
    repository: { path: "target" },
  }),
  Asks: defineTask({
    ...toy,
    name: "Asks",
    props: Schema.Struct({}),
    question: {
      choices: [{ key: "go", label: "Go", does: "goes on" }],
      ask: () =>
        Effect.succeedSome({
          subject: "x".repeat(LIMITS.maxQuestionChars + 1),
          heading: "It is there",
          message: "Go on?",
          choices: ["go" as const] as const,
        }),
    },
  }),
  Templating: defineTask({
    ...toy,
    name: "Templating",
    props: Schema.Struct({
      file: Schema.optionalKey(Schema.String),
      from: Schema.optionalKey(BlockId),
      broken: Schema.optionalKey(Schema.Boolean),
    }),
    references: { from: "run" },
    paths: () => ({ output: { root: "generated" as const, path: "." } }),
    writtenNames: ({ file, from }) =>
      Result.succeed(
        file === undefined || from === undefined
          ? []
          : [
              {
                text: file,
                prop: "file" as const,
                reads: [
                  {
                    written: `.outputs.${from}.key`,
                    source: { _tag: "Output" as const, block: from, key: "key" },
                  },
                ],
              },
            ],
      ),
    renderOutput: ({ broken }, { values }) =>
      broken === true || Redacted.value(values.get("broken") ?? Redacted.make("")) === "yes"
        ? Effect.fail(new TaskFailed({ message: "It broke." }))
        : Effect.void,
  }),
}

const signingIn = (env: ScriptedProvider["env"]): ScriptedProvider => ({
  info: {
    methods: [{ name: "sso", label: "SSO", fields: [] }],
    levels: [
      { name: "account", label: "Account", chosen: "afterSignIn" },
      { name: "role", label: "Role", chosen: "afterSignIn" },
    ],
    sources: [],
    requirements: ["scopes"],
    names: ["CLOUD_TOKEN", "CLOUD_ACCOUNT", "account", "token"],
  },
  detect: () =>
    Effect.succeed(
      Option.some({
        identity: {
          principal: "me",
          kind: "role",
          method: "sso",
          targets: { account: { id: "111", name: "acct" }, role: { id: "Admin", name: "Admin" } },
        },
        source: "env",
      }),
    ),
  ...(env === undefined ? {} : { env }),
})

const giving = (...names: ReadonlyArray<string>): CredentialEnv => ({
  values: names.map((name) => ({
    name,
    value: Redacted.make("v"),
    sensitive: true,
    to: ["env"],
    file: false,
  })),
  expiresAt: Option.none(),
})

const expiring = () => {
  let asked = 0
  return Effect.suspend(() =>
    (asked += 1) === 1
      ? Effect.succeed(giving("CLOUD_TOKEN"))
      : Effect.fail(new CredentialError({ kind: "network", message: "The network is down." })),
  )
}

interface World {
  readonly prepare?: (rb: EnvSession) => Effect.Effect<unknown, unknown, Engine | Caller>
  readonly noFolder?: RegExp
  readonly signIn?: ScriptedProvider
}

const failureOf = async (
  runbook: string,
  { prepare = () => Effect.void, noFolder, signIn }: World = {},
) => {
  const files = testFileSystem({ [RUNBOOK]: runbook })
  const unless = <A>(path: string, make: Effect.Effect<A, FileWriteError>) =>
    noFolder?.test(path) === true
      ? Effect.fail(new FileWriteError({ path, cause: "read-only" }))
      : make
  const status = await withEnvSession(
    {
      file: RUNBOOK,
      workingFolders: "/work",
      processEnvironment: {},
      fileSystem: Layer.succeed(FileSystem, {
        ...files,
        mkdir: (path, options) => unless(path, files.mkdir(path, options)),
        mkdtemp: (prefix) => unless(prefix, files.mkdtemp(prefix)),
      }),
      spawner: makeRecordingSpawner(() => ({ lines: [], exitCode: 0 })).layer,
      blocks: BLOCKS,
      ...(signIn === undefined
        ? {}
        : { providers: testCredentialProviders({ cloud: () => signIn }, []) }),
    },
    (rb) => Effect.andThen(prepare(rb), rb.run("a")),
  )
  if (status?._tag !== "Failed" || status.error._tag !== "TaskFailed")
    throw new Error(`a did not fail as a task: ${JSON.stringify(status)}`)
  return status.error
}

const RENDERS = '<Templating id="a" />'
const FILLED_IN = [
  '<Form id="form">',
  "```yaml",
  "- name: broken",
  "  type: string",
  '  default: "no"',
  "```",
  "</Form>",
  "",
  '<Templating id="a" inputsId={["form"]} />',
].join("\n")
const SCRIPT = '<Script id="a" label="a" />'
const SIGNED_IN =
  '<CloudLogin id="cloud" account="111" role="Admin" />\n\n<Run id="a" command="a" envFrom={["cloud"]} />'
const signedIn = (rb: EnvSession) => rb.until("cloud", "Ready")

const nextCheckFailed = Effect.gen(function* () {
  const engine = yield* Engine
  const [open] = yield* engine.listSessions
  if (open === undefined) throw new Error("no session is open")
  yield* eventually(engine.getSession({ session: open.session }), ({ shown }) =>
    shown.some(({ nextFiles }) => nextFiles?._tag === "Failed"),
  )
})

describe("a run that fails before its block's own run begins", () => {
  it.each<[what: string, runbook: string, world: World, message: string]>([
    [
      "the block it names made no repository",
      '<Hollow id="hollow" />\n\n<Script id="a" label="a" repository="hollow" />',
      { prepare: (rb) => rb.run("hollow") },
      "The block hollow, which this block names as its repository, made no repository",
    ],
    [
      "its working folder can't be made",
      SCRIPT,
      { noFolder: /^\/work/ },
      "The working folder /work/",
    ],
    [
      "the files its script writes to can't be made",
      SCRIPT,
      { noFolder: /^runbooks-run-/ },
      "Runbooks could not make the files and the folders",
    ],
    [
      "the folder it renders in can't be made",
      RENDERS,
      { noFolder: /\/renders/ },
      "Runbooks could not make a folder to render in.",
    ],
    [
      "its sign-in gives a name it doesn't declare",
      SIGNED_IN,
      { prepare: signedIn, signIn: signingIn(Effect.succeed(giving("CLOUD_TOKEN", "LD_PRELOAD"))) },
      "cloud gave LD_PRELOAD, which it does not declare",
    ],
    [
      "its question's subject is too long to show",
      '<Asks id="a" />',
      {},
      "The block asked a question about a subject of 4,097 characters",
    ],
  ])("says that it never started: %s", async (_, runbook, world, message) => {
    const failure = await failureOf(runbook, world)
    expect(failure.message).toStartWith(message)
    expect(failure.neverStarted).toEqual({ why: "other" })
  })

  it("says so beside the sign-in that could not give its credentials", async () => {
    const failure = await failureOf(SIGNED_IN, {
      prepare: signedIn,
      signIn: signingIn(expiring()),
    })
    expect(failure.message).toBe(
      "cloud could not give the run its credentials: The network is down.",
    )
    expect(failure.credential).toEqual({ block: blockId("cloud"), kind: "network" })
    expect(failure.neverStarted).toEqual({ why: "other" })
  })

  it.each<[what: string, runbook: string, world: World, message: string]>([
    [
      "a name in env that nothing gives",
      '<Run id="a" command="a" env={{ REGION: "{{ .inputs.region }}" }} />',
      {},
      "REGION in env: `{{ .inputs.region }}` names no field",
    ],
    [
      "a value in env that no process can take",
      `<Run id="a" command="a" env={{ HUGE: "${"v".repeat(140_000)}" }} />`,
      {},
      "HUGE in env is 140006 bytes",
    ],
    [
      "a secret in the name of a file",
      '<Script id="mint" label="mint" declares={["key"]} writesOutput={["sensitive:key=hunter2"]} />\n\n<Templating id="a" file="{{ .outputs.mint.key }}" from="mint" />',
      { prepare: (rb) => rb.run("mint") },
      "so it can't hold a secret",
    ],
  ])("says that Runbooks refused what it was given: %s", async (_, runbook, world, message) => {
    const failure = await failureOf(runbook, world)
    expect(failure.message).toContain(message)
    expect(failure.neverStarted).toEqual({ why: "refused" })
  })
})

describe("a run that fails once its block has done something", () => {
  it.each<[what: string, runbook: string, message: string]>([
    ["its template can't be rendered", '<Templating id="a" broken />', "It broke."],
    ["its script fails", '<Script id="a" label="a" ends={[3]} />', "exit"],
    [
      "its script writes an output that can't be read",
      '<Script id="a" label="a" writesOutput={["no equals sign"]} />',
      "The script wrote what Runbooks cannot read",
    ],
  ])("does not say that it never started: %s", async (_, runbook, message) => {
    const failure = await failureOf(runbook)
    expect(failure.message).toContain(message)
    expect(failure.neverStarted).toBeUndefined()
  })

  it("does not say that it never started: the check of its next files found that its template can't be rendered", async () => {
    const failure = await failureOf(FILLED_IN, {
      prepare: (rb) =>
        Effect.gen(function* () {
          yield* rb.submit("form")
          expect((yield* rb.run("a"))?._tag).toBe("Done")
          yield* rb.set("form", { broken: "yes" })
          yield* nextCheckFailed
        }),
    })
    expect(failure.message).toBe("It broke.")
    expect(failure.neverStarted).toBeUndefined()
  })
})
