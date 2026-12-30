import { describe, expect, it } from "bun:test"
import { Array as Arr, Deferred, Effect, Fiber, Layer, Schema, Stream } from "effect"
import { ONLY_MARKS_DONE, BlockId, defineTask, RunbookPath } from "@runbooks/blocks-core/contract"
import type { ContentHash } from "../document/contentHash.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { type Hold, makeHold } from "../test-utils/TestSessionDatabase.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asTask } from "../test-utils/views.ts"
import { Engine, RunbookReloads } from "./engine.ts"
import { Caller } from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)
const toPath = Schema.decodeSync(RunbookPath)

const ScriptProps = Schema.Struct({
  command: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(RunbookPath),
  teardown: Schema.optionalKey(RunbookPath),
  shell: Schema.optionalKey(Schema.String),
})

const sourcesOf = (p: typeof ScriptProps.Type) => {
  const sources = [
    ...(p.command === undefined ? [] : [{ _tag: "Prop", prop: "command" } as const]),
    ...(p.path === undefined ? [] : [{ _tag: "File", path: p.path } as const]),
    ...(p.teardown === undefined ? [] : [{ _tag: "File", path: p.teardown } as const]),
  ]
  return Arr.isReadonlyArrayNonEmpty(sources) ? sources : ONLY_MARKS_DONE
}

const script = defineTask({
  name: "Script",
  since: "0.1.0",
  class: "task",
  props: ScriptProps,
  children: { kind: "none" },
  references: {},
  runbookFiles: (p) => [
    ...(p.path === undefined ? [] : [p.path]),
    ...(p.teardown === undefined ? [] : [p.teardown]),
  ],
  scripts: {
    sources: sourcesOf,
    language: (p, text) =>
      p.shell ?? (text.startsWith("#!/usr/bin/env python3") ? "python3" : "bash"),
  },
  effects: ["process"],
  outputs: () => ({}),
  run: () => Stream.empty,
  instruction: () => [],
})

const unnamed = defineTask({ ...script, name: "Unnamed", scripts: { sources: sourcesOf } })

const scriptsOnly = defineTask({
  ...script,
  name: "ScriptsOnly",
  outputs: () => ({ script: { sensitive: false } }),
  run: (p, input) =>
    Stream.make({
      _tag: "Output",
      key: "script",
      value: (p.path === undefined ? undefined : input.files.get(p.path)) ?? "(none)",
    } as const),
})

const slowToStop = (stopping: Hold) =>
  defineTask({
    ...script,
    name: "Slow",
    run: () =>
      Stream.fromEffectDrain(
        Effect.never.pipe(
          Effect.onInterrupt(() =>
            Effect.andThen(
              Deferred.succeed(stopping.reached, undefined),
              Deferred.await(stopping.release),
            ),
          ),
        ),
      ),
  })

const registryWith = (stopping: Hold) => ({
  ...TOY_REGISTRY,
  Script: script,
  Unnamed: unnamed,
  ScriptsOnly: scriptsOnly,
  Slow: slowToStop(stopping),
})

const withEngine = <A, E>(
  runbook: string,
  program: Effect.Effect<A, E, Engine | RunbookReloads | Caller | FileSystem>,
  files: Readonly<Record<string, string>> = {},
  stopping: Hold = makeHold(),
): Promise<A> =>
  Effect.runPromise(
    program.pipe(
      Effect.provide(
        Engine.layer({
          registry: registryWith(stopping),
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
        }),
      ),
      Effect.provide(testCredentialProviders({}, [])),
      Effect.provide(testSettingsStore()),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(makeTestGitClient()),
      Effect.provide(testSessionStore()),
      Effect.provide(
        Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook, ...files }, ["/rb"])),
      ),
      Effect.provideService(Caller, { origin: "person" }),
    ),
  )

const opened = Effect.gen(function* () {
  const engine = yield* Engine
  const files = yield* FileSystem
  const result = yield* engine.openSession({ path: RUNBOOK })
  if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
  const { session, trust } = result.session
  const target = (block: string) => ({ session, block: blockId(block) })
  return {
    session,
    scriptFiles: (block: string) => engine.getScriptFiles(target(block)),
    block: (block: string) => engine.getBlock(target(block)),
    document: engine.getDocument({ session }),
    set: (block: string, values: Readonly<Record<string, string>>) =>
      engine.setValues({ ...target(block), values }),
    trust: engine.trustSession({ session, hash: trust.hash }),
    run: (block: string) => engine.runBlock(target(block)),
    cancel: (block: string) => engine.cancelBlock(target(block)),
    write: (file: string, text: string) => files.writeFile(file, text),
    save: (text: string) =>
      Effect.andThen(
        files.writeFile(RUNBOOK, text),
        Effect.flatMap(RunbookReloads, (reloads) => reloads.reload(session, "read", "watcher")),
      ),
    seen: (...paths: ReadonlyArray<string>) =>
      Effect.flatMap(RunbookReloads, (reloads) =>
        reloads.filesChanged(
          session,
          paths.map((path) => toPath(path)),
        ),
      ),
    reloadFiles: (block: string, hash: ContentHash) =>
      engine.reloadFiles({ ...target(block), hash }),
  }
})

