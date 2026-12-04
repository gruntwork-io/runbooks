import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Schema, Stream } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { FileSystem, type FileSystemShape } from "../services/FileSystem.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import {
  type MemorySessionDatabase,
  makeHold,
  memorySessionDatabase,
} from "../test-utils/TestSessionDatabase.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { Engine } from "./engine.ts"
import {
  type BlockView,
  Caller,
  type EventEnvelope,
  type SessionView,
  type ViewDataView,
} from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

/** Each folder a read listed, in order. */
type Reads = string[]

/**
 * Holds a read's listing of one folder until `open`: `done` once the
 * listing returned, `stopped` once the read was interrupted where it waited.
 */
interface Gate {
  readonly open: Deferred.Deferred<void>
  readonly done: Deferred.Deferred<void>
  readonly stopped: Deferred.Deferred<void>
}

const makeGate = (): Gate => ({
  open: Deferred.makeUnsafe(),
  done: Deferred.makeUnsafe(),
  stopped: Deferred.makeUnsafe(),
})

/**
 * Runs `program` against an engine over an in-memory file system holding
 * `runbook` and `files`, with `links` as symbolic links, saving to
 * `database`. Each folder listed is noted in `reads`; a read of a folder
 * `gates` holds when it is read waits for it.
 */
const withFolders = <A, E>(
  runbook: string,
  files: Readonly<Record<string, string>>,
  program: (fs: FileSystemShape, reads: Reads) => Effect.Effect<A, E, Engine | Caller>,
  {
    links = {},
    gates = {},
    database = memorySessionDatabase(),
  }: {
    readonly links?: Readonly<Record<string, string>>
    readonly gates?: Readonly<Record<string, Gate>>
    readonly database?: MemorySessionDatabase
  } = {},
): Promise<A> => {
  const inner = testFileSystem({ [RUNBOOK]: runbook, ...files }, [], links)
  const reads: Reads = []
  const fs: FileSystemShape = {
    ...inner,
    readdirWithTypes: (path) => {
      const gate = gates[path]
      const noted = Effect.sync(() => reads.push(path))
      return gate === undefined
        ? Effect.andThen(noted, inner.readdirWithTypes(path))
        : Effect.andThen(
            Effect.andThen(noted, Deferred.await(gate.open)),
            inner.readdirWithTypes(path),
          ).pipe(
            Effect.tap(() => Deferred.succeed(gate.done, undefined)),
            Effect.onInterrupt(() => Deferred.succeed(gate.stopped, undefined)),
          )
    },
  }
  return Effect.runPromise(
    program(fs, reads).pipe(
      Effect.provide(
        Engine.layer({
          registry: TOY_REGISTRY,
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
        }),
      ),
      Effect.provide(testCredentialProviders({}, [])),
      Effect.provide(testSettingsStore({})),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(makeTestGitClient()),
      Effect.provide(testSessionStore({ database })),
      Effect.provide(Layer.succeed(FileSystem, fs)),
      Effect.provideService(Caller, { origin: "person" }),
    ),
  )
}

/** What `get` gives once `done` holds of it, polling each millisecond. Dies after five seconds. */
const eventually = <A, B extends A, E, R>(
  get: Effect.Effect<A, E, R>,
  done: (got: A) => got is B,
): Effect.Effect<B, E, R> =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 5000; tries++) {
      const got = yield* get
      if (done(got)) return got
      yield* Effect.sleep("1 millis")
    }
    return yield* Effect.die(new Error("It never came."))
  })

/**
 * The view data of `view`, which the test made a display block's, a form's
 * or a task's: a credential block reads none.
 */
const viewDataOf = (view: BlockView) => {
  if (view.class === "credential")
    throw new Error(`Expected ${view.block} to read view data, not to be a credential block.`)
  return view.viewData
}

const commandsFor = (view: SessionView) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const { session } = view
    const target = (block: string) => ({ session, block: blockId(block) })
    const viewData = (block: string) => Effect.map(engine.getBlock(target(block)), viewDataOf)
    return {
      session,
      trust: engine.trustSession({ session, hash: view.trust.hash }),
      run: (block: string) => engine.runBlock(target(block)),
      wait: (block: string) => engine.waitForBlock({ ...target(block), timeoutMillis: 5000 }),
      reset: (block: string) => engine.resetBlock(target(block)),
      reload: engine.reloadRunbook(session, "read"),
      set: (block: string, path: string) =>
        engine.setValues({ ...target(block), values: { path } }),
      document: engine.getDocument({ session }),
      viewData,
      /** The block's view data once it lists the folders of `path`. */
      listed: (block: string, path: string) =>
        eventually(
          viewData(block),
          (got): got is Extract<ViewDataView, { readonly _tag: "Read" }> =>
            got?._tag === "Read" &&
            typeof got.data === "object" &&
            got.data !== null &&
            "path" in got.data &&
            got.data["path"] === path,
        ),
      /** Collects the whole event log; join it after `close`. */
      record: Effect.forkChild(Stream.runCollect(engine.events({ session }))),
      close: engine.closeSession({ session }),
    }
  })

