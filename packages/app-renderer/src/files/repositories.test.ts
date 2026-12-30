import { describe, expect, it } from "bun:test"
import { Effect, Queue, Schema } from "effect"
import { BlockView, DocumentView, Repository, SessionId } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { dies, fails, fakeMain } from "../fakeMain.ts"
import { makeLiveStore } from "../live.ts"
import { makeRepositoriesStore, readRepositories } from "./repositories.ts"
import { quickTimers } from "../test-utils/quickTimers.ts"
import { withCanRun } from "../test-utils/canRun.ts"
quickTimers()

const SESSION = Schema.decodeSync(SessionId)("3fa85f64-5717-7562-b3fc-2c963f66afa6")
const repository = Schema.decodeUnknownSync(Repository)
const INFRA = repository({ block: "repo", folder: "/work/3fa85f64/infra" })
const MODULES = repository({ block: "modules", folder: "/work/3fa85f64/modules" })

const infoOf = ({ folder }: Repository) => ({
  folder,
  ref: "main",
  refType: "branch" as const,
  commit: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  remoteUrl: `https://github.com/acme/${folder.split("/").at(-1) ?? ""}.git`,
})
const BY_FOLDER = new Map([INFRA, MODULES].map((one) => [one.block as string, one]))
const infoAnswer = (payload: unknown) => {
  const named = BY_FOLDER.get((payload as { block: string }).block)
  return named === undefined ? dies({ name: "Error", message: "no such block" }) : infoOf(named)
}
const read = (...repositories: ReadonlyArray<Repository>) =>
  new Map(
    repositories.map((one) => [one.block as string, { _tag: "Read" as const, info: infoOf(one) }]),
  )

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
  Schema.decodeUnknownSync(BlockView)(
    withCanRun({
      block,
      tag: "Example",
      class: "task",
      status: { _tag: "Idle" },
      actions: ["run"],
      outputs: {},
      ...fields,
    }),
  )

const blocksOf = (...views: ReadonlyArray<BlockView>) =>
  new Map(views.map((one) => [one.block, one] as const))

const titledClone = (title: string) => {
  const live = makeLiveStore()
  const show = (...ids: ReadonlyArray<string>) =>
    live.set({
      blocks: new Map(),
      document: Schema.decodeUnknownSync(DocumentView)({
        hash: `sha256:${"0".repeat(64)}`,
        tree: {
          type: "root",
          children: ids.map(() => ({ type: "block", index: 0, children: [] })),
        },
        blocks: ids.map((id) => ({
          _tag: "Configured",
          props: {},
          index: 0,
          tag: "Example",
          block: "Example",
          class: "task",
          id,
          title,
          step: true,
          effects: [],
          span: { start: { line: 1, column: 1 }, end: { line: 2, column: 1 } },
        })),
        warnings: [],
      }),
    })
  show("repo")
  return { live, show }
}

