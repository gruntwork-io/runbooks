import { describe, expect, it } from "bun:test"
import { Effect, Exit, Fiber, Layer, Option, Redacted, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { BlockId, defineTask, TaskFailed } from "@runbooks/blocks-core/contract"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { SpawnError } from "@runbooks/core/errors"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { BlockView, EngineClient, RunResult, SessionId } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import {
  type OutputLine,
  ProcessSpawner,
  type ProcessSpawnerShape,
  scopedSpawner,
} from "@runbooks/core/services/ProcessSpawner"
import { testCredentialProviders } from "@runbooks/core/test-utils/TestCredentialProviders"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { makeTestBoilerplate, makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { runOnQuickClock } from "@runbooks/core/test-utils/quickClock"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asTask, statusOf } from "@runbooks/core/test-utils/views"
import { mise } from "./block.ts"
import { askToTrust, INSTALL_DEADLINE_MS, installTools, READ_TIMEOUT_MS } from "./install.ts"

const HOME = "/home/someone"
const PROJECT = `${HOME}/project`
const FOLDER = `${PROJECT}/runbooks`
const RUNBOOK = `${FOLDER}/runbook.mdx`
const blockId = Schema.decodeSync(BlockId)

const readerInto = (seen: Array<Readonly<Record<string, string>>>) =>
  defineTask({
    name: "Reader",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({}),
    children: { kind: "none" },
    references: {},
    effects: ["process"],
    outputs: () => ({}),
    run: (_p, input) => {
      seen.push(
        Object.fromEntries(
          Object.entries(input.env).map(([name, value]) => [name, Redacted.value(value)]),
        ),
      )
      return Stream.empty
    },
    instruction: () => [],
  })

interface Machine {
  readonly tools?: Readonly<Record<string, ReadonlyArray<string>>>
  readonly values?: Readonly<Record<string, string>>
  readonly untrusted?: ReadonlyArray<string>
  readonly installExit?: number
  readonly missing?: true
  /** The call that never prints or ends: the nth of those that start with these arguments. */
  readonly silent?: { readonly args: string; readonly nth?: number }
}

interface MiseCall {
  readonly args: string
  readonly cwd: string | undefined
  readonly env: Readonly<Record<string, string | undefined>> | undefined
  readonly killed: () => boolean
}

const TOOLS = { jq: ["1.7.1"], node: ["22.1.0", "24.0.0"] }
const VALUES = { PATH: "/mise/jq/1.7.1:/usr/bin", STAGE: "staging", NOTE: "one line\nand another" }

const tilded = (path: string) => path.replace(HOME, "~")

const fakeMise = (machine: Machine = {}) => {
  const calls: MiseCall[] = []
  const untrusted = new Set(machine.untrusted)
  const answerOf = (args: ReadonlyArray<string>): { out?: string; err?: string; exit?: number } => {
    const [command, first] = args
    if (command === "trust" && first === "--show")
      return {
        out: [PROJECT, FOLDER, "/work/infra"]
          .map((path) => `${tilded(path)}: ${untrusted.has(path) ? "untrusted" : "trusted"}`)
          .join("\n"),
      }
    if (command === "trust") {
      untrusted.delete(first ?? "")
      return {}
    }
    if (untrusted.size > 0) return { err: "mise ERROR Config files are not trusted.", exit: 1 }
    if (command === "ls") {
      const tools = Object.entries(machine.tools ?? TOOLS)
      return {
        out: JSON.stringify(
          Object.fromEntries(
            tools.map(([name, versions]) => [name, versions.map((version) => ({ version }))]),
          ),
          null,
          2,
        ),
      }
    }
    if (command === "env") return { out: JSON.stringify(machine.values ?? VALUES, null, 2) }
    return { err: "mise installing", exit: machine.installExit ?? 0 }
  }
  const spawner: ProcessSpawnerShape = scopedSpawner((command, args, options) =>
    Effect.suspend(() => {
      let killed = false
      const said = args.join(" ")
      calls.push({ args: said, cwd: options?.cwd, env: options?.env, killed: () => killed })
      if (machine.missing || command !== "mise")
        return Effect.fail(
          new SpawnError({
            command,
            cause: Object.assign(new Error("spawn mise ENOENT"), { code: "ENOENT" }),
          }),
        )
      const { silent } = machine
      const like = calls.filter((call) => silent !== undefined && call.args.startsWith(silent.args))
      const hangs =
        silent !== undefined && said.startsWith(silent.args) && like.length === (silent.nth ?? 1)
      const { out, err, exit = 0 } = hangs ? {} : answerOf(args)
      const lines = (text: string | undefined, source: "stdout" | "stderr"): OutputLine[] =>
        text === undefined ? [] : text.split("\n").map((line) => ({ line, source }))
      return Effect.succeed({
        output: hangs
          ? Stream.never
          : Stream.fromIterable([...lines(out, "stdout"), ...lines(err, "stderr")]),
        exitCode: hangs ? Effect.never : Effect.succeed(exit),
        overMemoryLimit: Effect.succeed(false),
        kill: Effect.sync(() => void (killed = true)),
      })
    }),
  )
  return { spawner, calls, said: () => calls.map((call) => call.args) }
}

interface Session {
  readonly client: EngineClient
  readonly session: SessionId
  readonly run: (
    block: string,
    answer?: { readonly choice: string; readonly subject: string },
  ) => Effect.Effect<RunResult, unknown>
  readonly ended: (block: string) => Effect.Effect<BlockStatus | undefined, unknown>
  readonly view: (block: string) => Effect.Effect<BlockView, unknown>
}

const withSession = <A>(
  runbook: string,
  on: ReturnType<typeof fakeMise>,
  use: (s: Session) => Effect.Effect<A, unknown>,
  seen: Array<Readonly<Record<string, string>>> = [],
): Promise<A> =>
  runOnQuickClock(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makeInProcessClient("person")
        const opened = yield* client.OpenSession({ path: RUNBOOK })
        if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join())
        const { session, trust } = opened.session
        yield* client.TrustSession({ session, hash: trust.hash })
        const target = (block: string) => ({ session, block: blockId(block) })
        return yield* use({
          client,
          session,
          run: (block, answer) =>
            client.RunBlock({ ...target(block), ...(answer === undefined ? {} : { answer }) }),
          ended: (block) =>
            Effect.map(client.WaitForBlock({ ...target(block), timeoutMillis: 10_000 }), (end) =>
              statusOf(end.block),
            ),
          view: (block) => client.GetBlock(target(block)),
        })
      }).pipe(
        Effect.provide(
          serveEngine({
            registry: { ...TOY_REGISTRY, Mise: mise, Reader: readerInto(seen) },
            appVersion: "0.36.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: { PATH: "/usr/bin", HOME },
          }),
        ),
        Effect.provide(testCredentialProviders({}, [])),
        Effect.provide(testSettingsStore()),
        Effect.provide(makeTestBoilerplate()),
        Effect.provide(makeTestGitClient()),
        Effect.provide(testSessionStore()),
        Effect.provide(
          Layer.merge(
            Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook }, [FOLDER])),
            Layer.succeed(ProcessSpawner, on.spawner),
          ),
        ),
      ),
    ),
  )