const open = Effect.gen(function* () {
  const engine = yield* Engine
  const result = yield* engine.openSession({ path: RUNBOOK })
  if (result._tag !== "Opened") throw new Error(result.errors.map((e) => e.message).join("\n"))
  return yield* commandsFor(result.session)
})

/** What the toy Picker's read gives for `path`: the folders it lists there. */
const listed = (
  path: string,
  folders: ReadonlyArray<string>,
): Extract<ViewDataView, { readonly _tag: "Read" }> => ({
  _tag: "Read",
  data: { _tag: "Listed", path, folders },
})

/** The view data each `ShownChanged` of a recorded log says the block at `index` has, in order. */
const viewDataChanged = (log: Iterable<EventEnvelope>, index: number) =>
  Array.from(log).flatMap(({ event }) =>
    event._tag === "ShownChanged" && event.shown.index === index ? [event.shown.viewData] : [],
  )

/** A runbook folder whose `envs` holds environments, regions and stacks. */
const ENVS = {
  "/rb/envs/prod/us-east-1/vpc/main.tf": "",
  "/rb/envs/prod/us-west-2/app.tf": "",
  "/rb/envs/prod/notes.txt": "",
  "/rb/envs/dev/main.tf": "",
  "/rb/envs/Zeta/main.tf": "",
  "/rb/envs/.git/config": "",
  "/rb/envs/readme.md": "",
}

