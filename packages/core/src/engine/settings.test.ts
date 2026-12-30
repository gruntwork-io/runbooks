import { describe, expect, it } from "bun:test"
import {
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Scope,
  Stream,
  Struct,
} from "effect"
import { MAX_SETTINGS_BYTES, SettingsFile } from "../services/SettingsFile.ts"
import { shapeOf } from "../test-utils/schemaShape.ts"
import {
  type MemorySettingsFile,
  memorySettingsFile,
  SETTINGS_PATH,
} from "../test-utils/TestSettingsFile.ts"
import {
  Caller,
  HIDDEN_LIMITS,
  type Origin,
  Settings,
  type SettingsChange,
  type SettingsNotSaved,
  type SettingsView,
} from "./protocol.ts"
import {
  DEFAULT_SETTINGS,
  SETTINGS_VERSION,
  SettingsStore,
  type SettingsStoreShape,
} from "./settings.ts"

const ADDED_TO_VERSION_1 = [
  "autoAccept",
  "editedFiles",
  "zoom",
  "contentsWithChapters",
  "contentsWithoutChapters",
] as const

const fileOf = (settings: Record<string, unknown>, version = 1) =>
  JSON.stringify({ version, settings })

const savedIn = (file: MemorySettingsFile): unknown => JSON.parse(file.text() ?? "null")

const withStore = <A, E>(
  file: MemorySettingsFile,
  use: (store: SettingsStoreShape) => Effect.Effect<A, E, Caller>,
  origin: Origin = "person",
): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* use(yield* SettingsStore)
    }).pipe(
      Effect.provide(SettingsStore.layer),
      Effect.provide(file.layer),
      Effect.provideService(Caller, { origin }),
    ),
  )

const viewOf = (file: MemorySettingsFile) => withStore(file, (store) => store.get)

const change = (file: MemorySettingsFile, changes: SettingsChange) =>
  withStore(file, (store) => store.change(changes))

