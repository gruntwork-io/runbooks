import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Layer, Redacted, Schema } from "effect"
import { BlockId, RunbookPath } from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { viewPropsSchema } from "@runbooks/blocks-core/registry"
import { configErrors } from "@runbooks/core/test-utils/configErrors"
import { loadRunbook } from "@runbooks/core/document/load"
import { parseRunbook } from "@runbooks/core/document/parse"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { EngineClient, SessionId } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { ProcessSpawner } from "@runbooks/core/services/ProcessSpawner"
import {
  type BashDoes,
  type BashSpawn,
  testBash,
  writtenScript,
} from "@runbooks/core/test-utils/TestBash"
import {
  cloudFoundOnce,
  testCredentialProviders,
} from "@runbooks/core/test-utils/TestCredentialProviders"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { makeTestBoilerplate, makeTestGitClient } from "@runbooks/core/test-utils/TestLayer"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asTask, statusOf } from "@runbooks/core/test-utils/views"
import { finish } from "./block.ts"

const RUNBOOK = "/rb/runbook.mdx"
const REGISTRY = { ...TOY_REGISTRY, Finish: finish }
const blockId = Schema.decodeSync(BlockId)

interface Session {
  readonly client: EngineClient
  readonly session: SessionId
  readonly spawns: ReadonlyArray<BashSpawn>
  readonly run: (block: string) => Effect.Effect<BlockStatus | undefined, unknown>
  readonly start: (block: string) => Effect.Effect<unknown, unknown>
  readonly stop: (block: string) => Effect.Effect<unknown, unknown>
  readonly status: (block: string) => Effect.Effect<BlockStatus | undefined, unknown>
}

type Providers = Parameters<typeof testCredentialProviders>[0]

const withSession = <A>(
  runbook: string,
  use: (s: Session) => Effect.Effect<A, unknown>,
  does: (spawn: BashSpawn) => BashDoes = () => ({}),
  providers: Providers = {},
  links: Readonly<Record<string, string>> = {},
): Promise<A> => {
  const fs = testFileSystem({ [RUNBOOK]: runbook, "/rb/lib.sh": "lib\n" }, ["/rb"], links)
  const bash = testBash(fs, does)
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makeInProcessClient("person")
        const opened = yield* client.OpenSession({ path: RUNBOOK })
        if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join())
        const { session, trust } = opened.session
        yield* client.TrustSession({ session, hash: trust.hash })
        const target = (block: string) => ({ session, block: blockId(block) })
        const wait = (block: string) =>
          Effect.map(client.WaitForBlock({ ...target(block), timeoutMillis: 10_000 }), (ended) =>
            statusOf(ended.block),
          )
        const start = (block: string) =>
          Effect.flatMap(client.RunBlock(target(block)), (result) =>
            result._tag === "Refused" ? Effect.fail(result) : Effect.void,
          )
        return yield* use({
          client,
          session,
          spawns: bash.spawns,
          run: (block) => Effect.andThen(start(block), wait(block)),
          start,
          stop: (block) => Effect.andThen(client.CancelBlock(target(block)), wait(block)),
          status: (block) => Effect.map(client.GetBlock(target(block)), (view) => statusOf(view)),
        })
      }).pipe(
        Effect.provide(
          serveEngine({
            registry: REGISTRY,
            appVersion: "0.31.0",
            workingFolders: "/work",
            stateFolders: "/state",
            processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone" },
          }),
        ),
        Effect.provide(testCredentialProviders(providers, [])),
        Effect.provide(testSettingsStore()),
        Effect.provide(makeTestBoilerplate()),
        Effect.provide(makeTestGitClient()),
        Effect.provide(testSessionStore()),
        Effect.provide(
          Layer.merge(Layer.succeed(FileSystem, fs), Layer.succeed(ProcessSpawner, bash.spawner)),
        ),
      ),
    ),
  )
}

const unblocked = (s: Session, block: string) =>
  Effect.gen(function* () {
    while ((yield* s.status(block))?._tag === "Blocked") yield* Effect.sleep(5)
  })

const spawned = (s: Session, count: number) =>
  Effect.gen(function* () {
    while (s.spawns.length < count) yield* Effect.sleep(5)
  })

