import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { MessageBoxOptions } from "electron"
import { Effect, Layer, Queue, Schema, type Scope } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { RemoteRunbooks } from "@runbooks/core/domain/system/remoteRunbooks"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import {
  type EngineClient,
  type EngineServed,
  Forbidden,
  SessionId,
  SessionName,
  UnknownSession,
} from "@runbooks/core/protocol"
import { type Launch, makeLaterLaunches } from "../launch.ts"
import { makeStopQuestion } from "../system/stopQuestion.ts"
import { testEngine } from "../test-utils/testEngine.ts"
import { keepRecentSessionsListed, makeRecentChanges, openRecentSession } from "./recent.ts"

const OVERRIDE = String.fromCodePoint(0x202e)

describe("the recent documents the app keeps", () => {
  const CLONES = "/data/clones"

  const kept = (addRecentDocument: (runbook: string) => void = () => {}) => {
    const logged: string[] = []
    const changes = makeRecentChanges(addRecentDocument, (line) => logged.push(line), CLONES)
    return { changes, logged }
  }

  it("adds a runbook to the system's recent documents, and tells each listener the list changed", () => {
    const added: string[] = []
    const { changes } = kept((runbook) => added.push(runbook))
    let told = 0
    changes.onChange(() => told++)
    Effect.runSync(changes.service.opened("/work/deploy/runbook.mdx"))
    expect(added).toEqual(["/work/deploy/runbook.mdx"])
    expect(told).toBe(1)
  })

  it("keeps a file that isn't a runbook out of the system's list, and still tells the listeners", () => {
    const added: string[] = []
    const { changes } = kept((runbook) => added.push(runbook))
    let told = 0
    changes.onChange(() => told++)
    Effect.runSync(changes.service.opened("/x/todo.txt"))
    expect(added).toEqual([])
    expect(told).toBe(1)
  })

  it("keeps a runbook in the clones folder, or in one under it, out of the system's list, and still tells the listeners", () => {
    const added: string[] = []
    const { changes } = kept((runbook) => added.push(runbook))
    let told = 0
    changes.onChange(() => told++)
    Effect.runSync(changes.service.opened(`${CLONES}/abc/runbook.mdx`))
    Effect.runSync(changes.service.opened(`${CLONES}/abc/deep/er/runbook.mdx`))
    expect(added).toEqual([])
    expect(told).toBe(2)
  })

  it("keeps a runbook beside the clones folder, which only starts with its name, in the system's list", () => {
    const added: string[] = []
    const { changes } = kept((runbook) => added.push(runbook))
    Effect.runSync(changes.service.opened(`${CLONES}-mine/runbook.mdx`))
    expect(added).toEqual([`${CLONES}-mine/runbook.mdx`])
  })

  it("logs, with the runbook's name marked, when the system takes none, and still tells the listeners", () => {
    let told = 0
    const { changes, logged } = kept(() => {
      throw new Error("No recent documents here.")
    })
    changes.onChange(() => told++)
    Effect.runSync(changes.service.opened(`/work/in${OVERRIDE}fra/runbook.mdx`))
    expect(told).toBe(1)
    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain("[U+202E]")
    expect(logged[0]).not.toContain(OVERRIDE)
  })

  it("tells the listeners when the saved sessions change, and none once one has stopped listening", () => {
    const { changes } = kept()
    let told = 0
    const stop = changes.onChange(() => told++)
    Effect.runSync(changes.service.changed)
    expect(told).toBe(1)
    stop()
    Effect.runSync(changes.service.changed)
    Effect.runSync(changes.service.opened("/work/x/runbook.mdx"))
    expect(told).toBe(1)
  })
})

