import { describe, expect, it } from "bun:test"
import { Effect, Queue, Schema } from "effect"
import {
  type EngineClient,
  Repository,
  RepositoryChanges,
  RepositoryFile,
  RepositoryFolder,
  SessionId,
  DocumentView,
  markedOneLine,
} from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { dies, fails, fakeMain } from "../fakeMain.ts"
import { makeLiveStore } from "../live.ts"
import { rowsOf } from "./tree.ts"
import {
  type AllFiles,
  changedKey,
  type FolderRead,
  ignoredIn,
  makeAllFilesStore,
  readFile,
  readFolder,
  treeOfFolders,
} from "./allFiles.ts"

const SESSION = Schema.decodeSync(SessionId)("3fa85f64-5717-7562-b3fc-2c963f66afa6")
const FOLDER = "/work/3fa85f64/infra"
const BLOCK = Schema.decodeUnknownSync(Repository)({ block: "repo", folder: FOLDER }).block

const file = (name: string, ignored = false) => ({
  name,
  kind: "file",
  ...(ignored ? { ignored: true } : {}),
})
const folder = (name: string, ignored = false) => ({
  name,
  kind: "folder",
  ...(ignored ? { ignored: true } : {}),
})
const listing = (path: string | undefined, entries: ReadonlyArray<unknown>) =>
  Schema.decodeUnknownSync(RepositoryFolder)({
    folder: FOLDER,
    ...(path === undefined ? {} : { path }),
    entries,
  })
const text = (path: string, body: string) =>
  Schema.decodeUnknownSync(RepositoryFile)({
    path,
    size: body.length,
    content: { _tag: "Text", text: body },
  })

const TOP = listing(undefined, [
  file("README.md"),
  file("main.tf"),
  folder("modules"),
  file("old.txt"),
])

const once = <A>(
  answer: (tag: string, payload: unknown) => unknown,
  read: (engine: EngineClient) => Effect.Effect<A>,
) =>
  Effect.runPromise(
    Effect.scoped(Effect.flatMap(makeEngineClient(fakeMain(answer).bridge), read)).pipe(
      Effect.timeout("2 seconds"),
    ),
  )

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

describe("one read of a repository's folder or file", () => {
  it("asks for the top with no path, and a folder in it by its path", async () => {
    const asked: unknown[] = []
    const answer = (tag: string, payload: unknown) => {
      asked.push([tag, payload])
      return (payload as { path?: string }).path === undefined
        ? TOP
        : listing("modules", [folder("vpc")])
    }
    expect(
      await once(answer, (engine) => readFolder(engine, SESSION, BLOCK, "", makeLiveStore())),
    ).toEqual({
      _tag: "Read",
      folder: TOP,
    })
    expect(
      await once(answer, (engine) =>
        readFolder(engine, SESSION, BLOCK, "modules", makeLiveStore()),
      ),
    ).toEqual({
      _tag: "Read",
      folder: listing("modules", [folder("vpc")]),
    })
    expect(asked).toEqual([
      ["GetRepositoryFolder", { session: SESSION, block: "repo" }],
      ["GetRepositoryFolder", { session: SESSION, block: "repo", path: "modules" }],
    ])
  })

  it.each([
    [
      { _tag: "RepositoryUnreadable", folder: FOLDER, message: "modules is no longer there." },
      "modules is no longer there.",
    ],
    [
      { _tag: "NoRepository", session: SESSION, block: "repo" },
      "repo has no repository now: it was reset, or runs again.",
    ],
    [
      { _tag: "Forbidden", command: "GetRepositoryFolder", origin: "person", reason: "personOnly" },
      "Runbooks can't do that from this window, so the panel can't list the repository's files. This is a fault in Runbooks: please report it. Details: GetRepositoryFolder",
    ],
    [
      { _tag: "UnknownSession", session: SESSION },
      "This session is closed, so the panel can't list the repository's files. Open it again with Switch Session.",
    ],
  ])("says why it has no folder when the engine refuses it: %o", async (error, message) => {
    expect(
      await once(
        () => fails(error),
        (engine) => readFolder(engine, SESSION, BLOCK, "modules", makeLiveStore()),
      ),
    ).toEqual({
      _tag: "Failed",
      message,
    })
  })

  it("names the step that has no repository by its title, and by its id once the step is gone", async () => {
    const { live, show } = titledClone("Clone the\u200Binfrastructure")
    const gone = () => fails({ _tag: "NoRepository", session: SESSION, block: "repo" })
    const lines = async () => [
      await once(gone, (engine) => readFolder(engine, SESSION, BLOCK, "", live)),
      await once(gone, (engine) => readFile(engine, SESSION, BLOCK, "main.tf", live)),
    ]
    const saying = (name: string) => {
      const message = `${name} has no repository now: it was reset, or runs again.`
      return [{ message }, { message }]
    }
    expect(await lines()).toMatchObject(saying(markedOneLine("Clone the\u200Binfrastructure")))
    show()
    expect(await lines()).toMatchObject(saying("repo"))
  })

  it("gives a file, and says why it has none", async () => {
    expect(
      await once(
        () => text("main.tf", "# main\n"),
        (engine) => readFile(engine, SESSION, BLOCK, "main.tf", makeLiveStore()),
      ),
    ).toEqual({ _tag: "Read", file: text("main.tf", "# main\n") })
    expect(
      await once(
        () => fails({ _tag: "NoRepository", session: SESSION, block: "repo" }),
        (engine) => readFile(engine, SESSION, BLOCK, "main.tf", makeLiveStore()),
      ),
    ).toEqual({
      _tag: "Failed",
      path: "main.tf",
      message: "repo has no repository now: it was reset, or runs again.",
    })
    const died = await once(
      () => dies({ name: "Error", message: "boom" }),
      (engine) => readFile(engine, SESSION, BLOCK, "main.tf", makeLiveStore()),
    )
    expect(died._tag === "Failed" ? died.message : "").toStartWith(
      "Something in Runbooks failed, so the panel can't show the file.",
    )
  })
})