describe("one read of the session's repositories", () => {
  const once = (answer: (tag: string, payload: unknown) => unknown) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(makeEngineClient(fakeMain(answer).bridge), (engine) =>
          readRepositories(engine, SESSION, makeLiveStore()),
        ),
      ).pipe(Effect.timeout("2 seconds")),
    )

  it("gives the list, what each has checked out, and the first repository's changes, read by its block", async () => {
    const asked: unknown[] = []
    const shown = await once((tag, payload) => {
      asked.push([tag, payload])
      return tag === "GetRepositories"
        ? [INFRA, MODULES]
        : tag === "GetRepositoryInfo"
          ? infoAnswer(payload)
          : changesOf(INFRA.folder, ["a.txt"])
    })
    expect(shown).toEqual({
      _tag: "Read",
      repositories: [INFRA, MODULES],
      infos: read(INFRA, MODULES),
      shown: {
        repository: INFRA,
        changes: { _tag: "Read", changes: changesOf(INFRA.folder, ["a.txt"]) },
      },
    })
    expect(asked).toHaveLength(4)
    expect(asked).toContainEqual(["GetRepositoryInfo", { session: SESSION, block: "repo" }])
    expect(asked).toContainEqual(["GetRepositoryInfo", { session: SESSION, block: "modules" }])
    expect(asked).toContainEqual(["GetRepositoryChanges", { session: SESSION, block: "repo" }])
    expect(asked[0]).toEqual(["GetRepositories", { session: SESSION }])
  })

  it("gives the changes of the repository chosen, and of the first once it is gone", async () => {
    const changed: unknown[] = []
    const answer = (listed: ReadonlyArray<Repository>) => (tag: string, payload: unknown) => {
      if (tag === "GetRepositories") return listed
      if (tag === "GetRepositoryInfo") return infoAnswer(payload)
      changed.push(payload)
      return changesOf(BY_FOLDER.get((payload as { block: string }).block)?.folder ?? "", [])
    }
    const chosen = (listed: ReadonlyArray<Repository>, block: string) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.flatMap(makeEngineClient(fakeMain(answer(listed)).bridge), (engine) =>
            readRepositories(engine, SESSION, makeLiveStore(), block),
          ),
        ).pipe(Effect.timeout("2 seconds")),
      )
    expect(await chosen([INFRA, MODULES], "modules")).toMatchObject({
      shown: { repository: MODULES },
    })
    expect(await chosen([INFRA], "modules")).toMatchObject({ shown: { repository: INFRA } })
    expect(changed).toEqual([
      { session: SESSION, block: "modules" },
      { session: SESSION, block: "repo" },
    ])
  })

  it("asks for at most four checkouts at once, however many repositories there are", async () => {
    const many = Array.from({ length: 10 }, (_, i) =>
      repository({ block: `repo${i}`, folder: `/work/3fa85f64/repo${i}` }),
    )
    let out = 0
    let most = 0
    const shown = await once((tag, payload) => {
      if (tag === "GetRepositories") return many
      if (tag === "GetRepositoryChanges") return changesOf(many[0]?.folder ?? "", [])
      const named = many.find(({ block }) => block === (payload as { block: string }).block)
      out++
      most = Math.max(most, out)
      return new Promise((resolve) => {
        setTimeout(() => {
          out--
          resolve(named === undefined ? undefined : infoOf(named))
        }, 5)
      })
    })
    expect(shown._tag === "Read" ? shown.infos.size : 0).toBe(10)
    expect(most).toBe(4)
  })

  it("names the step that has no repository by its title, and by its id once the step is gone", async () => {
    const { live, show } = titledClone("Clone the infrastructure")
    const gone = fails({ _tag: "NoRepository", session: SESSION, block: "repo" })
    const lines = () =>
      Effect.runPromise(
        Effect.scoped(
          Effect.flatMap(
            makeEngineClient(
              fakeMain((tag) => (tag === "GetRepositories" ? [INFRA] : gone)).bridge,
            ),
            (engine) => readRepositories(engine, SESSION, live),
          ),
        ).pipe(Effect.timeout("2 seconds")),
      )
    const saying = (name: string) => {
      const message = `${name} has no repository now: it was reset, or runs again.`
      return {
        infos: new Map([["repo", { _tag: "Failed", message }]]),
        shown: { changes: { _tag: "Failed", message } },
      }
    }
    expect(await lines()).toMatchObject(saying("Clone the infrastructure"))
    show()
    expect(await lines()).toMatchObject(saying("repo"))
  })

  it("asks for no checkout or changes while the session has no repository", async () => {
    const shown = await once((tag) =>
      tag === "GetRepositories" ? [] : dies({ name: "Error", message: tag }),
    )
    expect(shown).toEqual({ _tag: "Read", repositories: [], infos: new Map() })
  })

  it.each([
    [
      { _tag: "RepositoryUnreadable", folder: INFRA.folder, message: "git could not say." },
      "git could not say.",
    ],
    [
      { _tag: "NoRepository", session: SESSION, block: "repo" },
      "repo has no repository now: it was reset, or runs again.",
    ],
    [
      { _tag: "Forbidden", command: "GetRepositoryInfo", origin: "person", reason: "personOnly" },
      "Runbooks can't do that from this window, so the panel can't show what the repository has checked out. This is a fault in Runbooks: please report it. Details: GetRepositoryInfo",
    ],
    [
      { _tag: "UnknownSession", session: SESSION },
      "This session is closed, so the panel can't show what the repository has checked out. Open it again with Switch Session.",
    ],
  ])(
    "keeps the changes and says why it has no checkout when the engine refuses it: %o",
    async (error, message) => {
      const shown = await once((tag) =>
        tag === "GetRepositories"
          ? [INFRA]
          : tag === "GetRepositoryInfo"
            ? fails(error)
            : changesOf(INFRA.folder, []),
      )
      expect(shown).toEqual({
        _tag: "Read",
        repositories: [INFRA],
        infos: new Map([["repo", { _tag: "Failed", message }]]),
        shown: {
          repository: INFRA,
          changes: { _tag: "Read", changes: changesOf(INFRA.folder, []) },
        },
      })
    },
  )

  it.each([
    [
      { _tag: "UnknownSession", session: SESSION },
      "This session is closed, so the panel can't show the repositories. Open it again with Switch Session.",
    ],
    [
      { _tag: "Forbidden", command: "GetRepositories", origin: "person", reason: "personOnly" },
      "Runbooks can't do that from this window, so the panel can't show the repositories. This is a fault in Runbooks: please report it. Details: GetRepositories",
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
      "Runbooks can't do that from this window, so the panel can't show what changed in the repository. This is a fault in Runbooks: please report it. Details: GetRepositoryChanges",
    ],
    [
      { _tag: "UnknownSession", session: SESSION },
      "This session is closed, so the panel can't show what changed in the repository. Open it again with Switch Session.",
    ],
  ])(
    "keeps the list and says why it has no changes when the engine refuses them: %o",
    async (error, message) => {
      const shown = await once((tag, payload) =>
        tag === "GetRepositories"
          ? [INFRA]
          : tag === "GetRepositoryInfo"
            ? infoAnswer(payload)
            : fails(error),
      )
      expect(shown).toEqual({
        _tag: "Read",
        repositories: [INFRA],
        infos: read(INFRA),
        shown: { repository: INFRA, changes: { _tag: "Failed", message } },
      })
    },
  )

  it("says the engine failed when it dies", async () => {
    const shown = await once(() => dies({ name: "Error", message: "boom" }))
    expect(shown._tag).toBe("Failed")
    expect(shown._tag === "Failed" ? shown.message : "").toStartWith(
      "Something in Runbooks failed, so the panel can't show the repositories.",
    )
  })
})

