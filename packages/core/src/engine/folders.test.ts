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
import { folderDepth } from "./folders.ts"
import {
  Caller,
  type EventEnvelope,
  type FolderView,
  LIMITS,
  type SessionView,
} from "./protocol.ts"

const RUNBOOK = "/rb/runbook.mdx"
const blockId = Schema.decodeSync(BlockId)

/** Each folder a listing read, in order. */
type Reads = string[]

/**
 * Holds a listing's read of one folder until `open`: `done` once the read
 * returned, `stopped` once the listing was interrupted where it waited.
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

const commandsFor = (view: SessionView) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const { session } = view
    const target = (block: string) => ({ session, block: blockId(block) })
    const folders = (block: string) =>
      Effect.map(engine.getBlock(target(block)), (got) => got.folders)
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
      folders,
      /** The block's folders once they are listed for `path`. */
      listed: (block: string, path: string) =>
        eventually(folders(block), (got): got is FolderView => got?.path === path),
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

const listed = (folders: ReadonlyArray<string>) => ({ _tag: "Listed", folders }) as const

/** The `FoldersChanged` events of a recorded log, in order. */
const foldersChanged = (log: Iterable<EventEnvelope>) =>
  Array.from(log).flatMap(({ event }) => (event._tag === "FoldersChanged" ? [event] : []))

/** A `FoldersChanged` for `block`, which names it and holds nothing else: its view has the folders. */
const changed = (block: string) => ({ _tag: "FoldersChanged", block: blockId(block) }) as const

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