const runbookOf = (...blocks: ReadonlyArray<string>) => blocks.join("\n\n")

const fileAt = (path: string, language: string, text: string) => ({
  path: toPath(path),
  language,
  text,
})

describe("a block's script files", () => {
  it("each move the document's hash when they change, though `runbookFiles` leaves them out", async () => {
    const hashWith = (deploy: string, teardown: string) =>
      withEngine(
        runbookOf('<ScriptsOnly id="deploy" path="deploy.sh" teardown="teardown.sh" />'),
        Effect.flatMap(opened, (rb) => Effect.map(rb.document, (document) => document.hash)),
        { "/rb/deploy.sh": deploy, "/rb/teardown.sh": teardown },
      )
    const first = await hashWith("echo v1\n", "echo t1\n")
    expect(await hashWith("echo v1\n", "echo t1\n")).toEqual(first)
    expect(await hashWith("echo v2\n", "echo t1\n")).not.toEqual(first)
    expect(await hashWith("echo v1\n", "echo t2\n")).not.toEqual(first)
  })

  it("are files the block names, read and hashed with the runbook, though `runbookFiles` leaves them out", async () => {
    await withEngine(
      runbookOf('<ScriptsOnly id="deploy" path="deploy.sh" />'),
      Effect.gen(function* () {
        const rb = yield* opened
        expect(yield* rb.scriptFiles("deploy")).toEqual({
          document: (yield* rb.document).hash,
          files: [fileAt("deploy.sh", "bash", "echo v1\n")],
        })
        yield* rb.trust
        yield* rb.run("deploy")
        yield* Effect.flatMap(Engine, (engine) =>
          engine.waitForBlock({
            session: rb.session,
            block: blockId("deploy"),
            timeoutMillis: 5_000,
          }),
        )
        expect(asTask(yield* rb.block("deploy")).outputs).toEqual({
          script: { _tag: "Shown", value: "echo v1\n" },
        })
        yield* rb.write("/rb/deploy.sh", "echo v2\n")
        yield* rb.seen("deploy.sh")
        expect((yield* rb.block("deploy")).filesOnDisk).toBeDefined()
      }),
      { "/rb/deploy.sh": "echo v1\n" },
    )
    await withEngine(
      runbookOf('<ScriptsOnly id="deploy" path="missing.sh" />'),
      Effect.gen(function* () {
        const rb = yield* opened
        const blocks = (yield* rb.document).blocks
        expect(
          blocks.map((b) => (b._tag === "Misconfigured" ? b.errors.map((e) => e.code) : [])),
        ).toEqual([["badFile"]])
      }),
    )
  })

  it("are the text the session holds of a file, while the file differs on disk, and the file's new text once a person reloads it", () =>
    withEngine(
      runbookOf('<Script id="deploy" path="deploy.sh" />'),
      Effect.gen(function* () {
        const rb = yield* opened
        const first = (yield* rb.document).hash
        const held = { document: first, files: [fileAt("deploy.sh", "bash", "echo v1\n")] }
        expect(yield* rb.scriptFiles("deploy")).toEqual(held)

        yield* rb.write("/rb/deploy.sh", "#!/usr/bin/env python3\nprint('v2')\n")
        yield* rb.seen("deploy.sh")
        const shown = (yield* rb.block("deploy")).filesOnDisk
        if (shown === undefined) throw new Error("deploy shows no files on disk")
        expect(yield* rb.scriptFiles("deploy")).toEqual(held)

        expect(yield* rb.reloadFiles("deploy", shown.hash)).toEqual({ _tag: "Reloaded" })
        const second = (yield* rb.document).hash
        expect(second).not.toBe(first)
        expect(yield* rb.scriptFiles("deploy")).toEqual({
          document: second,
          files: [fileAt("deploy.sh", "python3", "#!/usr/bin/env python3\nprint('v2')\n")],
        })
      }),
      { "/rb/deploy.sh": "echo v1\n" },
    ))

  it("give a file's `{{ }}` byte for byte, never rendered with the values it would read", () =>
    withEngine(
      runbookOf(
        ['<Form id="config">', "```yaml", "- name: token", "  type: string", "```", "</Form>"].join(
          "\n",
        ),
        '<Script id="greet" inputsId="config" path="greet.sh" />',
      ),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.set("config", { token: "tok-SECRET" })
        const { files } = yield* rb.scriptFiles("greet")
        expect(files.map(({ text }) => text)).toEqual([
          "echo {{ .inputs.token }} {{.inputs.token}}\n",
        ])
        expect(JSON.stringify(files)).not.toContain("tok-SECRET")
      }),
      { "/rb/greet.sh": "echo {{ .inputs.token }} {{.inputs.token}}\n" },
    ))

  it("are only files, in the block's order, never an inline script, which the document's props hold, and the document names each without its text", () =>
    withEngine(
      runbookOf(
        '<Script id="both" teardown="after.sh" command="echo inline" path="both.sh" shell="zsh" />',
        '<Unnamed id="plain" path="plain.sh" />',
        '<Script id="inline" command="echo inline" />',
      ),
      Effect.gen(function* () {
        const rb = yield* opened
        const document = yield* rb.document
        expect(yield* rb.scriptFiles("both")).toEqual({
          document: document.hash,
          files: [
            fileAt("both.sh", "zsh", "echo file\n"),
            fileAt("after.sh", "zsh", "echo after\n"),
          ],
        })
        expect((yield* rb.scriptFiles("plain")).files).toEqual([
          fileAt("plain.sh", "text", "echo plain\n"),
        ])
        expect(yield* rb.scriptFiles("inline")).toEqual({ document: document.hash, files: [] })
        const [both, plain, inline] = document.blocks
        expect(both).toMatchObject({
          _tag: "Configured",
          scriptFiles: ["both.sh", "after.sh"],
          props: { command: "echo inline" },
        })
        expect(plain).toMatchObject({ scriptFiles: ["plain.sh"] })
        expect(inline).toMatchObject({ _tag: "Configured", props: { command: "echo inline" } })
        expect(inline).not.toHaveProperty("scriptFiles")
        expect(JSON.stringify(document.blocks)).not.toContain("echo file")
      }),
      {
        "/rb/both.sh": "echo file\n",
        "/rb/after.sh": "echo after\n",
        "/rb/plain.sh": "echo plain\n",
      },
    ))

  it("are none for a block that declares none, or one that is misconfigured, which the document names no files for", () =>
    withEngine(
      runbookOf(
        '<Run id="toy" command="echo toy" />',
        '<Script id="none" />',
        '<Script id="broken" path="broken.sh" shell={3} />',
      ),
      Effect.gen(function* () {
        const rb = yield* opened
        const document = yield* rb.document
        for (const block of ["toy", "none", "broken"])
          expect(yield* rb.scriptFiles(block)).toEqual({ document: document.hash, files: [] })
        expect(document.blocks.map((block) => block._tag)).toEqual([
          "Configured",
          "Configured",
          "Misconfigured",
        ])
        for (const block of document.blocks) expect(block).not.toHaveProperty("scriptFiles")
      }),
      { "/rb/broken.sh": "echo broken\n" },
    ))

  it("name a block the session lacks", () =>
    withEngine(
      runbookOf('<Script id="greet" command="echo hi" />'),
      Effect.gen(function* () {
        const rb = yield* opened
        expect(yield* Effect.flip(rb.scriptFiles("gone"))).toMatchObject({
          _tag: "UnknownBlock",
          session: rb.session,
          block: "gone",
        })
      }),
    ))

  it("come from the document the session holds now, by its hash, once it reloads its runbook", () =>
    withEngine(
      runbookOf('<Script id="greet" path="before.sh" />'),
      Effect.gen(function* () {
        const rb = yield* opened
        expect((yield* rb.scriptFiles("greet")).document).toBe((yield* rb.document).hash)
        yield* rb.write("/rb/added.sh", "echo added\n")
        yield* rb.save(
          runbookOf(
            '<Script id="greet" path="after.sh" />',
            '<Script id="added" path="added.sh" />',
          ),
        )
        const document = yield* rb.document
        expect(yield* rb.scriptFiles("greet")).toEqual({
          document: document.hash,
          files: [fileAt("after.sh", "bash", "echo after\n")],
        })
        expect(document.blocks[1]).toMatchObject({ scriptFiles: ["added.sh"] })
        expect((yield* rb.scriptFiles("added")).files).toEqual([
          fileAt("added.sh", "bash", "echo added\n"),
        ])
      }),
      { "/rb/before.sh": "echo before\n", "/rb/after.sh": "echo after\n" },
    ))

  it("are read while a locked operation waits, such as a stop waiting for its run to end", async () => {
    const stopping = makeHold()
    await withEngine(
      runbookOf('<Slow id="slow" path="slow.sh" />'),
      Effect.gen(function* () {
        const rb = yield* opened
        yield* rb.trust
        yield* rb.run("slow")
        const cancelling = yield* Effect.forkChild(rb.cancel("slow"))
        yield* Deferred.await(stopping.reached)
        const read = yield* rb
          .scriptFiles("slow")
          .pipe(
            Effect.timeout("1 second"),
            Effect.ensuring(Deferred.succeed(stopping.release, undefined)),
          )
        expect(read.files).toEqual([fileAt("slow.sh", "bash", "echo slow\n")])
        expect(yield* Fiber.join(cancelling)).toBe("cancelled")
      }),
      { "/rb/slow.sh": "echo slow\n" },
      stopping,
    )
  })
})
