import { describe, expect, it } from "bun:test"
import { Effect, Fiber, Schema } from "effect"
import { DocumentView, SessionId, Settings } from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { dies, fails, fakeMain } from "./fakeMain.ts"
import { followingOf } from "./following.ts"
import { askToHide, hiddenKeysIn } from "./hidden.ts"
import { makeSettingsStore } from "./settings.ts"

// What the person asked a runbook's display blocks not to show again (the
// `hiddenInRunbooks` setting): the keys hidden in a runbook, as the window
// reads them, and the window asking the engine to hide one in its session's
// runbook, against a main that answers `HideInRunbook` as a test says. Each
// value is the JSON main sends.

const A = "/runbooks/a/runbook.mdx"
const SESSION = "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed"
const B = "/runbooks/b/runbook.mdx"

const SETTINGS = Schema.decodeUnknownSync(Settings)({
  theme: "system",
  instructionMode: false,
  runbookWidth: null,
  askAboutGeneratedFiles: true,
  autoAccept: false,
  caBundleFile: null,
  proxy: null,
  agentAccess: false,
  confirmAgentRuns: true,
  hiddenInRunbooks: [],
})

/** The runbook a follower opened: hiding needs nothing from it. */
const OPENED = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"0".repeat(64)}`,
  tree: { type: "root", children: [] },
  blocks: [],
  warnings: [],
})

describe("what a runbook's display blocks were hidden under", () => {
  it("is kept by runbook: the same key in another runbook is not hidden", () => {
    const hidden = [{ runbook: A, keys: ["welcome"] as const }]
    expect(hiddenKeysIn(hidden, A)).toEqual(["welcome"])
    expect(hiddenKeysIn(hidden, B)).toEqual([])
  })
})

const SESSION_ID = Schema.decodeSync(SessionId)(SESSION)

/** The settings with `key` hidden in A, as main answers `HideInRunbook`. */
const hiddenInA = (payload: unknown) => {
  const { key } = payload as { readonly key: string }
  return {
    _tag: "Changed",
    settings: {
      settings: { ...SETTINGS, hiddenInRunbooks: [{ runbook: A, keys: [key] }] },
      file: "/data/settings.json",
      problems: [],
    },
  }
}

/** A main that answers `HideInRunbook` with `answer`, or, by default, the settings with the key hidden. */
const hidingWith = (answer?: unknown) =>
  fakeMain((tag, payload) => {
    if (tag !== "HideInRunbook") return undefined
    return answer ?? hiddenInA(payload)
  })

/** Asks main to hide `key` in the session's runbook, from `settings`, and gives what was sent, what the window keeps, and why the hide was not kept. */
const hiding = (main: ReturnType<typeof fakeMain>, key: string, settings: Settings | undefined) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const engine = yield* makeEngineClient(main.bridge)
        const store = makeSettingsStore(settings)
        const notKept = yield* askToHide(engine, store, SESSION_ID, key)
        return {
          sent: main.asked.flatMap(({ tag, payload }) =>
            tag === "HideInRunbook" ? [payload] : [],
          ),
          kept: store.get(),
          notKept,
        }
      }),
    ).pipe(Effect.timeout("2 seconds")),
  )

describe("the window asking the engine to hide a key in its session's runbook", () => {
  it("names its session and the key, and keeps the settings the engine answers with", async () => {
    const { sent, kept, notKept } = await hiding(hidingWith(), "welcome", SETTINGS)
    expect(sent).toEqual([{ session: SESSION, key: "welcome" }])
    expect(kept?.hiddenInRunbooks).toEqual([{ runbook: A, keys: ["welcome"] }])
    expect(notKept).toBeUndefined()
  })

  it("asks even before the settings are read: the engine holds what is hidden", async () => {
    const { sent } = await hiding(hidingWith(), "welcome", undefined)
    expect(sent).toEqual([{ session: SESSION, key: "welcome" }])
  })

  it("sends one hide at a time, each once the one before was answered", async () => {
    let answerFirst = () => {}
    const main = fakeMain((tag, payload) => {
      if (tag !== "HideInRunbook") return undefined
      // The first hide waits until the test answers it.
      if (main.asked.filter((asked) => asked.tag === "HideInRunbook").length > 1)
        return hiddenInA(payload)
      return new Promise((done) => {
        answerFirst = () => done(hiddenInA(payload))
      })
    })
    const hides = () =>
      main.asked.flatMap(({ tag, payload }) => (tag === "HideInRunbook" ? [payload] : []))
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngineClient(main.bridge)
          const following = followingOf(engine, SESSION_ID, {
            document: OPENED,
            settings: SETTINGS,
          })
          const both = yield* Effect.forkChild(
            Effect.all([following.hide("welcome"), following.hide("billing")], {
              concurrency: "unbounded",
            }),
          )
          yield* Effect.sleep("50 millis")
          expect(hides()).toHaveLength(1)
          answerFirst()
          yield* Fiber.join(both)
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
    expect(hides()).toEqual([
      { session: SESSION, key: "welcome" },
      { session: SESSION, key: "billing" },
    ])
  })

  it.each([
    [
      "a newer Runbooks wrote the file",
      { _tag: "ReadOnly", problem: { _tag: "Newer", version: 2 } },
      "A newer version of Runbooks wrote its settings file, so this one changes nothing in it.",
    ],
    [
      "the file could not be read",
      {
        _tag: "ReadOnly",
        problem: { _tag: "Unreadable", reason: "It could not be read: EACCES." },
      },
      "Its settings file cannot be changed. It could not be read: EACCES.",
    ],
    [
      "it could not be saved",
      fails({ _tag: "SettingsNotSaved", file: "/data/settings.json", message: "Disk full." }),
      "Disk full.",
    ],
    [
      "it takes this window for an agent",
      fails({ _tag: "Forbidden", command: "HideInRunbook", origin: "agent", reason: "personOnly" }),
      "The app did not answer as it should.",
    ],
    [
      "the call dies",
      dies({ name: "Error", message: "the settings could not be written" }),
      "The app did not answer as it should.",
    ],
  ])("keeps the settings it has, and says why, when %s", async (_, answer, why) => {
    const { sent, kept, notKept } = await hiding(hidingWith(answer), "welcome", SETTINGS)
    expect(sent).toHaveLength(1)
    expect(kept).toBe(SETTINGS)
    expect(notKept).toBe(why)
  })

  it("keeps why a hide was not kept, by key, for the note to say", async () => {
    const main = hidingWith({ _tag: "ReadOnly", problem: { _tag: "Newer", version: 2 } })
    const notKept = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngineClient(main.bridge)
          const following = followingOf(engine, SESSION_ID, {
            document: OPENED,
            settings: SETTINGS,
          })
          yield* following.hide("welcome")
          return following.notKept.get()
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
    expect([...notKept]).toEqual([
      [
        "welcome",
        "A newer version of Runbooks wrote its settings file, so this one changes nothing in it.",
      ],
    ])
  })
})