describe("a finish", () => {
  it("without a final check, runs nothing and is done at once", async () => {
    const [before, after, spawns] = await withSession(
      '<Finish title="Finish" id="done">\n\nNext: tell your team.\n\n</Finish>',
      (s) =>
        Effect.gen(function* () {
          const idle = yield* s.status("done")
          const ended = yield* s.run("done")
          return [idle, ended, s.spawns.length] as const
        }),
    )
    expect(before).toEqual({ _tag: "Idle" })
    expect(after).toEqual({ _tag: "Done", outcome: "success" })
    expect(spawns).toBe(0)
  })

  it("reads the runbook's folder for its final check's copy only with a final check, and warns of a link there only for a check that names $RUNBOOK_SOURCE_FILES", async () => {
    const warned = (runbook: string) =>
      withSession(
        runbook,
        (s) =>
          Effect.map(s.client.GetDocument({ session: s.session }), (document) =>
            document.warnings.map((warning) => warning.code),
          ),
        () => ({}),
        {},
        { "/rb/link.sh": "/rb/lib.sh" },
      )
    expect(await warned('<Finish title="Finish" id="done" />')).toEqual([])
    expect(await warned('<Finish title="Finish" id="done" command="./lib.sh" />')).toEqual([])
    expect(
      await warned(
        '<Finish title="Finish" id="done" command=\'bash "$RUNBOOK_SOURCE_FILES/lib.sh"\' />',
      ),
    ).toEqual(["notCopied"])
  })

  it("without a final check, offers no Finish once done and refuses one, until a reset; with one, it runs again after a pass", async () => {
    const offered = await withSession(
      '<Finish title="Finish" id="done" />\n\n<Finish title="Finish" id="checked" command="ok" />',
      (s) =>
        Effect.gen(function* () {
          const target = (block: string) => ({ session: s.session, block: blockId(block) })
          const actions = (block: string) =>
            Effect.map(s.client.GetBlock(target(block)), (view) => view.actions)
          yield* s.run("done")
          yield* s.run("checked")
          const done = yield* actions("done")
          const again = yield* s.client.RunBlock(target("done"))
          const checked = yield* actions("checked")
          yield* s.client.CloseSession({ session: s.session })
          yield* s.client.ResumeSession({ session: s.session })
          const resumed = yield* actions("done")
          yield* s.client.ResetBlock(target("done"))
          return { done, again, checked, resumed, reset: yield* actions("done") }
        }),
      () => ({ exit: 0 }),
    )
    expect(offered).toEqual({
      done: ["reset"],
      again: { _tag: "Refused", reason: { _tag: "AlreadyDone" } },
      checked: ["run", "reset"],
      resumed: ["reset"],
      reset: ["run"],
    })
  })

  it("tells the trust notice it starts a process only with a final check", async () => {
    const effects = await withSession(
      '<Finish title="Done" id="done" />\n\n<Finish title="Done" id="command" command="true" />\n\n<Finish title="Done" id="path" path="lib.sh" />',
      (s) =>
        Effect.map(s.client.GetDocument({ session: s.session }), ({ blocks }) =>
          blocks.map((block) => (block._tag === "Configured" ? block.effects : undefined)),
        ),
    )
    expect(effects).toEqual([[], ["process"], ["process"]])
  })

  it("names a Reset only with no final check, which is where its Finish can't act again", async () => {
    const [bare, checked] = await withSession(
      '<Finish title="Finish" id="done" />\n\n<Finish title="Finish" id="checked" command="ok" />',
      (s) =>
        Effect.forEach(["done", "checked"], (id) =>
          Effect.map(
            s.client.GetBlock({ session: s.session, block: blockId(id) }),
            (view) => asTask(view).labels,
          ),
        ),
    )
    expect(bare).toEqual({ run: "Finish", running: "Running the final check", reset: "Reset" })
    expect(checked).toEqual({ run: "Finish", running: "Running the final check" })
  })

  it("with a final check, ends by its exit code: 0 passes, 2 is a warning, any other fails", async () => {
    const ends = await withSession(
      ["zero", "two", "three"]
        .map((id) => `<Finish title="Finish" id="${id}" command="${id}" />`)
        .join("\n\n"),
      (s) => Effect.all([s.run("zero"), s.run("two"), s.run("three")]),
      ({ script }) => ({ exit: script.endsWith("zero") ? 0 : script.endsWith("two") ? 2 : 3 }),
    )
    expect(ends).toEqual([
      { _tag: "Done", outcome: "success" },
      { _tag: "Done", outcome: "warning", exitCode: 2 },
      expect.objectContaining({ _tag: "Failed" }),
    ])
    expect(ends[2]).toMatchObject({
      error: { _tag: "TaskFailed", message: "The script exited with code 3.", exitCode: 3 },
    })
  })

  it("gives its final check the variables of a block it names in envFrom, and keeps the outputs it declares", async () => {
    const [env, outputs] = await withSession(
      [
        '<Finish title="Finish" id="first" command="first" />',
        '<Finish title="Finish" id="second" command="second" envFrom={["first"]} outputs={["state"]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          expect(yield* s.status("second")).toMatchObject({ _tag: "Blocked" })
          yield* s.run("first")
          expect(yield* s.run("second")).toEqual({ _tag: "Done", outcome: "success" })
          return [s.spawns[1]?.env, yield* s.client.GetOutputs({ session: s.session })] as const
        }),
      ({ script }) =>
        script.endsWith("first")
          ? { exports: ["FROM_FIRST=ready"] }
          : { outputs: ["state=ready", "undeclared=no"] },
    )
    expect(env).toMatchObject({ FROM_FIRST: "ready" })
    expect(outputs["second"]).toEqual({ state: { _tag: "Shown", value: "ready" } })
  })

  it("gives its final check the login of a credential block it names in envFrom, waiting for its sign-in", async () => {
    const found = Effect.runSync(Deferred.make<void>())
    const [waiting, ended, env] = await withSession(
      [
        '<CloudLogin id="cloud" account="111" role="Admin" />',
        '<Finish title="Finish" id="done" command="verify" envFrom={["cloud"]} />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const before = yield* s.status("done")
          yield* Deferred.succeed(found, undefined)
          yield* unblocked(s, "done")
          return [before, yield* s.run("done"), s.spawns[0]?.env] as const
        }),
      () => ({}),
      { cloud: cloudFoundOnce(found) },
    )
    expect(waiting).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "WaitingFor", block: blockId("cloud"), capability: "env" }],
    })
    expect(ended).toEqual({ _tag: "Done", outcome: "success" })
    expect(env).toMatchObject({ CLOUD_TOKEN: "tok-SECRET" })
  })

  it("gives its final check a value from a form it names in inputsId, through its env, waiting for it to have one", async () => {
    const [waiting, ended, env] = await withSession(
      [
        [
          '<Form id="config">',
          "```yaml",
          "- name: region",
          "  type: string",
          "```",
          "</Form>",
        ].join("\n"),
        '<Finish title="Finish" id="done" inputsId="config" env={{ REGION: "{{ .inputs.region }}" }} command="verify" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const before = yield* s.status("done")
          yield* s.client.SetValues({
            session: s.session,
            block: blockId("config"),
            values: { region: "eu-west-1" },
          })
          yield* s.start("config")
          return [before, yield* s.run("done"), s.spawns[0]?.env] as const
        }),
    )
    expect(waiting).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "EmptyInput", block: blockId("config"), input: "region" }],
    })
    expect(ended).toEqual({ _tag: "Done", outcome: "success" })
    expect(env).toMatchObject({ REGION: "eu-west-1" })
  })

  it("runs its final check as written: a {{ }} in it is text, which makes no error and no wait", async () => {
    const runbook = `<Finish title="Finish" id="f" command='echo "{{ .outputs.nobody.key }}"' />`
    const parsed = parseRunbook(runbook, REGISTRY, { file: RUNBOOK, appVersion: "0.31.0" })
    expect(configErrors(parsed)).toEqual([])
    const [ready, script] = await withSession(runbook, (s) =>
      Effect.gen(function* () {
        const before = yield* s.status("f")
        yield* s.run("f")
        return [before, writtenScript(s.spawns[0])] as const
      }),
    )
    expect(ready).toEqual({ _tag: "Idle" })
    expect(script).toBe('echo "{{ .outputs.nobody.key }}"')
  })

  it("calls its run Finish, and says Running the final check while it runs", async () => {
    const [block, running] = await withSession(
      '<Finish title="Finish" id="f" command="f" />',
      (s) =>
        Effect.gen(function* () {
          const view = yield* s.client.GetBlock({ session: s.session, block: blockId("f") })
          yield* s.start("f")
          yield* spawned(s, 1)
          const whileRunning = yield* s.status("f")
          yield* s.stop("f")
          return [view, whileRunning] as const
        }),
      () => ({ exit: "never" }),
    )
    expect(asTask(block).labels).toEqual({ run: "Finish", running: "Running the final check" })
    expect(running).toEqual({ _tag: "Running" })
  })
})