describe("the settings store", () => {
  it("starts from the defaults with no settings file, and writes none until a person changes one", async () => {
    const file = memorySettingsFile()
    expect(await viewOf(file)).toEqual({
      settings: DEFAULT_SETTINGS,
      file: SETTINGS_PATH,
      problems: [],
    })
    expect(file.replaced).toEqual([])
    expect(DEFAULT_SETTINGS).toMatchObject({
      contentsWithChapters: true,
      contentsWithoutChapters: false,
    })
  })

  it("applies the settings the file holds, and the defaults for the rest", async () => {
    const file = memorySettingsFile(fileOf({ theme: "dark", caBundleFile: "/etc/corp/ca.pem" }))
    const { settings, problems } = await viewOf(file)
    expect(settings).toEqual({
      ...DEFAULT_SETTINGS,
      theme: "dark",
      caBundleFile: "/etc/corp/ca.pem",
    })
    expect(problems).toEqual([])
  })

  it("saves a change, applies it, and has it after a restart", async () => {
    const file = memorySettingsFile()
    const changed = await change(file, { theme: "light", proxy: "http://proxy.corp:3128" })
    const expected: Settings = {
      ...DEFAULT_SETTINGS,
      theme: "light",
      proxy: "http://proxy.corp:3128",
    }
    expect(changed).toEqual({
      _tag: "Changed",
      settings: { settings: expected, file: SETTINGS_PATH, problems: [] },
    })
    expect((await viewOf(file)).settings).toEqual(expected)
  })

  it("saves only what a person set, so a default that changes later still applies", async () => {
    const file = memorySettingsFile(fileOf({ theme: "dark" }))
    await change(file, { instructionMode: true })
    expect(savedIn(file)).toEqual({
      version: 1,
      settings: { theme: "dark", instructionMode: true },
    })
  })

  it("keeps a value it does not take: shows the default, names it, and writes it back until a change sets it", async () => {
    const file = memorySettingsFile(fileOf({ theme: "purple", instructionMode: true }))
    const view = await viewOf(file)
    expect(view.settings).toEqual({ ...DEFAULT_SETTINGS, instructionMode: true })
    expect(view.problems).toEqual([
      { _tag: "InvalidSetting", setting: "theme", message: expect.stringContaining('"light"') },
    ])

    await change(file, { instructionMode: false })
    expect(savedIn(file)).toEqual({
      version: 1,
      settings: { theme: "purple", instructionMode: false },
    })
    expect((await viewOf(file)).problems).toHaveLength(1)

    const fixed = await change(file, { theme: "dark" })
    expect(fixed._tag === "Changed" && fixed.settings.problems).toEqual([])
    expect(savedIn(file)).toEqual({
      version: 1,
      settings: { theme: "dark", instructionMode: false },
    })
  })

  it("writes the template's file over an edited one by default, reads each choice for edited files a file holds, and keeps one it does not take as the default, named", async () => {
    const choices = await Promise.all(
      ["template", "mine", "ask", "theirs"].map((editedFiles) =>
        viewOf(memorySettingsFile(fileOf({ editedFiles }))),
      ),
    )
    expect([
      DEFAULT_SETTINGS.editedFiles,
      ...choices.map(({ settings, problems }) => [
        settings.editedFiles,
        problems.map((problem) => ("setting" in problem ? problem.setting : problem._tag)),
      ]),
    ]).toEqual([
      "template",
      ["template", []],
      ["mine", []],
      ["ask", []],
      ["template", ["editedFiles"]],
    ])
    const file = memorySettingsFile()
    await change(file, { editedFiles: "ask" })
    expect([savedIn(file), (await viewOf(file)).settings.editedFiles]).toEqual([
      { version: 1, settings: { editedFiles: "ask" } },
      "ask",
    ])
  })

  it("auto-accepts by default, reads auto-accept turned off from a file, and saves it off", async () => {
    const off = await viewOf(memorySettingsFile(fileOf({ autoAccept: false })))
    const file = memorySettingsFile()
    await change(file, { autoAccept: false })
    expect([
      DEFAULT_SETTINGS.autoAccept,
      (await viewOf(memorySettingsFile())).settings.autoAccept,
      off.settings.autoAccept,
      off.problems,
      savedIn(file),
    ]).toEqual([true, true, false, [], { version: 1, settings: { autoAccept: false } }])
  })

  it("keeps a setting it does not know, names it, and writes it back", async () => {
    const file = memorySettingsFile(fileOf({ theme: "dark", density: "compact" }))
    expect((await viewOf(file)).problems).toEqual([{ _tag: "UnknownSetting", setting: "density" }])
    await change(file, { theme: "light" })
    expect(savedIn(file)).toEqual({
      version: 1,
      settings: { theme: "light", density: "compact" },
    })
  })

  it("reads a newer version's settings it knows, refuses every change, and never writes the file", async () => {
    const text = fileOf({ theme: "dark", density: "compact", proxy: { url: "http://p:1" } }, 2)
    const file = memorySettingsFile(text)
    const view = await viewOf(file)
    expect(view.settings).toEqual({ ...DEFAULT_SETTINGS, theme: "dark" })
    expect(view.problems).toEqual([{ _tag: "Newer", version: 2 }])

    expect(await change(file, { theme: "light" })).toEqual({
      _tag: "ReadOnly",
      problem: { _tag: "Newer", version: 2 },
    })
    expect(file.replaced).toEqual([])
    expect(file.text()).toBe(text)
    expect((await viewOf(file)).settings.theme).toBe("dark")
  })

  describe("a file that is not settings", () => {
    const tooMany = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`s${i}`, i]))
    const files: ReadonlyArray<readonly [string, string, RegExp]> = [
      ["not JSON", '{"version": 1, "settings": {"theme": "dark"', /not JSON/],
      ["larger than the limit", " ".repeat(MAX_SETTINGS_BYTES + 1), /larger than 65536 bytes/],
      ["JSON that is not an object", "[]", /Expected/],
      ["no version", JSON.stringify({ settings: { theme: "dark" } }), /version/],
      ["version 0", fileOf({ theme: "dark" }, 0), /version/],
      [
        "settings that are not an object",
        JSON.stringify({ version: 1, settings: "dark" }),
        /settings/,
      ],
      ["more settings than any version has", fileOf(tooMany), /settings/],
    ]

    for (const [what, text, reason] of files)
      it(`is copied aside, whole, and left in place, and the defaults apply: ${what}`, async () => {
        const file = memorySettingsFile(text)
        const view = await viewOf(file)
        expect(view.settings).toEqual(DEFAULT_SETTINGS)
        expect(view.problems).toEqual([
          { _tag: "KeptAside", reason: expect.stringMatching(reason), keptAt: expect.any(String) },
        ])
        expect(file.aside()).toBe(text)
        expect(file.text()).toBe(text)
        expect(file.replaced).toEqual([])
      })

    it("is replaced by the next change, and its copy stays", async () => {
      const text = "{not json"
      const file = memorySettingsFile(text)
      expect(await change(file, { theme: "dark" })).toMatchObject({ _tag: "Changed" })
      expect(savedIn(file)).toEqual({ version: 1, settings: { theme: "dark" } })
      expect(file.aside()).toBe(text)
    })
  })

  it("never replaces a file it could not read, or could not copy aside: every change is refused", async () => {
    const unreadable = memorySettingsFile(fileOf({ theme: "dark" }), { read: true })
    expect((await viewOf(unreadable)).problems).toEqual([
      { _tag: "Unreadable", reason: "It could not be read: disk error" },
    ])
    expect(await change(unreadable, { theme: "light" })).toMatchObject({
      _tag: "ReadOnly",
      problem: { _tag: "Unreadable" },
    })
    expect(unreadable.replaced).toEqual([])

    const stuck = memorySettingsFile("{not json", { keepAside: true })
    const view = await viewOf(stuck)
    expect(view.settings).toEqual(DEFAULT_SETTINGS)
    expect(view.problems).toEqual([
      { _tag: "Unreadable", reason: expect.stringMatching(/not JSON.*could not be copied aside/) },
    ])
    expect(await change(stuck, { theme: "light" })).toMatchObject({ _tag: "ReadOnly" })
    expect(stuck.replaced).toEqual([])
    expect(stuck.text()).toBe("{not json")
  })

  it("lets an agent read the settings", async () => {
    const file = memorySettingsFile(fileOf({ agentAccess: true }))
    const { settings } = await withStore(file, (store) => store.get, "agent")
    expect(settings.agentAccess).toBe(true)
  })

  it("never saves a setting the protocol does not have, whatever an in-process caller passes", async () => {
    const file = memorySettingsFile()
    const changes: SettingsChange = Object.assign({ theme: "dark" as const }, { fontSize: 14 })
    const changed = await change(file, changes)
    expect(changed._tag === "Changed" && changed.settings.settings).not.toHaveProperty("fontSize")
    expect(savedIn(file)).toEqual({ version: 1, settings: { theme: "dark" } })
  })

  it("changes nothing when the file cannot be written", async () => {
    const file = memorySettingsFile(undefined, { replace: true })
    const failed = await withStore(file, (store) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(store.change({ theme: "dark" }))
        return { error, after: yield* store.get }
      }),
    )
    expect(failed.error).toMatchObject({
      _tag: "SettingsNotSaved",
      file: SETTINGS_PATH,
      message: "disk error",
    })
    expect(failed.after.settings).toEqual(DEFAULT_SETTINGS)
  })

  it.each<
    [
      string,
      (store: SettingsStoreShape) => Effect.Effect<unknown, SettingsNotSaved>,
      SettingsChange,
    ]
  >([
    ["a change", (store) => store.change({ theme: "dark" }), { theme: "dark" }],
    [
      "a hide",
      (store) => store.hide("/runbooks/a/runbook.mdx", "welcome"),
      { hiddenInRunbooks: [{ runbook: "/runbooks/a/runbook.mdx", keys: ["welcome"] }] },
    ],
  ])(
    "keeps %s whose caller goes while the file is being written, and writes the next change after it",
    async (_, write, wrote) => {
      const file = memorySettingsFile()
      const { writesBeforeItEnds, after } = await Effect.runPromise(
        Effect.gen(function* () {
          const written = yield* Deferred.make<void>()
          const finish = yield* Deferred.make<void>()
          const slowFile = Layer.effect(
            SettingsFile,
            Effect.map(SettingsFile, (files) =>
              SettingsFile.of({
                ...files,
                replace: (text) =>
                  files
                    .replace(text)
                    .pipe(
                      Effect.andThen(Deferred.succeed(written, undefined)),
                      Effect.andThen(Deferred.await(finish)),
                    ),
              }),
            ),
          ).pipe(Layer.provide(file.layer))
          return yield* Effect.gen(function* () {
            const store = yield* SettingsStore
            const now = { startImmediately: true }
            const writing = yield* Effect.forkChild(write(store), now)
            yield* Deferred.await(written)
            const gone = yield* Effect.forkChild(Fiber.interrupt(writing), now)
            const next = yield* Effect.forkChild(store.change({ zoom: 1 }), now)
            const writes = file.replaced.length
            yield* Deferred.succeed(finish, undefined)
            yield* Fiber.join(gone)
            yield* Fiber.join(next)
            return { writesBeforeItEnds: writes, after: (yield* store.get).settings }
          }).pipe(Effect.provide(SettingsStore.layer), Effect.provide(slowFile))
        }),
      )
      const both = { ...DEFAULT_SETTINGS, ...wrote, zoom: 1 }
      expect(writesBeforeItEnds).toBe(1)
      expect(after).toEqual(both)
      expect((await viewOf(file)).settings).toEqual(both)
    },
  )

  it.each<
    [
      string,
      (store: SettingsStoreShape) => Effect.Effect<unknown, SettingsNotSaved>,
      SettingsChange,
    ]
  >([
    ["a change", (store) => store.change({ zoom: 1 }), { zoom: 1 }],
    [
      "a hide",
      (store) => store.hide("/runbooks/a/runbook.mdx", "welcome"),
      { hiddenInRunbooks: [{ runbook: "/runbooks/a/runbook.mdx", keys: ["welcome"] }] },
    ],
  ])("saves %s whose caller goes while it waits for a write before it", async (_, write, wrote) => {
    const file = memorySettingsFile()
    await Effect.runPromise(
      Effect.gen(function* () {
        const written = yield* Deferred.make<void>()
        const finish = yield* Deferred.make<void>()
        const slowFile = Layer.effect(
          SettingsFile,
          Effect.map(SettingsFile, (files) =>
            SettingsFile.of({
              ...files,
              replace: (text) =>
                files
                  .replace(text)
                  .pipe(
                    Effect.andThen(Deferred.succeed(written, undefined)),
                    Effect.andThen(Deferred.await(finish)),
                  ),
            }),
          ),
        ).pipe(Layer.provide(file.layer))
        yield* Effect.gen(function* () {
          const store = yield* SettingsStore
          const now = { startImmediately: true }
          const first = yield* Effect.forkChild(store.change({ theme: "dark" }), now)
          yield* Deferred.await(written)
          const waiting = yield* Effect.forkChild(write(store), now)
          const gone = yield* Effect.forkChild(Fiber.interrupt(waiting), now)
          yield* Deferred.succeed(finish, undefined)
          yield* Fiber.join(first)
          yield* Fiber.join(gone)
        }).pipe(Effect.provide(SettingsStore.layer), Effect.provide(slowFile))
      }),
    )
    expect((await viewOf(file)).settings).toEqual({
      ...DEFAULT_SETTINGS,
      theme: "dark",
      ...wrote,
    })
  })

  it("refuses a change that would make the file larger than it reads, and writes nothing", async () => {
    const file = memorySettingsFile(fileOf({ note: "x".repeat(MAX_SETTINGS_BYTES - 1000) }))
    const refused = await withStore(file, (store) =>
      Effect.flip(store.change({ caBundleFile: `/${"c".repeat(4000)}` })),
    )
    expect(refused).toMatchObject({
      _tag: "SettingsNotSaved",
      message: `The settings would be larger than ${MAX_SETTINGS_BYTES} bytes.`,
    })
    expect(file.replaced).toEqual([])
  })

  it("shows a watcher the settings now, then the latest after each change", async () => {
    const themes = await withStore(memorySettingsFile(), (store) =>
      Effect.scoped(
        Effect.gen(function* () {
          const pull = yield* Stream.toPull(store.watch)
          const seen: SettingsView[] = [...(yield* pull)]
          yield* store.change({ theme: "dark" })
          seen.push(...(yield* pull))
          yield* store.change({ theme: "light" })
          yield* store.change({ instructionMode: true })
          seen.push(...(yield* pull))
          expect(Option.isNone(yield* Effect.timeoutOption(pull, "50 millis"))).toBe(true)
          return seen.map(({ settings }) => [settings.theme, settings.instructionMode])
        }),
      ),
    )
    expect(themes).toEqual([
      ["system", false],
      ["dark", false],
      ["light", true],
    ])
  })

  it("ends each watch when the store closes, so a watcher does not wait forever", async () => {
    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const storeScope = yield* Scope.make()
        const context = yield* Layer.buildWithScope(
          SettingsStore.layer.pipe(Layer.provide(memorySettingsFile().layer)),
          storeScope,
        )
        const watcher = yield* Effect.forkChild(
          Stream.runCollect(Context.get(context, SettingsStore).watch),
          { startImmediately: true },
        )
        yield* Scope.close(storeScope, Exit.void)
        return yield* Fiber.join(watcher).pipe(Effect.timeout("1 second"))
      }),
    )
    expect(seen.map(({ settings }) => settings.theme)).toEqual(["system"])
  })
})