describe("a form's view data", () => {
  it("is read only once the session is trusted, as the document says a read may be, though a form has no effect", async () => {
    await withFolders('<Picker id="pick" root="envs" />', ENVS, (_fs, reads) =>
      Effect.gen(function* () {
        const rb = yield* open
        const { blocks } = yield* rb.document
        expect(blocks[0]).toMatchObject({
          _tag: "Configured",
          class: "form",
          effects: [],
          viewDataDoes: "list the folders under its root folder",
        })
        yield* rb.set("pick", "prod")
        expect(yield* rb.viewData("pick")).toBeUndefined()
        expect(reads).toEqual([])

        yield* rb.trust
        expect((yield* rb.listed("pick", "prod")).data).toMatchObject({
          folders: expect.arrayContaining(["us-east-1", "us-west-2"]),
        })
        expect(reads).toEqual(["/rb/envs/prod"])
      }),
    )
  })

  it("gets the repository its reference names once the block that makes it is done, and none once that block is reset", async () => {
    await withFolders(
      [
        '<Clone id="repo" url="https://example.com/infra.git" />',
        '<Picker id="pick" from="repo" />',
      ].join("\n\n"),
      {},
      (fs) =>
        Effect.gen(function* () {
          const rb = yield* open
          const recording = yield* rb.record
          yield* Effect.orDie(fs.writeFile(`/work/${rb.session}/infra/live/main.tf`, ""))
          yield* rb.trust
          const none: ViewDataView = { _tag: "Read", data: { _tag: "NoRepository" } }
          expect(
            yield* eventually(
              rb.viewData("pick"),
              (got): got is ViewDataView => got?._tag === "Read",
            ),
          ).toEqual(none)
          yield* rb.run("repo")
          yield* rb.wait("repo")
          expect(yield* rb.listed("pick", "")).toEqual(listed("", ["live"]))
          yield* rb.reset("repo")
          expect(
            yield* eventually(
              rb.viewData("pick"),
              (got): got is ViewDataView => JSON.stringify(got) === JSON.stringify(none),
            ),
          ).toEqual(none)
          yield* rb.close
          // Reading, no repository, the repository's folders, then none again.
          expect(viewDataChanged(yield* Fiber.join(recording), 1)).toEqual([
            { _tag: "Reading" },
            none,
            listed("", ["live"]),
            none,
          ])
        }),
    )
  })

  it("keeps one read for each form: a newer one interrupts the one before, which reads no further", async () => {
    const gate = makeGate()
    await withFolders(
      '<Picker id="pick" root="envs" />',
      ENVS,
      (_fs, reads) =>
        Effect.gen(function* () {
          const rb = yield* open
          const recording = yield* rb.record
          yield* rb.trust
          yield* rb.listed("pick", "")
          // Its read waits at prod, while the field moves on to dev.
          yield* rb.set("pick", "prod")
          yield* eventually(
            Effect.sync(() => reads.includes("/rb/envs/prod")),
            (read): read is true => read,
          )
          yield* rb.set("pick", "dev")
          const dev = listed("dev", [])
          expect(yield* rb.listed("pick", "dev")).toEqual(dev)
          // Prod's read was interrupted where it waited: let go, its listing never ends.
          yield* Deferred.await(gate.stopped)
          yield* Deferred.succeed(gate.open, undefined)
          yield* Effect.sleep("10 millis")
          expect(yield* Deferred.isDone(gate.done)).toBe(false)
          expect(yield* rb.viewData("pick")).toEqual(dev)
          yield* rb.close
          // The root's folders, then dev's: never prod's.
          expect(viewDataChanged(yield* Fiber.join(recording), 0)).toEqual([
            { _tag: "Reading" },
            listed("", [".git", "Zeta", "dev", "prod"]),
            dev,
          ])
        }),
      { gates: { "/rb/envs/prod": gate } },
    )
  })

  it("drops a read that ended after its form asked for another, before the newer one began", async () => {
    const gate = makeGate()
    const database = memorySessionDatabase()
    const saving = makeHold()
    await withFolders(
      '<Picker id="pick" root="envs" />',
      ENVS,
      (_fs, reads) =>
        Effect.gen(function* () {
          const rb = yield* open
          const recording = yield* rb.record
          yield* rb.trust
          yield* rb.listed("pick", "")
          yield* rb.set("pick", "prod")
          yield* eventually(
            Effect.sync(() => reads.includes("/rb/envs/prod")),
            (read): read is true => read,
          )
          // The field moves on to dev, and its save waits on a slow disk, so
          // dev's read has not begun when prod's ends: the session drops it.
          database.holding.set("putEvent", saving)
          const moving = yield* Effect.forkChild(rb.set("pick", "dev"))
          yield* Deferred.await(saving.reached)
          database.holding.delete("putEvent")
          yield* Deferred.succeed(gate.open, undefined)
          yield* Deferred.await(gate.done)
          // Prod's read has only to send, which a timer's turn gives it room to.
          yield* Effect.sleep("10 millis")
          yield* Deferred.succeed(saving.release, undefined)
          yield* Fiber.join(moving)
          expect(yield* rb.listed("pick", "dev")).toEqual(listed("dev", []))
          yield* rb.close
          // Never prod's.
          const paths = viewDataChanged(yield* Fiber.join(recording), 0).flatMap((shown) =>
            shown?._tag === "Read" &&
            typeof shown.data === "object" &&
            shown.data !== null &&
            "path" in shown.data
              ? [shown.data["path"]]
              : [],
          )
          expect(paths).toEqual(["", "dev"])
        }),
      { gates: { "/rb/envs/prod": gate }, database },
    )
  })

  it("stops a form's read when a reload takes the form away, and gives its view data to no block in its place", async () => {
    const gate = makeGate()
    await withFolders(
      '<Picker id="pick" root="envs" />',
      ENVS,
      (fs, reads) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.listed("pick", "")
          yield* rb.set("pick", "prod")
          yield* eventually(
            Effect.sync(() => reads.includes("/rb/envs/prod")),
            (read): read is true => read,
          )
          yield* Effect.orDie(fs.writeFile(RUNBOOK, '<Note id="note" title="Nothing to pick." />'))
          yield* rb.reload
          yield* Deferred.await(gate.stopped)
          yield* Deferred.succeed(gate.open, undefined)
          yield* Effect.sleep("10 millis")
          expect(yield* Deferred.isDone(gate.done)).toBe(false)
          expect(yield* rb.viewData("note")).toBeUndefined()
        }),
      { gates: { "/rb/envs/prod": gate } },
    )
  })

  it("is read again when a reload changes the form's props, and not when it changes nothing the form reads", async () => {
    await withFolders('<Picker id="pick" root="envs" />', ENVS, (fs, reads) =>
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("pick", "prod")
        yield* rb.listed("pick", "prod")
        const before = reads.length
        yield* Effect.orDie(fs.writeFile(RUNBOOK, '<Picker id="pick" root="envs" />\n\nMore.'))
        yield* rb.reload
        yield* Effect.sleep("300 millis")
        expect(reads.slice(before)).toEqual([])
        yield* Effect.orDie(fs.writeFile(RUNBOOK, '<Picker id="pick" root="envs/prod" />'))
        yield* rb.reload
        expect(yield* rb.listed("pick", "prod")).toEqual(listed("prod", []))
        expect(reads.slice(before)).toEqual(["/rb/envs/prod/prod"])
      }),
    )
  })

  it("gets a sensitive field's value as `<redacted>`, never in clear: every client is sent what it gives", async () => {
    await withFolders(
      '<Picker id="secret" root="vault" secret />',
      { ...ENVS, "/rb/vault/team/key.txt": "" },
      (_fs, reads) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.set("secret", "team")
          expect(
            yield* eventually(
              rb.viewData("secret"),
              (got): got is ViewDataView =>
                got?._tag === "Read" && JSON.stringify(got).includes("redacted"),
            ),
          ).toEqual(listed("<redacted>", []))
          expect(reads).toEqual(["/rb/vault", "/rb/vault/<redacted>"])
        }),
    )
  })
})