describe("what the engine says opened", () => {
  let folder: string
  beforeEach(() => {
    folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-recent-")))
    mkdirSync(path.join(folder, "user data"))
    mkdirSync(path.join(folder, "deploy"))
    writeFileSync(path.join(folder, "deploy", "runbook.mdx"), "# Deploy\n")
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  const withEngine = <A>(
    use: (
      client: EngineClient,
      told: { readonly opened: string[]; changed: number },
    ) => Effect.Effect<A, unknown, Scope.Scope | EngineServed>,
    remoteRunbooks?: Layer.Layer<RemoteRunbooks>,
  ) => {
    const told = { opened: [] as string[], changed: 0 }
    return Effect.runPromise(
      Effect.flatMap(makeInProcessClient("person"), (client) => use(client, told)).pipe(
        Effect.scoped,
        Effect.provide(
          testEngine(folder, {
            recentSessions: {
              opened: (runbook) => Effect.sync(() => void told.opened.push(runbook)),
              changed: Effect.sync(() => told.changed++),
            },
            ...(remoteRunbooks === undefined ? {} : { remoteRunbooks }),
          }),
        ),
      ),
    ).then((answer) => ({ answer, told }))
  }

  const runbook = () => path.join(folder, "deploy", "runbook.mdx")

  it("tells RecentSessions of a runbook a person opened, once for each time", async () => {
    const { told } = await withEngine((client) =>
      Effect.gen(function* () {
        yield* client.OpenSession({ path: runbook() })
        yield* client.OpenSession({ path: runbook() })
      }),
    )
    expect(told.opened).toEqual([runbook(), runbook()])
  })

  it("tells it of nothing an agent opened", async () => {
    const { told } = await withEngine((person) =>
      Effect.gen(function* () {
        yield* person.ChangeSettings({ changes: { agentAccess: true } })
        const agent = yield* makeInProcessClient("agent")
        yield* agent.OpenSession({ path: runbook() })
      }),
    )
    expect(told.opened).toEqual([])
  })

  it("tells it of nothing a runbook from a URL opened", async () => {
    const remoteRunbooks = Layer.succeed(
      RemoteRunbooks,
      RemoteRunbooks.of({ open: () => Effect.void }),
    )
    const { told } = await withEngine(
      (client) =>
        Effect.gen(function* () {
          yield* client.LaunchRunbook({ path: runbook(), remote: "github.com/org/repo" })
        }),
      remoteRunbooks,
    )
    expect(told.opened).toEqual([])
  })

  it("tells it of a runbook opened by path once one was opened from a URL as a different file", async () => {
    const remoteRunbooks = Layer.succeed(
      RemoteRunbooks,
      RemoteRunbooks.of({ open: () => Effect.void }),
    )
    const other = path.join(folder, "other")
    mkdirSync(other)
    writeFileSync(path.join(other, "runbook.mdx"), "# Other\n")
    const { told } = await withEngine(
      (client) =>
        Effect.gen(function* () {
          yield* client.LaunchRunbook({ path: runbook(), remote: "github.com/org/repo" })
          yield* client.OpenSession({ path: path.join(other, "runbook.mdx") })
        }),
      remoteRunbooks,
    )
    expect(told.opened).toEqual([path.join(other, "runbook.mdx")])
  })

  it("tells it when a saved session is deleted", async () => {
    const { told } = await withEngine((client) =>
      Effect.gen(function* () {
        const opened = yield* client.OpenSession({ path: runbook() })
        if (opened._tag !== "Opened") throw new Error("The runbook did not open.")
        yield* client.CloseSession({ session: opened.session.session })
        const { sessions } = yield* client.ListSavedSessions({})
        const saved = sessions[0]
        if (saved === undefined) throw new Error("No session was saved.")
        yield* client.DeleteSavedSession({ session: saved.session })
      }),
    )
    expect(told.changed).toBe(2)
  })
})

describe("the recent sessions kept for the menu", () => {
  const until = async (done: () => boolean) => {
    while (!done()) {
      await new Promise((resolve) => {
        setTimeout(resolve, 1)
      })
    }
  }

  it("are listed without details until the window is shown, then with them, at once and at each change", async () => {
    const asked: unknown[] = []
    const listed: unknown[] = []
    const client = {
      ListSavedSessions: (payload: unknown) =>
        Effect.sync(() => {
          asked.push(payload)
          return { sessions: [], more: false }
        }),
    } as unknown as EngineClient
    const changes = makeRecentChanges(
      () => {},
      () => {},
      "/data/clones",
    )
    let show: () => void = () => {}
    const shown = new Promise<void>((resolve) => {
      show = resolve
    })
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* keepRecentSessionsListed(client, {
            shown,
            recents: changes,
            listed: (sessions) => void listed.push(sessions),
            log: () => {},
          })
          yield* Effect.promise(() => until(() => listed.length === 1))
          yield* changes.service.changed
          yield* Effect.promise(() => until(() => listed.length === 2))
          expect(asked).toEqual([{}, {}])
          show()
          yield* Effect.promise(() => until(() => listed.length === 3))
          yield* changes.service.changed
          yield* Effect.promise(() => until(() => listed.length === 4))
        }),
      ),
    )
    expect(asked).toEqual([{}, {}, { details: true }, { details: true }])
  })
})