describe("a form's folders", () => {
  it("are listed only once the session is trusted, which names nothing for them, sorted, with no dot-folder, file or link", async () => {
    await withFolders(
      '<Picker id="pick" root="envs" />',
      ENVS,
      (_fs, reads) =>
        Effect.gen(function* () {
          const rb = yield* open
          // The trust prompt lists what each block may do: a form may do nothing.
          const { blocks } = yield* rb.document
          expect(blocks[0]).toMatchObject({ _tag: "Configured", class: "form", effects: [] })
          yield* rb.set("pick", "prod")
          expect(yield* rb.folders("pick")).toBeUndefined()
          expect(reads).toEqual([])

          yield* rb.trust
          expect(yield* rb.listed("pick", "prod")).toEqual({
            path: "prod",
            // Sorted as today's app sorts them, by UTF-16 code unit: `Zeta` first.
            levels: [listed(["Zeta", "dev", "prod"]), listed(["us-east-1", "us-west-2"])],
          })
          expect(reads).toEqual(["/rb/envs", "/rb/envs/prod"])
        }),
      { links: { "/rb/envs/shared": "/elsewhere" } },
    )
  })

  it("follow the field's path, a level for each folder in it the level before lists, as deep as the block allows", async () => {
    await withFolders(
      [
        '<Picker id="pick" root="envs" />',
        '<Picker id="two" root="envs" levels={2} />',
        '<Picker id="empty" root="envs/prod/us-east-1/vpc" />',
      ].join("\n\n"),
      ENVS,
      () =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          const root = listed(["Zeta", "dev", "prod"])
          const prod = listed(["us-east-1", "us-west-2"])
          expect(yield* rb.listed("pick", "")).toEqual({ path: "", levels: [root] })
          yield* rb.set("pick", "prod/us-east-1")
          expect(yield* rb.listed("pick", "prod/us-east-1")).toEqual({
            path: "prod/us-east-1",
            levels: [root, prod, listed(["vpc"])],
          })
          // A folder with no folders in it adds no level, and neither does a name no level lists.
          for (const path of ["prod/us-east-1/vpc", "prod/us-east-1/vpc/deeper"]) {
            yield* rb.set("pick", path)
            expect((yield* rb.listed("pick", path)).levels).toEqual([root, prod, listed(["vpc"])])
          }
          yield* rb.set("pick", "prod/nowhere/vpc")
          expect((yield* rb.listed("pick", "prod/nowhere/vpc")).levels).toEqual([root, prod])
          yield* rb.set("pick", "./prod")
          expect((yield* rb.listed("pick", "./prod")).levels).toEqual([root])
          // Empty names are skipped, as today's dropdowns skip them.
          yield* rb.set("pick", "/prod//us-east-1")
          expect((yield* rb.listed("pick", "/prod//us-east-1")).levels).toEqual([
            root,
            prod,
            listed(["vpc"]),
          ])
          // A start with no folders in it is still a level.
          expect(yield* rb.listed("empty", "")).toEqual({ path: "", levels: [listed([])] })
          // Two levels at most, the root's the first.
          yield* rb.set("two", "prod/us-east-1")
          expect((yield* rb.listed("two", "prod/us-east-1")).levels).toEqual([root, prod])
        }),
    )
  })

  it("send at most LIMITS.maxFoldersPerLevel of a level, the first in order, and say it held more", async () => {
    const names = Array.from(
      { length: LIMITS.maxFoldersPerLevel + 1 },
      (_, i) => `f${String(i).padStart(4, "0")}`,
    )
    await withFolders(
      '<Picker id="pick" />',
      Object.fromEntries(names.map((name) => [`/rb/${name}/main.tf`, ""])),
      () =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          expect(yield* rb.listed("pick", "")).toEqual({
            path: "",
            levels: [
              {
                _tag: "Listed",
                folders: names.slice(0, LIMITS.maxFoldersPerLevel),
                truncated: true,
              },
            ],
          })
        }),
    )
  })

  it("end at a folder that can't be read, saying so", async () => {
    await withFolders('<Picker id="pick" root="envs" />', {}, (fs) =>
      Effect.gen(function* () {
        // A folder its owner may not read, with a file in it so that its parent lists it.
        yield* Effect.orDie(fs.mkdir("/rb/envs/locked", { mode: 0o000 }))
        yield* Effect.orDie(fs.writeFile("/rb/envs/locked/main.tf", ""))
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("pick", "locked/inside")
        expect(yield* rb.listed("pick", "locked/inside")).toEqual({
          path: "locked/inside",
          levels: [
            listed(["locked"]),
            { _tag: "Unreadable", message: "envs/locked could not be read." },
          ],
        })
      }),
    )
  })

  it("are the repository's, once the block that makes it is done, and go when it is reset", async () => {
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
          expect(yield* rb.folders("pick")).toBeUndefined()
          yield* rb.run("repo")
          yield* rb.wait("repo")
          expect(yield* rb.listed("pick", "")).toEqual({ path: "", levels: [listed(["live"])] })
          yield* rb.reset("repo")
          expect(yield* rb.folders("pick")).toBeUndefined()
          yield* rb.close
          // Listed, then gone.
          expect(foldersChanged(yield* Fiber.join(recording))).toEqual([
            changed("pick"),
            changed("pick"),
          ])
        }),
    )
  })

  it("keep one listing for each form: a newer request interrupts the one before, which reads no further", async () => {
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
          // Its listing waits at prod, while the field moves on to dev.
          yield* rb.set("pick", "prod")
          yield* eventually(
            Effect.sync(() => reads.includes("/rb/envs/prod")),
            (read): read is true => read,
          )
          yield* rb.set("pick", "dev")
          const dev: FolderView = { path: "dev", levels: [listed(["Zeta", "dev", "prod"])] }
          expect(yield* rb.listed("pick", "dev")).toEqual(dev)
          // Prod's listing was interrupted where it waited: let go, its read never ends.
          yield* Deferred.await(gate.stopped)
          yield* Deferred.succeed(gate.open, undefined)
          yield* Effect.sleep("10 millis")
          expect(yield* Deferred.isDone(gate.done)).toBe(false)
          expect(yield* rb.folders("pick")).toEqual(dev)
          yield* rb.close
          // The root's listing, then dev's: never prod's.
          expect(foldersChanged(yield* Fiber.join(recording))).toEqual([
            changed("pick"),
            changed("pick"),
          ])
        }),
      { gates: { "/rb/envs/prod": gate } },
    )
  })

  it("drop a listing that ended after its form asked for another, before the newer one began", async () => {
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
          // dev's listing has not begun when prod's ends: the session drops it.
          database.holding.set("putEvent", saving)
          const moving = yield* Effect.forkChild(rb.set("pick", "dev"))
          yield* Deferred.await(saving.reached)
          database.holding.delete("putEvent")
          yield* Deferred.succeed(gate.open, undefined)
          yield* Deferred.await(gate.done)
          // Prod's listing has only to sort and send, which a timer's turn gives it room to.
          yield* Effect.sleep("10 millis")
          yield* Deferred.succeed(saving.release, undefined)
          yield* Fiber.join(moving)
          expect(yield* rb.listed("pick", "dev")).toEqual({
            path: "dev",
            levels: [listed(["Zeta", "dev", "prod"])],
          })
          yield* rb.close
          // The root's listing, then dev's: never prod's.
          expect(foldersChanged(yield* Fiber.join(recording))).toEqual([
            changed("pick"),
            changed("pick"),
          ])
        }),
      { gates: { "/rb/envs/prod": gate }, database },
    )
  })

  it("stop a form's listing once it asks for none, as when the block that made its repository is reset", async () => {
    const gate = makeGate()
    const gates: Record<string, Gate> = {}
    await withFolders(
      [
        '<Clone id="repo" url="https://example.com/infra.git" />',
        '<Picker id="pick" from="repo" />',
      ].join("\n\n"),
      {},
      (fs, reads) =>
        Effect.gen(function* () {
          const rb = yield* open
          const recording = yield* rb.record
          const top = `/work/${rb.session}/infra`
          yield* Effect.orDie(fs.writeFile(`${top}/live/main.tf`, ""))
          gates[top] = gate
          yield* rb.trust
          yield* rb.run("repo")
          yield* rb.wait("repo")
          // Its listing waits at the repository's top when the block is reset.
          yield* eventually(
            Effect.sync(() => reads.includes(top)),
            (read): read is true => read,
          )
          yield* rb.reset("repo")
          yield* Deferred.await(gate.stopped)
          yield* Deferred.succeed(gate.open, undefined)
          yield* Effect.sleep("10 millis")
          expect(yield* Deferred.isDone(gate.done)).toBe(false)
          expect(yield* rb.folders("pick")).toBeUndefined()
          yield* rb.close
          expect(foldersChanged(yield* Fiber.join(recording))).toEqual([])
        }),
      { gates },
    )
  })

  it("stop a form's listing when a reload takes the form away, and give its folders to no block in its place", async () => {
    const gate = makeGate()
    await withFolders(
      '<Picker id="pick" root="envs" />',
      ENVS,
      (fs, reads) =>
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
          yield* Effect.orDie(fs.writeFile(RUNBOOK, '<Note id="note" title="Nothing to pick." />'))
          yield* rb.reload
          yield* Deferred.await(gate.stopped)
          yield* Deferred.succeed(gate.open, undefined)
          yield* Effect.sleep("10 millis")
          expect(yield* Deferred.isDone(gate.done)).toBe(false)
          expect(yield* rb.folders("note")).toBeUndefined()
          yield* rb.close
          // The root's listing, and nothing for the Note.
          expect(foldersChanged(yield* Fiber.join(recording))).toEqual([changed("pick")])
        }),
      { gates: { "/rb/envs/prod": gate } },
    )
  })

  it("are listed again when the session reloads its runbook", async () => {
    await withFolders('<Picker id="pick" root="envs" />', ENVS, (fs, reads) =>
      Effect.gen(function* () {
        const rb = yield* open
        yield* rb.trust
        yield* rb.set("pick", "prod")
        yield* rb.listed("pick", "prod")
        const before = reads.length
        yield* Effect.orDie(fs.writeFile(RUNBOOK, '<Picker id="pick" root="envs" />\n\nMore.'))
        yield* rb.reload
        expect(yield* rb.listed("pick", "prod")).toEqual({
          path: "prod",
          levels: [listed(["Zeta", "dev", "prod"]), listed(["us-east-1", "us-west-2"])],
        })
        expect(reads.slice(before)).toEqual(["/rb/envs", "/rb/envs/prod"])
      }),
    )
  })

  it("go as deep as LIMITS.maxFolderLevels, and a level at least", () => {
    expect([undefined, 0, -1, 1, 3, 32, 33].map(folderDepth)).toEqual([32, 1, 1, 1, 3, 32, 32])
  })

  it("are never listed for a sensitive field, whose levels would tell its value", async () => {
    await withFolders(
      ['<Picker id="secret" root="vault" secret />', '<Picker id="open" root="envs" />'].join(
        "\n\n",
      ),
      { ...ENVS, "/rb/vault/team/key.txt": "" },
      (_fs, reads) =>
        Effect.gen(function* () {
          const rb = yield* open
          yield* rb.trust
          yield* rb.set("secret", "team")
          yield* rb.set("open", "dev")
          yield* rb.listed("open", "dev")
          expect(yield* rb.folders("secret")).toBeUndefined()
          expect(reads.filter((read) => read.startsWith("/rb/vault"))).toEqual([])
        }),
    )
  })
})