describe("the tree of the folders listed", () => {
  const read = (path: string, entries: ReadonlyArray<unknown>): [string, FolderRead] => [
    path,
    { _tag: "Read", folder: listing(path === "" ? undefined : path, entries) },
  ]

  it("puts each folder's folders first, then its files, each by name", () => {
    const folders = new Map([
      read("", TOP.entries),
      read("modules", [file("main.tf"), folder("vpc")]),
    ])
    const rows = rowsOf(treeOfFolders(folders), "all").map(
      ({ node, level }) => `${node.path}@${level}`,
    )
    expect(rows).toEqual([
      "modules@1",
      "modules/vpc@2",
      "modules/main.tf@2",
      "main.tf@1",
      "old.txt@1",
      "README.md@1",
    ])
  })

  it("shows a folder not yet listed, or that can't be, with nothing in it", () => {
    const folders = new Map<string, FolderRead>([
      read("", [folder("modules"), folder("docs")]),
      ["modules", { _tag: "Reading" }],
      ["docs", { _tag: "Failed", message: "docs is no longer there." }],
    ])
    expect(rowsOf(treeOfFolders(folders), "all").map(({ node }) => node.path)).toEqual([
      "docs",
      "modules",
    ])
    expect(treeOfFolders(new Map([["", { _tag: "Reading" }]]))).toEqual([])
  })

  it("marks each entry git ignores, by its path, in every folder listed", () => {
    const folders = new Map([
      read("", [folder(".terraform", true), file("debug.log", true), file("main.tf")]),
      read("modules", [file("cache.tmp", true), file("vpc.tf")]),
    ])
    expect(ignoredIn(folders)).toEqual(new Set([".terraform", "debug.log", "modules/cache.tmp"]))
  })
})

describe("what the tab reads again for", () => {
  const changes = (lines: ReadonlyArray<string>, total = 1) =>
    Schema.decodeUnknownSync(RepositoryChanges)({
      folder: FOLDER,
      files: [
        {
          path: "main.tf",
          change: "modified",
          additions: lines.length,
          deletions: 0,
          diff: { _tag: "Lines", lines: lines.map((line) => ({ kind: "addition", text: line })) },
        },
      ],
      total,
    })

  it("changes as a changed file's lines do, even with the same counts, and as the total does", () => {
    const before = changedKey(changes(["a = 1"]))
    expect(changedKey(changes(["a = 1"]))).toBe(before)
    expect(changedKey(changes(["a = 2"]))).not.toBe(before)
    expect(changedKey(changes(["a = 1"], 2))).not.toBe(before)
  })
})