describe("the settings file's settings", () => {
  const SHAPES: Readonly<Record<number, string>> = { 1: "d8d2599777336cc5" }

  it("match the shape listed for SETTINGS_VERSION: a rename, a removal or a new meaning is listed with a new version, an added setting as an addition an older release keeps", () => {
    expect(Object.hasOwn(SHAPES, SETTINGS_VERSION)).toBe(true)
    expect(shapeOf(Settings.mapFields(Struct.omit(ADDED_TO_VERSION_1)))).toBe(
      SHAPES[SETTINGS_VERSION]!,
    )
  })
})

describe("the settings files version 1 wrote", () => {
  const keys = Array.from({ length: 16 }, (_, k) =>
    `k${String(k).padStart(2, "0")}`.padEnd(64, "x"),
  )
  const hidden = Array.from({ length: 16 }, (_, n) => ({
    runbook: `/${"r".repeat(1018)}${String(n).padStart(5, "0")}`,
    keys,
  }))
  const THEMES = ["light", "dark", "system"]

  const FILES: ReadonlyArray<{ readonly title: string; readonly text: string }> = [
    {
      title: "every setting at a value other than its default",
      text: '{"version":1,"settings":{"theme":"dark","instructionMode":true,"runbookWidth":1200,"askAboutGeneratedFiles":false,"caBundleFile":"/etc/ssl/certs/corp-ca.pem","proxy":"http://proxy.example.com:3128","agentAccess":true,"confirmAgentRuns":false,"hiddenInRunbooks":[{"runbook":"/runbooks/a/runbook.mdx","keys":["welcome","billing"]},{"runbook":"/runbooks/b/runbook.mdx","keys":["x"]}]}}',
    },
    ...THEMES.map((theme) => ({
      title: `the ${theme} theme and every other setting at its default`,
      text: `{"version":1,"settings":{"theme":"${theme}","instructionMode":false,"runbookWidth":null,"askAboutGeneratedFiles":true,"caBundleFile":null,"proxy":null,"agentAccess":false,"confirmAgentRuns":true,"hiddenInRunbooks":[]}}`,
    })),
    {
      title: "the smallest value each setting takes",
      text: '{"version":1,"settings":{"theme":"system","instructionMode":true,"runbookWidth":1,"askAboutGeneratedFiles":false,"caBundleFile":"/","proxy":"http://a","agentAccess":true,"confirmAgentRuns":false,"hiddenInRunbooks":[{"runbook":"/","keys":["k"]}]}}',
    },
    {
      title: "the largest value each setting takes",
      text: `{"version":1,"settings":{"theme":"light","instructionMode":true,"runbookWidth":9007199254740991,"askAboutGeneratedFiles":true,"caBundleFile":"/${"c".repeat(4095)}","proxy":"http://${"p".repeat(2039)}:1","agentAccess":true,"confirmAgentRuns":true,"hiddenInRunbooks":${JSON.stringify(hidden)}}}`,
    },
    {
      title: "a Windows path, an https proxy at an address and keys in another script",
      text: '{"version":1,"settings":{"theme":"dark","instructionMode":false,"runbookWidth":80,"askAboutGeneratedFiles":true,"caBundleFile":"C:\\\\certs\\\\ca.pem","proxy":"https://10.0.0.1:8443/","agentAccess":false,"confirmAgentRuns":true,"hiddenInRunbooks":[{"runbook":"C:\\\\runbooks\\\\文書\\\\runbook.mdx","keys":["ようこそ","\\ud83d\\ude00"]}]}}',
    },
    {
      title: "a network path and a proxy at an IPv6 address",
      text: '{"version":1,"settings":{"theme":"light","instructionMode":false,"runbookWidth":null,"askAboutGeneratedFiles":false,"caBundleFile":"\\\\\\\\server\\\\share\\\\ca.pem","proxy":"http://[::1]:3128","agentAccess":false,"confirmAgentRuns":false,"hiddenInRunbooks":[{"runbook":"\\\\\\\\server\\\\share\\\\runbook.mdx","keys":["a"]}]}}',
    },
  ]

  for (const { title, text } of FILES)
    it(`reads ${title} as the settings it holds, with no problem`, async () => {
      const view = await viewOf(memorySettingsFile(text))
      expect(view.problems).toEqual([])
      expect(view.settings).toEqual({
        ...Struct.pick(DEFAULT_SETTINGS, ADDED_TO_VERSION_1),
        ...(JSON.parse(text) as { settings: Settings }).settings,
      })
    })

  it("hold a value of every setting the schema has", () => {
    const named = FILES.flatMap(({ text }) => Object.keys(JSON.parse(text).settings as object))
    expect([...new Set(named), ...ADDED_TO_VERSION_1].sort()).toEqual(
      Object.keys(Settings.fields).sort(),
    )
  })
})