describe("finishing the session", () => {
  it("finishes it with its first clean pass: not with a warning or a failure, and a Finish with no final check at once", async () => {
    const [warned, failed, passed, status, block] = await withSession(
      ["warns", "fails", "passes"]
        .map((id) => `<Finish title="Finish" id="${id}" command="${id}" />`)
        .join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          const finished = Effect.map(
            s.client.GetSession({ session: s.session }),
            (view) => view.finished,
          )
          yield* s.run("warns")
          const afterWarning = yield* finished
          yield* s.run("fails")
          const afterFailure = yield* finished
          yield* s.run("passes")
          const { blocks } = yield* s.client.GetDocument({ session: s.session })
          return [afterWarning, afterFailure, yield* finished, yield* s.status("passes"), blocks[0]]
        }),
      ({ script }) => ({ exit: script.endsWith("warns") ? 2 : script.endsWith("fails") ? 1 : 0 }),
    )
    expect(warned).toBeUndefined()
    expect(failed).toBeUndefined()
    expect(passed?.block).toBe(blockId("passes"))
    expect(status).toEqual({ _tag: "Done", outcome: "success" })
    expect(block).toMatchObject({ finishesSession: true })

    const atOnce = await withSession('<Finish title="Finish" id="done" />', (s) =>
      Effect.andThen(
        s.run("done"),
        Effect.map(s.client.GetSession({ session: s.session }), (opened) => opened.finished),
      ),
    )
    expect(atOnce?.block).toBe(blockId("done"))
  })

  it("takes no form in its next steps as its own: it is a block of its own, which the Finish does not wait for", async () => {
    const runbook = [
      '<Finish title="Finish" id="done">',
      "",
      '<Form id="next">',
      "```yaml",
      "- name: team",
      "  type: string",
      "```",
      "</Form>",
      "",
      "</Finish>",
    ].join("\n")
    const [placed, status] = await withSession(runbook, (s) =>
      Effect.gen(function* () {
        const { blocks } = yield* s.client.GetDocument({ session: s.session })
        return [blocks, yield* s.status("done")] as const
      }),
    )
    expect(placed.map((b) => [b.tag, "nestedIn" in b, b._tag === "Configured" && b.step])).toEqual([
      ["Finish", false, true],
      ["Form", false, true],
    ])
    expect(status).toEqual({ _tag: "Idle" })
  })
})