describe("the window following a repository's All files tab", () => {
  const started = (main: ReturnType<typeof fakeMain>, key = "k0") =>
    Effect.gen(function* () {
      const engine = yield* makeEngineClient(main.bridge)
      const store = makeAllFilesStore(engine, SESSION, BLOCK, key, makeLiveStore())
      const changes = yield* Queue.unbounded<AllFiles>()
      store.subscribe(() => Queue.offerUnsafe(changes, store.get()))
      yield* Effect.acquireRelease(Effect.sync(store.start), (stop) => Effect.sync(stop))
      return { store, changes }
    })
  const asked = (main: ReturnType<typeof fakeMain>) =>
    main.asked.map(({ tag, payload }) => `${tag}:${(payload as { path?: string }).path ?? ""}`)
  const until = (changes: Queue.Queue<AllFiles>, done: (files: AllFiles) => boolean) =>
    Effect.gen(function* () {
      for (;;) {
        const next = yield* Queue.take(changes)
        if (done(next)) return next
      }
    })

  it("lists the top as it starts, each folder once as it opens, and reads the file picked", async () => {
    const main = fakeMain((tag, payload) => {
      const { path } = payload as { path?: string }
      if (tag === "GetRepositoryFile") return text(path ?? "", `# ${path}\n`)
      return path === undefined ? TOP : listing(path, [folder("vpc")])
    })
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { store, changes } = yield* started(main)
          expect(store.get().folders.get("")).toEqual({ _tag: "Reading" })
          yield* until(changes, (files) => files.folders.get("")?._tag === "Read")

          store.open("modules")
          expect(store.get().folders.get("modules")).toEqual({ _tag: "Reading" })
          yield* until(changes, (files) => files.folders.get("modules")?._tag === "Read")
          store.open("modules")

          store.pick("main.tf")
          expect(store.get().picked).toEqual({ _tag: "Reading", path: "main.tf" })
          const picked = yield* until(changes, (files) => files.picked?._tag === "Read")
          expect(picked.picked).toEqual({ _tag: "Read", file: text("main.tf", "# main.tf\n") })
          expect(asked(main)).toEqual([
            "GetRepositoryFolder:",
            "GetRepositoryFolder:modules",
            "GetRepositoryFile:main.tf",
          ])
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
  })

  it("reads each folder listed and the file picked again once the repository changes, showing them until the answer", async () => {
    let edited = false
    const main = fakeMain((tag, payload) => {
      const { path } = payload as { path?: string }
      if (tag === "GetRepositoryFile") return text("main.tf", edited ? "# edited\n" : "# main\n")
      if (path === undefined)
        return edited ? listing(undefined, [...TOP.entries, file("added.txt")]) : TOP
      return listing(path, [folder("vpc")])
    })
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { store, changes } = yield* started(main)
          yield* until(changes, (files) => files.folders.get("")?._tag === "Read")
          store.open("modules")
          yield* until(changes, (files) => files.folders.get("modules")?._tag === "Read")
          store.pick("main.tf")
          yield* until(changes, (files) => files.picked?._tag === "Read")
          const before = main.asked.length

          store.follow("k0")
          yield* Effect.sleep("30 millis")
          expect(main.asked).toHaveLength(before)

          edited = true
          store.follow("k1")
          store.follow("k1")
          expect(store.get().picked?._tag).toBe("Read")
          expect(store.get().folders.get("")?._tag).toBe("Read")
          const after = yield* until(
            changes,
            (files) =>
              files.picked?._tag === "Read" &&
              files.picked.file.content._tag === "Text" &&
              files.picked.file.content.text === "# edited\n" &&
              files.folders.get("")?._tag === "Read" &&
              (files.folders.get("") as { folder: { entries: ReadonlyArray<unknown> } }).folder
                .entries.length === 5,
          )
          expect(after.folders.get("modules")?._tag).toBe("Read")
          expect(asked(main).slice(before).sort()).toEqual([
            "GetRepositoryFile:main.tf",
            "GetRepositoryFolder:",
            "GetRepositoryFolder:modules",
          ])
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
  })

  it("lists again only the folders shown, as many at once as the pool holds, and a closed one as it opens again", async () => {
    const names = Array.from({ length: 10 }, (_, i) => `d${i}`)
    let changed = false
    let out = 0
    let most = 0
    const held: Array<() => void> = []
    const main = fakeMain((_tag, payload) => {
      const { path } = payload as { path?: string }
      const answer =
        path === undefined
          ? listing(
              undefined,
              names.map((name) => folder(name)),
            )
          : listing(path, path.includes("/") ? [] : [folder("in")])
      if (!changed) return answer
      out++
      most = Math.max(most, out)
      return new Promise((resolve) => {
        held.push(() => {
          out--
          resolve(answer)
        })
      })
    })
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { store, changes } = yield* started(main)
          yield* until(changes, (files) => files.folders.get("")?._tag === "Read")
          for (const name of names) store.open(name)
          store.open("d0/in")
          yield* until(changes, (files) =>
            [...names, "d0/in"].every((name) => files.folders.get(name)?._tag === "Read"),
          )
          store.close("d1")
          store.close("d0")
          expect(store.get().open).toEqual(new Set([...names.slice(2), "d0/in"]))
          const before = main.asked.length

          changed = true
          store.follow("k1")
          const listedAgain = new Set<string>()
          while (listedAgain.size < 9) {
            yield* Effect.sleep("5 millis")
            for (const { tag, payload } of main.asked.slice(before))
              if (tag === "GetRepositoryFolder")
                listedAgain.add((payload as { path?: string }).path ?? "")
            held.splice(0).forEach((answer) => answer())
          }
          expect(most).toBe(4)
          expect(listedAgain).toEqual(new Set(["", ...names.slice(2)]))

          const sent = main.asked.length
          store.open("d0")
          expect(store.get().folders.get("d0")?._tag).toBe("Read")
          for (let i = 0; i < 20 && main.asked.length < sent + 2; i++) {
            yield* Effect.sleep("5 millis")
            held.splice(0).forEach((answer) => answer())
          }
          expect(
            main.asked.slice(sent).map(({ payload }) => (payload as { path?: string }).path),
          ).toEqual(["d0", "d0/in"])
          store.open("d1")
          for (let i = 0; i < 20 && main.asked.length < sent + 3; i++) {
            yield* Effect.sleep("5 millis")
            held.splice(0).forEach((answer) => answer())
          }
          store.close("d5")
          store.open("d5")
          yield* Effect.sleep("20 millis")
          expect(
            main.asked.slice(sent).map(({ payload }) => (payload as { path?: string }).path),
          ).toEqual(["d0", "d0/in", "d1"])
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
  })

  it("shows another file as read for the first time, and the answer to the last pick only, telling main to drop the others", async () => {
    const later = new Map<string, () => void>()
    const main = fakeMain((tag, payload) => {
      const { path = "" } = payload as { path?: string }
      if (tag === "GetRepositoryFolder") return TOP
      if (path === "old.txt") return text("old.txt", "remove me\n")
      return new Promise((resolve) => {
        later.set(path, () => resolve(text(path, `# ${path}\n`)))
      })
    })
    const sent: Array<{
      readonly _tag: string
      readonly id?: string
      readonly requestId?: string
    }> = []
    const bridge = {
      ...main.bridge,
      send: (message: string) => {
        sent.push(JSON.parse(message))
        main.bridge.send(message)
      },
    }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { store, changes } = yield* started({ ...main, bridge })
          yield* until(changes, (files) => files.folders.get("")?._tag === "Read")
          store.pick("main.tf")
          yield* Effect.sleep("20 millis")
          store.pick("README.md")
          yield* Effect.sleep("20 millis")
          store.pick("old.txt")
          expect(store.get().picked).toEqual({ _tag: "Reading", path: "old.txt" })
          yield* until(changes, (files) => files.picked?._tag === "Read")
          later.get("main.tf")?.()
          later.get("README.md")?.()
          yield* Effect.sleep("30 millis")
          expect(store.get().picked).toEqual({ _tag: "Read", file: text("old.txt", "remove me\n") })
          const files = sent.filter(
            (one) =>
              one._tag === "Request" && (one as { tag?: string }).tag === "GetRepositoryFile",
          )
          expect(
            sent.filter((one) => one._tag === "Interrupt").map((one) => one.requestId),
          ).toEqual(files.slice(0, 2).map((one) => one.id))
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
  })

  it("tells main to drop the reads out once stopped, and sets nothing they would have given", async () => {
    let answerTop: (() => void) | undefined
    const main = fakeMain(
      () =>
        new Promise((resolve) => {
          answerTop = () => resolve(TOP)
        }),
    )
    const sent: Array<{ readonly _tag: string }> = []
    const bridge = {
      ...main.bridge,
      send: (message: string) => {
        sent.push(JSON.parse(message))
        main.bridge.send(message)
      },
    }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngineClient(bridge)
          const store = makeAllFilesStore(engine, SESSION, BLOCK, "k0", makeLiveStore())
          const stop = store.start()
          yield* Effect.sleep("20 millis")
          stop()
          expect(sent.filter((one) => one._tag === "Interrupt")).toHaveLength(1)
          answerTop?.()
          yield* Effect.sleep("30 millis")
          expect(store.get().folders.get("")).toEqual({ _tag: "Reading" })
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
  })

  it("reads nothing more once stopped", async () => {
    const main = fakeMain((tag) => (tag === "GetRepositoryFolder" ? TOP : text("main.tf", "")))
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngineClient(main.bridge)
          const store = makeAllFilesStore(engine, SESSION, BLOCK, "k0", makeLiveStore())
          const stop = store.start()
          yield* Effect.sleep("30 millis")
          stop()
          store.open("modules")
          store.pick("main.tf")
          store.follow("k1")
          yield* Effect.sleep("30 millis")
          expect(asked(main)).toEqual(["GetRepositoryFolder:"])
          expect(store.get().picked).toBeUndefined()
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
  })
})
