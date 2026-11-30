import { describe, expect, it } from "bun:test"
import { Effect, Queue, Schema } from "effect"
import { BlockView, Repository, SessionId } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { dies, fails, fakeMain } from "../fakeMain.ts"
import { makeLiveStore } from "../live.ts"
import { makeRepositoriesStore, readRepositories } from "./repositories.ts"

// The window reading the session's repositories for the Files panel,
// against a main that answers `GetRepositories` and `GetRepositoryChanges`
// as a test says. Each value is the JSON main sends.

const SESSION = Schema.decodeSync(SessionId)("3fa85f64-5717-4562-b3fc-2c963f66afa6")
const repository = Schema.decodeUnknownSync(Repository)
const INFRA = repository({ block: "repo", folder: "/work/3fa85f64/infra" })
const MODULES = repository({ block: "modules", folder: "/work/3fa85f64/modules" })

const changesOf = (folder: string, paths: ReadonlyArray<string>) => ({
  folder,
  files: paths.map((path) => ({
    path,
    change: "created" as const,
    additions: 1,
    deletions: 0,
    diff: { _tag: "Lines" as const, lines: [{ kind: "addition" as const, text: path }] },
  })),
  total: paths.length,
})

const view = (block: string, fields: Record<string, unknown> = {}) =>
  Schema.decodeUnknownSync(BlockView)({
    block,
    tag: "Example",
    class: "task",
    status: { _tag: "Idle" },
    actions: ["run"],
    outputs: {},
    ...fields,
  })

const blocksOf = (...views: ReadonlyArray<BlockView>) =>
  new Map(views.map((one) => [one.block, one] as const))

describe("one read of the session's repositories", () => {
  const once = (answer: (tag: string, payload: unknown) => unknown) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(makeEngineClient(fakeMain(answer).bridge), (engine) =>
          readRepositories(engine, SESSION),
        ),
      ).pipe(Effect.timeout("2 seconds")),
    )

  it("gives the list, and the first repository's changes, read by its block", async () => {
    const asked: unknown[] = []
    const shown = await once((tag, payload) => {
      asked.push([tag, payload])
      return tag === "GetRepositories" ? [INFRA, MODULES] : changesOf(INFRA.folder, ["a.txt"])
    })
    expect(shown).toEqual({
      _tag: "Read",
      repositories: [INFRA, MODULES],
      shown: {
        repository: INFRA,
        changes: { _tag: "Read", changes: changesOf(INFRA.folder, ["a.txt"]) },
      },
    })
    expect(asked).toEqual([
      ["GetRepositories", { session: SESSION }],
      ["GetRepositoryChanges", { session: SESSION, block: "repo" }],
    ])
  })

  it("asks for no changes while the session has no repository", async () => {
    const shown = await once((tag) =>
      tag === "GetRepositories" ? [] : dies({ name: "Error", message: tag }),
    )
    expect(shown).toEqual({ _tag: "Read", repositories: [] })
  })

  it.each([
    [
      { _tag: "UnknownSession", session: SESSION },
      "This runbook's session closed, so the panel can't show the repositories.",
    ],
    [
      { _tag: "Forbidden", command: "GetRepositories", origin: "person", reason: "personOnly" },
      "The engine doesn't take a read of the repositories from this window, so the panel can't show the repositories.",
    ],
  ])("says why it has no list when the engine refuses: %o", async (error, message) => {
    expect(await once(() => fails(error))).toEqual({ _tag: "Failed", message })
  })

  it.each([
    [
      { _tag: "NoRepository", session: SESSION, block: "repo" },
      "repo has no repository now: it was reset, or runs again.",
    ],
    [
      { _tag: "RepositoryUnreadable", folder: INFRA.folder, message: "git could not list it." },
      "git could not list it.",
    ],
    [
      {
        _tag: "Forbidden",
        command: "GetRepositoryChanges",
        origin: "person",
        reason: "personOnly",
      },
      "The engine doesn't take a read of a repository's changes from this window, so the panel can't show what changed in the repository.",
    ],
    [
      { _tag: "UnknownSession", session: SESSION },
      "This runbook's session closed, so the panel can't show what changed in the repository.",
    ],
  ])(
    "keeps the list and says why it has no changes when the engine refuses them: %o",
    async (error, message) => {
      const shown = await once((tag) => (tag === "GetRepositories" ? [INFRA] : fails(error)))
      expect(shown).toEqual({
        _tag: "Read",
        repositories: [INFRA],
        shown: { repository: INFRA, changes: { _tag: "Failed", message } },
      })
    },
  )

  it("says the engine failed when it dies", async () => {
    const shown = await once(() => dies({ name: "Error", message: "boom" }))
    expect(shown._tag).toBe("Failed")
    expect(shown._tag === "Failed" ? shown.message : "").toStartWith(
      "The engine failed, so the panel can't show the repositories:",
    )
  })
})

describe("the window following the session's repositories", () => {
  it("reads them as it starts, after a block's run changes, and on its timer only while there is one", async () => {
    let listed: ReadonlyArray<Repository> = []
    let changed: ReadonlyArray<string> = []
    const main = fakeMain((tag) =>
      tag === "GetRepositories"
        ? listed
        : tag === "GetRepositoryChanges"
          ? changesOf(INFRA.folder, changed)
          : undefined,
    )
    const asked = (command: string) => main.asked.filter(({ tag }) => tag === command).length
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngineClient(main.bridge)
          const live = makeLiveStore()
          live.set({ blocks: blocksOf(view("repo")) })
          const store = makeRepositoriesStore(engine, SESSION, live, 40)
          const changes = yield* Queue.unbounded<void>()
          store.subscribe(() => Queue.offerUnsafe(changes, undefined))
          yield* Effect.acquireRelease(Effect.sync(store.start), (stop) => Effect.sync(stop))
          expect(store.get()).toEqual({ _tag: "Reading" })
          yield* Queue.take(changes)
          expect(store.get()).toEqual({ _tag: "Read", repositories: [] })
          // No repository: the timer reads nothing.
          yield* Effect.sleep("120 millis")
          expect(asked("GetRepositories")).toBe(1)

          // The block's run registers one: its change reads the list again.
          listed = [INFRA]
          live.set({
            blocks: blocksOf(view("repo", { status: { _tag: "Done", outcome: "success" } })),
          })
          yield* Queue.take(changes)
          expect(store.get()).toMatchObject({ repositories: [INFRA], shown: { repository: INFRA } })

          // What the person changes themselves, the timer reads.
          changed = ["edited.txt"]
          yield* Effect.sleep("120 millis")
          expect(store.get()).toMatchObject({
            shown: { changes: { _tag: "Read", changes: changesOf(INFRA.folder, ["edited.txt"]) } },
          })
          expect(asked("GetRepositoryChanges")).toBeGreaterThanOrEqual(2)
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
  })

  it("stops its timer once stopped", async () => {
    const main = fakeMain((tag) =>
      tag === "GetRepositories" ? [INFRA] : changesOf(INFRA.folder, []),
    )
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngineClient(main.bridge)
          const store = makeRepositoriesStore(engine, SESSION, makeLiveStore(), 20)
          const stop = store.start()
          yield* Effect.sleep("100 millis")
          stop()
          const asked = main.asked.length
          yield* Effect.sleep("100 millis")
          expect(asked).toBeGreaterThan(2)
          expect(main.asked).toHaveLength(asked)
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
  })
})