describe("what it shows", () => {
  it("shows its successMessage filled, and no other prop to its view; nothing waits for what it reads", async () => {
    const runbook = [
      '<Finish title="Finish" id="first" command="first" outputs={["url"]} />',
      '<Finish title="Finish" id="done" command="done" successMessage="Live at **{{ .outputs.first.url }}**" />',
    ].join("\n\n")
    const [sent, before, filled] = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          const { blocks } = yield* s.client.GetDocument({ session: s.session })
          const status = yield* s.status("done")
          yield* s.run("first")
          const { shown } = yield* s.client.GetSession({ session: s.session })
          return [
            blocks.map((b) => (b._tag === "Configured" ? b.props : undefined)),
            status,
            shown.find((one) => one.index === 1),
          ] as const
        }),
      ({ script }) => (script.endsWith("first") ? { outputs: ["url=https://web.test"] } : {}),
    )
    expect(sent[1]).toEqual({
      title: "Finish",
      command: "done",
      successMessage: "Live at **{{ .outputs.first.url }}**",
    })
    expect(before).toEqual({ _tag: "Idle" })
    const forView = viewPropsSchema(finish)
    expect(forView && Schema.decodeUnknownSync(forView)(filled?.props)).toEqual({
      successMessage: "Live at **https://web.test**",
    })
    expect(JSON.stringify(filled?.markdown?.successMessage)).toContain('"value":"https://web.test"')
  })

  it("names its warnMessage, failMessage and runningMessage its messages, filled, and nothing waits for what they read", async () => {
    const runbook = [
      '<Finish title="Finish" id="first" command="first" outputs={["url"]} />',
      [
        '<Finish title="Finish" id="done" command="done"',
        '  warnMessage="Live at **{{ .outputs.first.url }}**, with a warning"',
        '  failMessage="Not live at {{ .outputs.first.url }}"',
        '  runningMessage="Checking {{ .outputs.first.url }}" />',
      ].join("\n"),
    ].join("\n\n")
    const [block, before, filled] = await withSession(
      runbook,
      (s) =>
        Effect.gen(function* () {
          const { blocks } = yield* s.client.GetDocument({ session: s.session })
          const idle = yield* s.status("done")
          yield* s.run("first")
          const session = yield* s.client.GetSession({ session: s.session })
          return [blocks[1], idle, session.shown.find((one) => one.index === 1)] as const
        }),
      ({ script }) => (script.endsWith("first") ? { outputs: ["url=https://web.test"] } : {}),
    )
    expect(block).toMatchObject({
      messages: { warning: "warnMessage", failure: "failMessage", running: "runningMessage" },
    })
    expect(before).toEqual({ _tag: "Idle" })
    expect(filled?.props).toMatchObject({
      warnMessage: "Live at **https://web.test**, with a warning",
      failMessage: "Not live at https://web.test",
      runningMessage: "Checking https://web.test",
    })
    expect(JSON.stringify(filled?.markdown?.warnMessage)).toContain('"value":"https://web.test"')
  })
})