describe("the window following the session's repositories", () => {
  it("reads them as it starts, after a block's run changes, and on its timer only while there is one", async () => {
    let listed: ReadonlyArray<Repository> = []
    let changed: ReadonlyArray<string> = []
    const main = fakeMain((tag, payload) =>
      tag === "GetRepositories"
        ? listed
        : tag === "GetRepositoryChanges"
          ? changesOf(INFRA.folder, changed)
          : tag === "GetRepositoryInfo"
            ? infoAnswer(payload)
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
          expect(store.get()).toEqual({ _tag: "Read", repositories: [], infos: new Map() })
          yield* Effect.sleep("120 millis")
          expect(asked("GetRepositories")).toBe(1)

          listed = [INFRA]
          live.set({
            blocks: blocksOf(view("repo", { status: { _tag: "Done", outcome: "success" } })),
          })
          yield* Queue.take(changes)
          expect(store.get()).toMatchObject({ repositories: [INFRA], shown: { repository: INFRA } })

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

  const sentBy = (main: ReturnType<typeof fakeMain>) => {
    const sent: Array<{
      readonly _tag: string
      readonly id?: string
      readonly requestId?: string
      readonly tag?: string
    }> = []
    const bridge = {
      ...main.bridge,
      send: (text: string) => {
        sent.push(JSON.parse(text))
        main.bridge.send(text)
      },
    }
    return { sent, bridge }
  }

  const started = (
    main: ReturnType<typeof fakeMain>,
    live = makeLiveStore(),
    bridge = main.bridge,
  ) =>
    Effect.gen(function* () {
      const engine = yield* makeEngineClient(bridge)
      const store = makeRepositoriesStore(engine, SESSION, live, 60_000)
      const changes = yield* Queue.unbounded<void>()
      store.subscribe(() => Queue.offerUnsafe(changes, undefined))
      yield* Effect.acquireRelease(Effect.sync(store.start), (stop) => Effect.sync(stop))
      return { store, changes, live }
    })
  const changesAsked = (main: ReturnType<typeof fakeMain>) =>
    main.asked
      .filter(({ tag }) => tag === "GetRepositoryChanges")
      .map(({ payload }) => (payload as { block: string }).block)

  it("shows the repository the person chooses at once, its changes read for it, and keeps it on later reads", async () => {
    const main = fakeMain((tag, payload) => {
      if (tag === "GetRepositories") return [INFRA, MODULES]
      if (tag === "GetRepositoryInfo") return infoAnswer(payload)
      return (payload as { block: string }).block === "repo"
        ? changesOf(INFRA.folder, ["a.txt"])
        : changesOf(MODULES.folder, ["b.txt"])
    })
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { store, changes, live } = yield* started(main)
          yield* Queue.take(changes)
          expect(store.get()).toMatchObject({ shown: { repository: INFRA } })

          store.choose(MODULES.block)
          expect(store.get()).toMatchObject({
            shown: { repository: MODULES, changes: { _tag: "Reading" } },
          })
          yield* Queue.take(changes)
          yield* Queue.take(changes)
          expect(store.get()).toMatchObject({
            shown: {
              repository: MODULES,
              changes: { _tag: "Read", changes: changesOf(MODULES.folder, ["b.txt"]) },
            },
          })
          store.choose(MODULES.block)
          expect(store.get()).toMatchObject({ shown: { changes: { _tag: "Read" } } })
          yield* Queue.take(changes)

          live.set({ blocks: blocksOf(view("repo", { status: { _tag: "Running" } })) })
          yield* Queue.take(changes)
          expect(store.get()).toMatchObject({ shown: { repository: MODULES } })
          expect(changesAsked(main)).toEqual(["repo", "modules", "modules", "modules"])
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
  })

  it("reads the one chosen at once, telling main to leave the read already out unanswered", async () => {
    let infraReads = 0
    let answerInfra: (() => void) | undefined
    const main = fakeMain((tag, payload) => {
      if (tag === "GetRepositories") return [INFRA, MODULES]
      if (tag === "GetRepositoryInfo") return infoAnswer(payload)
      if ((payload as { block: string }).block === "modules")
        return changesOf(MODULES.folder, ["b.txt"])
      infraReads += 1
      if (infraReads === 1) return changesOf(INFRA.folder, ["a.txt"])
      return new Promise((resolve) => {
        answerInfra = () => resolve(changesOf(INFRA.folder, ["late.txt"]))
      })
    })
    const { sent, bridge } = sentBy(main)
    const requestOf = (block: string) =>
      sent.filter(
        (one) =>
          one._tag === "Request" &&
          (one as { payload?: { block?: string } }).payload?.block === block &&
          one.tag === "GetRepositoryChanges",
      )
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { store, changes, live } = yield* started(main, makeLiveStore(), bridge)
          yield* Queue.take(changes)
          live.set({ blocks: blocksOf(view("repo", { status: { _tag: "Running" } })) })
          yield* Effect.sleep("20 millis")
          expect(answerInfra).toBeDefined()
          const stale = requestOf("repo").at(-1)?.id
          live.set({
            blocks: blocksOf(view("repo", { status: { _tag: "Done", outcome: "success" } })),
          })

          store.choose(MODULES.block)
          yield* Queue.take(changes)
          yield* Queue.take(changes)
          expect(store.get()).toMatchObject({
            shown: { repository: MODULES, changes: { _tag: "Read" } },
          })
          expect(
            sent.filter((one) => one._tag === "Interrupt").map((one) => one.requestId),
          ).toEqual([stale])
          answerInfra?.()
          yield* Effect.sleep("30 millis")
          expect(store.get()).toMatchObject({
            shown: {
              repository: MODULES,
              changes: { _tag: "Read", changes: changesOf(MODULES.folder, ["b.txt"]) },
            },
          })
          expect(requestOf("repo")).toHaveLength(2)
          expect(requestOf("modules")).toHaveLength(1)
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
  })

  it("reads once more after the read for the one chosen, as a run changes during it, not beside it", async () => {
    let infraReads = 0
    const answers: Array<() => void> = []
    const main = fakeMain((tag, payload) => {
      if (tag === "GetRepositories") return [INFRA, MODULES]
      if (tag === "GetRepositoryInfo") return infoAnswer(payload)
      if ((payload as { block: string }).block === "repo") {
        infraReads += 1
        return infraReads === 1 ? changesOf(INFRA.folder, []) : new Promise(() => {})
      }
      return new Promise((resolve) => {
        answers.push(() => resolve(changesOf(MODULES.folder, ["b.txt"])))
      })
    })
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { store, changes, live } = yield* started(main)
          yield* Queue.take(changes)
          live.set({ blocks: blocksOf(view("repo", { status: { _tag: "Running" } })) })
          yield* Effect.sleep("20 millis")
          store.choose(MODULES.block)
          yield* Effect.sleep("20 millis")
          live.set({
            blocks: blocksOf(view("repo", { status: { _tag: "Done", outcome: "success" } })),
          })
          yield* Effect.sleep("20 millis")
          expect(answers).toHaveLength(1)
          answers[0]?.()
          yield* Effect.sleep("30 millis")
          expect(answers).toHaveLength(2)
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
  })

  it("chooses nothing it hasn't listed", async () => {
    const main = fakeMain((tag, payload) =>
      tag === "GetRepositories"
        ? [INFRA]
        : tag === "GetRepositoryInfo"
          ? infoAnswer(payload)
          : changesOf(INFRA.folder, []),
    )
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { store, changes } = yield* started(main)
          yield* Queue.take(changes)
          const before = store.get()
          store.choose(MODULES.block)
          yield* Effect.sleep("30 millis")
          expect(store.get()).toBe(before)
          expect(changesAsked(main)).toEqual(["repo"])
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
  })

  it("reads on no timer after a read that failed, and on it again once a block's run brings one that works", async () => {
    let listed: unknown = [INFRA]
    const main = fakeMain((tag, payload) =>
      tag === "GetRepositories"
        ? listed
        : tag === "GetRepositoryInfo"
          ? infoAnswer(payload)
          : changesOf(INFRA.folder, []),
    )
    const asked = () => main.asked.filter(({ tag }) => tag === "GetRepositories").length
    const readAgain = (count: number) =>
      Effect.gen(function* () {
        const before = asked()
        while (asked() < before + count) yield* Effect.sleep("2 millis")
      })
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngineClient(main.bridge)
          const live = makeLiveStore()
          const store = makeRepositoriesStore(engine, SESSION, live, 20)
          yield* Effect.acquireRelease(Effect.sync(store.start), (stop) => Effect.sync(stop))
          yield* readAgain(2)
          listed = fails({ _tag: "UnknownSession", session: SESSION })
          while (store.get()._tag !== "Failed") yield* Effect.sleep("2 millis")
          yield* Effect.sleep("50 millis")
          const failed = asked()
          yield* Effect.sleep("150 millis")
          expect(asked()).toBe(failed)

          listed = [INFRA]
          live.set({ blocks: blocksOf(view("repo")) })
          yield* readAgain(3)
          expect(store.get()._tag).toBe("Read")
        }),
      ).pipe(Effect.timeout("4 seconds")),
    )
  })

  it("stops its timer once stopped", async () => {
    const main = fakeMain((tag, payload) =>
      tag === "GetRepositories"
        ? [INFRA]
        : tag === "GetRepositoryInfo"
          ? infoAnswer(payload)
          : changesOf(INFRA.folder, []),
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
          store.refresh()
          store.choose(INFRA.block)
          yield* Effect.sleep("100 millis")
          expect(asked).toBeGreaterThan(2)
          expect(main.asked).toHaveLength(asked)
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
  })
})