const STOP_FIXTURE = path.resolve(import.meta.dirname, "../../../../blocks/command/testdata/stop")

describe("Open Recent", () => {
  let folder: string
  beforeEach(() => {
    folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-open-recent-")))
    mkdirSync(path.join(folder, "user data"))
    mkdirSync(path.join(folder, "idle"))
    writeFileSync(path.join(folder, "idle", "runbook.mdx"), "# Idle\n")
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  const TARGET = {
    session: Schema.decodeSync(SessionId)("0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f70"),
    name: Schema.decodeSync(SessionName)("brave-badger"),
    path: "/work/brave/runbook.mdx",
  }

  const reply = (response: number | Error) => {
    const asked: MessageBoxOptions[] = []
    const stopQuestion = makeStopQuestion({
      show: (box) => {
        asked.push(box)
        return response instanceof Error ? Promise.reject(response) : Promise.resolve(response)
      },
      front: () => {},
    })
    return { asked, stopQuestion }
  }

  const openRecent = (
    runbookFolder: string,
    response: number | Error,
    asking: "person" | "agent" | "unreadable" | "closed" = "person",
  ) =>
    Effect.runPromise(
      Effect.flatMap(makeInProcessClient("person"), (person) =>
        Effect.gen(function* () {
          const opened =
            runbookFolder === "nothing"
              ? undefined
              : yield* person.OpenSession({
                  path:
                    runbookFolder === "running"
                      ? path.join(STOP_FIXTURE, "runbook.mdx")
                      : path.join(folder, runbookFolder, "runbook.mdx"),
                })
          if (opened !== undefined && opened._tag !== "Opened")
            throw new Error("The runbook did not open.")
          if (opened !== undefined && runbookFolder === "running") {
            const { session, trust } = opened.session
            yield* person.TrustSession({ session, hash: trust.hash })
            yield* person.RunBlock({ session, block: Schema.decodeSync(BlockId)("sleeps") })
            while (true) {
              const { blocks } = yield* person.GetSession({ session })
              if (blocks.some((block) => block.class === "task" && block.status._tag === "Running"))
                break
              yield* Effect.sleep("10 millis")
            }
          }
          const { asked, stopQuestion } = reply(response)
          const questions: Array<ReadonlyArray<string | undefined>> = []
          const later = yield* makeLaterLaunches()
          const logged: string[] = []
          const client =
            asking === "person"
              ? person
              : asking === "agent"
                ? yield* makeInProcessClient("agent")
                : { ...person, GetSession: asking === "closed" ? alreadyClosed : cannotRead }
          yield* openRecentSession(client, TARGET, {
            stopQuestion: {
              mayStop: (engine, stopping, session) => {
                questions.push([stopping, session])
                return stopQuestion.mayStop(engine, stopping, session)
              },
            },
            later,
            log: (line) => logged.push(line),
          })
          const onScreen = opened?._tag === "Opened" ? opened.session.session : undefined
          return { asked, questions, onScreen, launches: yield* Queue.clear(later), logged }
        }),
      ).pipe(Effect.scoped, Effect.provide(testEngine(folder))),
    )

  const cannotRead = (() =>
    Effect.fail(
      new Forbidden({ command: "GetSession", origin: "person", reason: "personOnly" }),
    )) as unknown as EngineClient["GetSession"]

  const alreadyClosed = ((request: { readonly session: SessionId }) =>
    Effect.fail(new UnknownSession({ session: request.session }))) as EngineClient["GetSession"]

  const SWITCH: Launch = {
    session: { id: TARGET.session, name: TARGET.name, path: TARGET.path },
    startedIn: undefined,
    inPlace: true,
  }

  it("opens the session in place of the shown one, asking nothing, when no script is running", async () => {
    const { asked, launches, logged } = await openRecent("idle", 0)
    expect(asked).toEqual([])
    expect(launches).toEqual([SWITCH])
    expect(logged).toEqual([])
  })

  it("asks of the session on screen only, as a switch", async () => {
    const { questions, onScreen } = await openRecent("idle", 0)
    expect(onScreen).toBeDefined()
    expect(questions).toEqual([["switch", onScreen]])
  })

  it("asks before it stops a running script, without naming the session it switches to", async () => {
    const { asked, launches } = await openRecent("running", 1)
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({
      type: "warning",
      message: "Stop the running script?",
      detail: "A script is still running. Switching sessions stops it.",
      buttons: ["Keep running", "Stop and switch"],
      defaultId: 0,
      cancelId: 0,
    })
    expect(launches).toEqual([SWITCH])
  })

  it("opens nothing when the person keeps the script running", async () => {
    const { asked, launches } = await openRecent("running", 0)
    expect(asked).toHaveLength(1)
    expect(launches).toEqual([])
  })

  it("opens nothing, and logs why, when the question can't be shown", async () => {
    const { launches, logged } = await openRecent("running", new Error("No window."))
    expect(launches).toEqual([])
    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain("Runbooks could not open brave-badger")
  })

  it("opens the session without asking when no session is shown, as there is no script to stop", async () => {
    const { asked, launches } = await openRecent("nothing", 0)
    expect(asked).toEqual([])
    expect(launches).toEqual([SWITCH])
  })

  it("asks, with the couldn't-check words, when the engine refuses to list the sessions", async () => {
    const { asked, launches } = await openRecent("running", 1, "agent")
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({
      type: "warning",
      message: "Stop a script that may be running?",
      detail:
        "Runbooks couldn't check whether a script is running. Switching sessions stops one that is.",
      buttons: ["Keep running", "Stop and switch"],
      defaultId: 0,
      cancelId: 0,
    })
    expect(launches).toEqual([SWITCH])
  })

  it("asks, with the couldn't-check words, when the shown session can't be read", async () => {
    const { asked, launches } = await openRecent("idle", 1, "unreadable")
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({
      message: "Stop a script that may be running?",
      detail:
        "Runbooks couldn't check whether a script is running. Switching sessions stops one that is.",
      buttons: ["Keep running", "Stop and switch"],
    })
    expect(launches).toEqual([SWITCH])
  })

  it("opens the session without asking when the shown session has already closed, as no script is left to stop", async () => {
    const { asked, launches, logged } = await openRecent("idle", 0, "closed")
    expect(asked).toEqual([])
    expect(launches).toEqual([SWITCH])
    expect(logged).toEqual([])
  })

  it("opens nothing when the person keeps the script that may be running", async () => {
    for (const asking of ["agent", "unreadable"] as const) {
      const { asked, launches } = await openRecent("idle", 0, asking)
      expect([asking, asked.length, launches]).toEqual([asking, 1, []])
    }
  })
})