describe("running alone", () => {
  const held = (block: string, runsAlone: "running" | "waiting") =>
    ({ _tag: "Blocked", by: [{ _tag: "Exclusive", block: blockId(block), runsAlone }] }) as const

  it("with `exclusive`, holds every other block that runs commands while it runs, and waits for one that is running", async () => {
    const seen = await withSession(
      [
        '<Finish title="Finish" id="alone" exclusive command="alone" />',
        '<Finish title="Finish" id="probe" command="probe" />',
      ].join("\n\n"),
      (s) =>
        Effect.gen(function* () {
          yield* s.start("alone")
          yield* spawned(s, 1)
          const whileAlone = yield* s.status("probe")
          yield* s.stop("alone")
          yield* s.start("probe")
          yield* spawned(s, 2)
          const whileProbing = yield* s.client.RunBlock({
            session: s.session,
            block: blockId("alone"),
          })
          yield* s.stop("probe")
          return { whileAlone, whileProbing }
        }),
      () => ({ exit: "never" }),
    )
    expect(seen.whileAlone).toEqual(held("alone", "running"))
    expect(seen.whileProbing).toEqual({ _tag: "Refused", reason: held("probe", "waiting") })
  })
})

describe("a finish that cannot run", () => {
  it("says a script file it names that doesn't exist is not found, in words a test's error_contains may hold", async () => {
    const loaded = await Effect.runPromise(
      Effect.provideService(
        loadRunbook(RUNBOOK, REGISTRY, { appVersion: "0.31.0" }),
        FileSystem,
        testFileSystem({ [RUNBOOK]: '<Finish title="Finish" id="gone" path="gone.sh" />' }, [
          "/rb",
        ]),
      ),
    )
    expect(configErrors(loaded).map((error) => [error.code, error.message])).toEqual([
      [
        "badFile",
        '`path` on <Finish id="gone"> names gone.sh: script file not found. The path is relative to the runbook\'s folder.',
      ],
    ])
  })

  it("is a configuration error, saying what to change: with both scripts, a bad prop, or no title with text in it; it takes the messages it shows and no final check", () => {
    const runbook = [
      '<Finish title="Finish" id="both" command="x" path="a.sh" />',
      '<Finish title="Finish" id="slow" command="x" timeoutMs={0} />',
      '<Finish title="Finish" id="warned" warnMessage={2} />',
      '<Finish title="Finish" id="neither" />',
      '<Finish title="Finish" id="said" successMessage="Fine" warnMessage="Low" failMessage="Bad" runningMessage="Looking" />',
      '<Finish id="untitled" />',
      '<Finish title="  " id="blank" />',
    ].join("\n\n")
    const errors = configErrors(
      parseRunbook(runbook, REGISTRY, { file: RUNBOOK, appVersion: "0.31.0" }),
    )
    expect(errors.map((e) => [e.code, e.location.span.start.line])).toEqual([
      ["badProp", 1],
      ["badProp", 3],
      ["badProp", 5],
      ["badProp", 11],
      ["badProp", 13],
    ])
    expect(errors.map((e) => e.message)).toEqual([
      expect.stringContaining("set `command` or `path`, not both"),
      expect.stringContaining("the `timeoutMs` prop of <Finish>"),
      expect.stringContaining("the `warnMessage` prop of <Finish>"),
      "<Finish> needs the `title` prop.",
      'the `title` prop of <Finish>: it holds no text: name it, such as title="Finish this runbook"',
    ])
  })
})