const done: BlockStatus = { _tag: "Done", outcome: "success" }
const failedWith = (message: unknown) =>
  expect.objectContaining({ _tag: "Failed", error: expect.objectContaining({ message }) })

const INSTALLS = '<Mise id="tools" title="Install the tools" />'
const READS = '<Reader id="reads" envFrom="tools" />'

describe("an install", () => {
  it("installs by name each tool the project's configuration names, and gives mise's environment to a block that names it in envFrom", async () => {
    const on = fakeMise()
    const seen: Array<Readonly<Record<string, string>>> = []
    const [statuses, view] = await withSession(
      [INSTALLS, READS, '<Reader id="without" />'].join("\n\n"),
      on,
      (s) =>
        Effect.gen(function* () {
          const before = statusOf(yield* s.view("reads"))
          const ends = []
          for (const block of ["tools", "reads", "without"]) {
            yield* s.run(block)
            ends.push(yield* s.ended(block))
          }
          return [[before, ...ends], yield* s.view("tools")] as const
        }),
      seen,
    )
    expect(statuses).toEqual([expect.objectContaining({ _tag: "Blocked" }), done, done, done])
    expect(on.said().filter((args) => args.startsWith("install"))).toEqual(["install -- jq node"])
    expect(new Set(on.calls.map(({ cwd }) => cwd))).toEqual(new Set([FOLDER]))
    expect(seen).toEqual([
      expect.objectContaining(VALUES),
      expect.not.objectContaining({ STAGE: "staging" }),
    ])
    expect((asTask(view).log?.lines ?? []).map(({ text }) => text)).toEqual(
      ["mise installing", "jq 1.7.1", "node 22.1.0", "node 24.0.0"].map((line) =>
        expect.stringContaining(line),
      ),
    )
  })

  it("waits for the repository it names, then reads the configuration in its folder", async () => {
    const on = fakeMise()
    const [before, after] = await withSession(
      [
        '<Clone id="clone" url="https://example.com/infra.git" />',
        '<Mise id="tools" title="Install the tools" repository="clone" />',
      ].join("\n\n"),
      on,
      (s) =>
        Effect.gen(function* () {
          const waiting = statusOf(yield* s.view("tools"))
          yield* s.run("clone")
          yield* s.ended("clone")
          yield* s.run("tools")
          return [waiting, yield* s.ended("tools")] as const
        }),
    )
    expect(before).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "WaitingFor", block: blockId("clone"), capability: "repository" }],
    })
    expect(after).toEqual(done)
    expect(on.calls.length).toBeGreaterThan(0)
    for (const { cwd } of on.calls) expect(cwd).toEndWith("/infra")
  })

  it.each([
    {
      is: "mise isn't there",
      machine: { missing: true },
      message: expect.stringContaining("Runbooks couldn't start mise. Install it"),
    },
    {
      is: "no configuration names a tool",
      machine: { tools: {} },
      message: `No mise configuration in ${FOLDER}, or in a folder above it, names a tool for this computer.`,
    },
    {
      is: "a tool can't be installed",
      machine: { installExit: 3 },
      message: "The script exited with code 3.",
    },
  ] as const)("fails, and gives no environment, when $is", async ({ machine, message }) => {
    const [status, reads] = await withSession(
      [INSTALLS, READS].join("\n\n"),
      fakeMise(machine),
      (s) =>
        Effect.gen(function* () {
          yield* s.run("tools")
          return [yield* s.ended("tools"), statusOf(yield* s.view("reads"))] as const
        }),
    )
    expect(status).toEqual(failedWith(message))
    expect(reads).toMatchObject({ _tag: "Blocked" })
  })
})