describe("the settings store hiding a key in a runbook", () => {
  const A = "/runbooks/a/runbook.mdx"
  const B = "/runbooks/b/runbook.mdx"
  const hiddenIn = (view: SettingsView) => view.settings.hiddenInRunbooks

  it("keeps both of two hides two windows ask for at once, though the file takes time to write", async () => {
    const file = memorySettingsFile(undefined, {}, { writesPause: true })
    const after = await withStore(file, (store) =>
      Effect.gen(function* () {
        yield* Effect.all([store.hide(A, "welcome"), store.hide(B, "billing")], {
          concurrency: "unbounded",
        })
        return yield* store.get
      }),
    )
    expect(
      new Set(hiddenIn(after).map(({ runbook, keys }) => `${runbook} ${keys.join()}`)),
    ).toEqual(new Set([`${A} welcome`, `${B} billing`]))
    expect(hiddenIn(await viewOf(file))).toEqual(hiddenIn(after))
  })

  it("puts the runbook hidden in last first, and its key first in it, once", async () => {
    const after = await withStore(memorySettingsFile(), (store) =>
      Effect.gen(function* () {
        yield* store.hide(A, "welcome")
        yield* store.hide(B, "welcome")
        yield* store.hide(A, "billing")
        return yield* store.hide(A, "welcome")
      }),
    )
    expect(after._tag === "Changed" && hiddenIn(after.settings)).toEqual([
      { runbook: A, keys: ["billing", "welcome"] },
      { runbook: B, keys: ["welcome"] },
    ])
  })

  it("forgets the runbooks hidden in longest ago, rather than refuse a hide that would pass the file's size", async () => {
    // Each path and key as long as the setting takes, in characters of three bytes each.
    const runbook = (n: number) => `/${"文".repeat(1000)}/${String(n).padStart(2, "0")}.mdx`
    const key = (n: number) => `${"鍵".repeat(60)}${String(n).padStart(2, "0")}`
    const file = memorySettingsFile()
    const results = await withStore(file, (store) =>
      Effect.gen(function* () {
        const tags: string[] = []
        for (let r = 0; r < 16; r += 1)
          for (let k = 0; k < 16; k += 1) tags.push((yield* store.hide(runbook(r), key(k)))._tag)
        return tags
      }),
    )
    expect(new Set(results)).toEqual(new Set(["Changed"]))
    expect(new TextEncoder().encode(file.text() ?? "").length).toBeLessThanOrEqual(
      MAX_SETTINGS_BYTES,
    )
    const kept = hiddenIn(await viewOf(file))
    expect(kept[0]?.runbook).toBe(runbook(15))
    expect([...(kept[0]?.keys ?? [])]).toEqual(Array.from({ length: 16 }, (_, k) => key(15 - k)))
    expect(kept.map((entry) => entry.runbook)).toEqual(
      Array.from({ length: kept.length }, (_, n) => runbook(15 - n)),
    )
    expect(kept.length).toBeLessThan(16)
  })

  it("keeps the 16 runbooks hidden in last, and forgets the one hidden in longest ago", async () => {
    const runbook = (n: number) => `/runbooks/r${n}/runbook.mdx`
    const after = await withStore(memorySettingsFile(), (store) =>
      Effect.gen(function* () {
        for (let n = 0; n < 17; n += 1) yield* store.hide(runbook(n), "welcome")
        return yield* store.get
      }),
    )
    expect(hiddenIn(after).map((entry) => entry.runbook)).toEqual(
      Array.from({ length: 16 }, (_, n) => runbook(16 - n)),
    )
  })

  it("keeps the 16 keys hidden in last in a runbook, and forgets the one hidden in longest ago", async () => {
    const key = (n: number) => `key${n}`
    const after = await withStore(memorySettingsFile(), (store) =>
      Effect.gen(function* () {
        for (let n = 0; n < 17; n += 1) yield* store.hide(A, key(n))
        return yield* store.get
      }),
    )
    expect(hiddenIn(after).map((entry) => entry.runbook)).toEqual([A])
    expect([...(hiddenIn(after)[0]?.keys ?? [])]).toEqual(
      Array.from({ length: 16 }, (_, n) => key(16 - n)),
    )
  })

  it("refuses a runbook path longer than the setting keeps, and saves nothing", async () => {
    const file = memorySettingsFile()
    const refused = await withStore(file, (store) =>
      Effect.flip(store.hide(`/${"r".repeat(HIDDEN_LIMITS.runbookPath)}`, "welcome")),
    )
    expect(refused).toMatchObject({
      _tag: "SettingsNotSaved",
      message: `The runbook's path is longer than the ${HIDDEN_LIMITS.runbookPath} characters the settings keep.`,
    })
    expect(file.replaced).toEqual([])
  })

  it("saves nothing to a file a newer Runbooks wrote, and says so", async () => {
    const file = memorySettingsFile(fileOf({ theme: "dark" }, 2))
    const answer = await withStore(file, (store) => store.hide(A, "welcome"))
    expect(answer).toEqual({ _tag: "ReadOnly", problem: { _tag: "Newer", version: 2 } })
    expect(file.replaced).toEqual([])
    const empty = memorySettingsFile(fileOf({}, 99))
    const refused = await withStore(empty, (store) => store.hide(A, "welcome"))
    expect(refused).toEqual({ _tag: "ReadOnly", problem: { _tag: "Newer", version: 99 } })
    expect(empty.replaced).toEqual([])
  })
})