describe("in instruction mode", () => {
  const reads = {
    values: new Map([["token", Redacted.make<FieldValue>("fake-secret-7d2e")]]),
    outputs: new Map(),
    files: new Map([["checks/final.sh", "#!/usr/bin/env bash\ncurl --fail localhost"]]),
    sensitive: { values: new Set<string>(), outputs: new Map() },
    fileBytes: new Map(),
  }

  it("says to run the final check, or the final check script, as the runbook was trusted with it, and shows no value it reads", () => {
    const path = Schema.decodeSync(RunbookPath)("checks/final.sh")
    expect(finish.instruction({ title: "Finish", path }, reads)).toEqual([
      { kind: "text", markdown: "Run this final check script:" },
      { kind: "code", language: "bash", code: "#!/usr/bin/env bash\ncurl --fail localhost" },
    ])
    expect(finish.instruction({ title: "Finish", command: "test -f done.txt" }, reads)).toEqual([
      { kind: "text", markdown: "Run this final check:" },
      { kind: "code", language: "bash", code: "test -f done.txt" },
    ])
  })

  it("says nothing to run for a finish with no final check", () => {
    expect(finish.instruction({ title: "Finish" }, reads)).toEqual([])
  })
})

describe("its script file", () => {
  // It names its file in `scripts` alone, so only the parser puts the file under the hash; a change must move it.
  const hashOf = async (script: string) => {
    const loaded = await Effect.runPromise(
      loadRunbook(RUNBOOK, REGISTRY, { appVersion: "0.31.0" }).pipe(
        Effect.provide(
          Layer.succeed(
            FileSystem,
            testFileSystem(
              { [RUNBOOK]: '<Finish id="x" title="Done" path="a.sh" />', "/rb/a.sh": script },
              ["/rb"],
            ),
          ),
        ),
      ),
    )
    if (loaded._tag !== "Parsed") throw new Error("the runbook did not parse")
    return loaded.document.hash.combined
  }

  it("moves the document's hash when it changes", async () => {
    expect(await hashOf("echo one\n")).not.toEqual(await hashOf("echo two\n"))
    expect(await hashOf("echo one\n")).toEqual(await hashOf("echo one\n"))
  })
})

describe("an output another block reads that it doesn't declare", () => {
  it("says to add its outputs prop with the name, and to write the longer list when it declares some", () => {
    const messageOf = (producer: string) =>
      configErrors(
        parseRunbook(
          [producer, '<Run id="r" command="use" env={{ A: "{{ .outputs.step.tag }}" }} />'].join(
            "\n\n",
          ),
          REGISTRY,
          { file: RUNBOOK, appVersion: "0.31.0" },
        ),
      )
        .filter((error) => error.code === "undeclaredOutput")
        .map((error) => error.message)
    expect(messageOf('<Finish id="step" title="Done" command="x" />')).toEqual([
      '<Finish id="step"> doesn\'t declare `tag`, which other blocks read. It declares no outputs. To declare it, add `outputs={["tag"]}` to <Finish id="step">.',
    ])
    expect(messageOf('<Finish id="step" title="Done" command="x" outputs={["path"]} />')).toEqual([
      '<Finish id="step"> doesn\'t declare `tag`, which other blocks read. It declares: `path`. To declare it, write `outputs={["path", "tag"]}` on <Finish id="step">.',
    ])
  })
})