describe("an install in a folder that is gone", () => {
  it("says so, not that mise is missing", async () => {
    const exit = await Effect.runPromise(
      Stream.runDrain(
        installTools({
          cwd: "/work/s/infra",
          env: {},
          roots: { runbook: FOLDER, working: "/work/s", generated: "/work/s/generated" },
          answer: Option.none(),
          repository: {
            block: blockId("clone"),
            path: "/work/s/infra",
            remoteUrl: Option.none(),
            branch: Option.none(),
          },
        }),
      ).pipe(
        Effect.provideService(ProcessSpawner, fakeMise({ missing: true }).spawner),
        Effect.provideService(FileSystem, testFileSystem({}, [FOLDER])),
        Effect.exit,
      ),
    )
    expect(exit).toEqual(
      Exit.fail(new TaskFailed({ message: "The folder /work/s/infra is no longer there." })),
    )
  })
})

describe("a configuration mise doesn't trust", () => {
  const untrusted = [PROJECT, FOLDER]
  const shown = untrusted.map(tilded)
  const subject = shown.join(", ")

  it("is shown first, and only once a person agrees does mise trust the folders shown, then install", async () => {
    const on = fakeMise({ untrusted })
    const [asked, question, looked, status] = await withSession(INSTALLS, on, (s) =>
      Effect.gen(function* () {
        const answer = yield* s.run("tools")
        const met = asTask(yield* s.view("tools")).question
        const before = on.said()
        yield* s.run("tools", { choice: "trust", subject })
        return [answer, met, before, yield* s.ended("tools")] as const
      }),
    )
    expect(asked).toEqual({ _tag: "Asked", subject })
    expect(question?.subject).toBe(subject)
    expect(question?.choices).toEqual([
      expect.objectContaining({ key: "trust", label: "Trust & Install", personOnly: true }),
    ])
    expect(new Set(looked)).toEqual(new Set(["trust --show"]))
    expect(status).toEqual(done)
    expect(on.said().filter((args) => args !== "trust --show")).toEqual([
      `trust ${PROJECT}`,
      `trust ${FOLDER}`,
      "ls --local --json",
      "install -- jq node",
      "env --json",
    ])
  })

  it("is left as it is when mise gave the question no answer in time", async () => {
    const on = fakeMise({ untrusted, silent: { args: "trust --show" } })
    const status = await withSession(INSTALLS, on, (s) =>
      Effect.andThen(s.run("tools"), s.ended("tools")),
    )
    expect(status).toEqual(
      failedWith(
        `mise doesn't trust the configuration in ${subject} yet, so nothing was installed. Try again to be asked about it, or run \`mise trust\` there.`,
      ),
    )
    expect(new Set(on.said())).toEqual(new Set(["trust --show"]))
  })
})

