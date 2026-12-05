import { describe, expect, it } from "bun:test"
import { Effect, Queue, Schema } from "effect"
import { DocumentView, SessionId, Settings } from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { type FakeMain, fakeMain } from "./fakeMain.ts"
import { followingOf } from "./following.ts"

// The window following a session: what it reads of the session's folder as it
// starts, and what its Browse… asks of the engine, against a main that answers
// `GetSessionFolder` and `PickPath` as a test says. Each answer is the JSON
// main sends.

const SESSION = "3fa85f64-5717-4562-b3fc-2c963f66afa6"
const DRAWN = `sha256:${"1".repeat(64)}`
const WORKING = "/work/sessions/3fa85f64"

const SETTINGS = Schema.decodeUnknownSync(Settings)({
  theme: "system",
  instructionMode: false,
  runbookWidth: null,
  askAboutGeneratedFiles: true,
  caBundleFile: null,
  proxy: null,
  agentAccess: false,
  confirmAgentRuns: true,
  hiddenInRunbooks: [],
})

const OPENED_JSON = { hash: DRAWN, tree: { type: "root", children: [] }, blocks: [], warnings: [] }
const OPENED = Schema.decodeUnknownSync(DocumentView)(OPENED_JSON)

/** A main with a trusted session whose folder is WORKING, and whose dialog picks `picked`. */
const mainPicking = (picked: unknown) =>
  fakeMain((tag) => {
    switch (tag) {
      case "GetSession":
        return {
          session: SESSION,
          name: "deploy",
          path: "/runbooks/deploy/runbook.mdx",
          trust: { trusted: true, hash: DRAWN },
          blocks: [],
          shown: [],
          warnings: [],
        }
      case "GetDocument":
        return OPENED_JSON
      case "GetSessionFolder":
        return { folder: WORKING }
      case "PickPath":
        return picked
      default:
        return undefined
    }
  })

/** Follows the session `main` serves, once it has read its folder, and runs `use` on what it follows. */
const following = <A>(
  main: FakeMain,
  use: (following: ReturnType<typeof followingOf>) => Effect.Effect<A>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const engine = yield* makeEngineClient(main.bridge)
        const followed = followingOf(engine, Schema.decodeSync(SessionId)(SESSION), {
          document: OPENED,
          settings: SETTINGS,
        })
        const folderRead = yield* Queue.unbounded<void>()
        followed.sessionFolder.subscribe(() => Queue.offerUnsafe(folderRead, undefined))
        yield* Effect.acquireRelease(Effect.sync(followed.start), (stop) => Effect.sync(stop))
        yield* Queue.take(folderRead)
        return yield* use(followed)
      }),
    ).pipe(Effect.timeout("2 seconds")),
  )

describe("the window following a session", () => {
  it("reads the session's folder as it starts, once, for its own session, and keeps it for the values shown from it", async () => {
    const main = mainPicking({ _tag: "Cancelled" })
    const folder = await following(main, (followed) =>
      Effect.sync(() => followed.sessionFolder.get()),
    )
    expect(folder).toBe(WORKING)
    expect(main.asked.filter(({ tag }) => tag === "GetSessionFolder")).toEqual([
      { tag: "GetSessionFolder", payload: { session: SESSION } },
    ])
  })

  it("asks the engine for the OS's dialog for a form's Browse…, starting in the session's folder, and gives the text its field takes", async () => {
    const main = mainPicking({ _tag: "Picked", path: `${WORKING}/infra-live` })
    const picked = await following(main, (followed) =>
      followed.pickPath({ kind: "folder", relativeTo: "working" }),
    )
    expect(picked).toEqual({ _tag: "Picked", text: "infra-live" })
    expect(main.asked.filter(({ tag }) => tag === "PickPath")).toEqual([
      { tag: "PickPath", payload: { kind: "folder", startIn: WORKING } },
    ])
  })
})