describe("its time limits", () => {
  const roots = { runbook: FOLDER, working: "/work/s", generated: "/work/s/generated" }
  const input = {
    cwd: "/work/s",
    env: { RUNBOOK_ENV: Redacted.make("/run/env") },
    roots,
    answer: Option.none<"trust">(),
  }
  const after = <A, E>(
    millis: number,
    on: ReturnType<typeof fakeMise>,
    run: Effect.Effect<A, E, FileSystem | ProcessSpawner>,
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(run)
        yield* TestClock.adjust(millis)
        return yield* Fiber.await(fiber)
      }).pipe(
        Effect.provide(Layer.succeed(ProcessSpawner, on.spawner)),
        Effect.provide(Layer.succeed(FileSystem, testFileSystem({}, [FOLDER, "/run"]))),
        Effect.provide(TestClock.layer()),
      ),
    )

  it.each(["trust --show", "ls --local --json", "env --json"])(
    "stops `mise %s` when it doesn't answer",
    async (args) => {
      const on = fakeMise({ silent: { args } })
      const exit = await after(READ_TIMEOUT_MS, on, Stream.runDrain(installTools(input)))
      expect(exit).toEqual(
        Exit.fail(
          new TaskFailed({ message: `\`mise ${args}\` gave no answer that Runbooks could read.` }),
        ),
      )
      expect(on.calls.at(-1)?.killed()).toBe(true)
    },
  )

  it("asks nothing when mise doesn't say what it trusts", async () => {
    const on = fakeMise({ silent: { args: "trust --show" } })
    const question = { values: new Map(), paths: {}, roots, repository: Option.none() }
    expect(await after(READ_TIMEOUT_MS, on, askToTrust({}, question))).toEqual(
      Exit.succeed(Option.none()),
    )
  })

  it("gives an install an hour, as one can build a tool from its source", () => {
    expect(INSTALL_DEADLINE_MS).toBe(60 * 60 * 1000)
    expect(mise.timeLimit?.({ title: "Install the tools" })).toBe(INSTALL_DEADLINE_MS)
  })
})
