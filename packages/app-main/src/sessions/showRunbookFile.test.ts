import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Layer, Schema, type Scope } from "effect"
import { FolderOpener } from "@runbooks/core/domain/system/folderOpener"
import { RemoteRunbooks } from "@runbooks/core/domain/system/remoteRunbooks"
import { OpenFolderError, RunbookFileGone } from "@runbooks/core/errors"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import {
  type EngineClient,
  type EngineServed,
  Forbidden,
  SessionId,
  UnknownSession,
} from "@runbooks/core/protocol"
import type { AppEngineOptions } from "../engine.ts"
import { testEngine } from "../test-utils/testEngine.ts"

let folder: string
let runbook: string
beforeEach(() => {
  folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-show-file-")))
  mkdirSync(path.join(folder, "user data"))
  mkdirSync(path.join(folder, "deploy"))
  runbook = path.join(folder, "deploy", "runbook.mdx")
  writeFileSync(runbook, "# Deploy\n")
})
afterEach(() => rmSync(folder, { recursive: true, force: true }))

const recording = () => {
  const shown: string[] = []
  const opened: string[] = []
  const opener = FolderOpener.of({
    open: (target) => Effect.sync(() => void opened.push(target)),
    showFile: (file) => Effect.sync(() => void shown.push(file)),
  })
  return { shown, opened, opener }
}

const withEngine = <A>(
  own: Partial<AppEngineOptions>,
  use: (person: EngineClient) => Effect.Effect<A, unknown, Scope.Scope | EngineServed>,
) =>
  Effect.runPromise(
    Effect.flatMap(makeInProcessClient("person"), use).pipe(
      Effect.scoped,
      Effect.provide(testEngine(folder, own)),
    ),
  )

const openedSession = (client: EngineClient, at = runbook) =>
  Effect.gen(function* () {
    const opened = yield* client.OpenSession({ path: at })
    if (opened._tag !== "Opened") throw new Error("The runbook did not open.")
    return opened.session.session
  })

const MISSING = Schema.decodeSync(SessionId)("0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f70")

describe("ShowRunbookFile", () => {
  it("shows the session's own runbook file, for a person, before trust, and trusts nothing", async () => {
    const { shown, opened, opener } = recording()
    const trust = await withEngine({ folderOpener: opener }, (person) =>
      Effect.gen(function* () {
        const session = yield* openedSession(person)
        const before = (yield* person.GetSession({ session })).trust.trusted
        yield* person.ShowRunbookFile({ session })
        return { before, after: (yield* person.GetSession({ session })).trust.trusted }
      }),
    )
    expect(shown).toEqual([runbook])
    expect(opened).toEqual([])
    expect(trust).toEqual({ before: false, after: false })
  })

  it("shows the link a runbook was opened by, not the file or the folder it leads to", async () => {
    const linkedFile = path.join(folder, "linked.mdx")
    symlinkSync(runbook, linkedFile)
    symlinkSync(path.dirname(runbook), path.join(folder, "linked"))
    const inLinkedFolder = path.join(folder, "linked", "runbook.mdx")
    for (const link of [linkedFile, inLinkedFolder]) {
      const { shown, opened, opener } = recording()
      await withEngine({ folderOpener: opener }, (person) =>
        Effect.gen(function* () {
          yield* person.ShowRunbookFile({ session: yield* openedSession(person, link) })
        }),
      )
      expect(shown).toEqual([link])
      expect(opened).toEqual([])
    }
  })

  it("shows it in instruction mode too", async () => {
    const { shown, opener } = recording()
    await withEngine({ folderOpener: opener }, (person) =>
      Effect.gen(function* () {
        yield* person.ChangeSettings({ changes: { instructionMode: true } })
        const session = yield* openedSession(person)
        yield* person.ShowRunbookFile({ session })
      }),
    )
    expect(shown).toEqual([runbook])
  })

  it("shows the file of a runbook opened from a URL", async () => {
    const { shown, opened, opener } = recording()
    const remoteRunbooks = Layer.succeed(
      RemoteRunbooks,
      RemoteRunbooks.of({ open: () => Effect.void }),
    )
    await withEngine({ folderOpener: opener, remoteRunbooks }, (person) =>
      Effect.gen(function* () {
        const launched = yield* person.LaunchRunbook({
          path: runbook,
          remote: "github.com/org/repo",
        })
        if (launched._tag !== "Opened") throw new Error("The runbook did not open.")
        yield* person.ShowRunbookFile({ session: launched.session.session })
      }),
    )
    expect(shown).toEqual([runbook])
    expect(opened).toEqual([])
  })

  it("fails with what the opener says", async () => {
    const gone = new RunbookFileGone({ path: "/rb/runbook.mdx" })
    const opener = FolderOpener.of({
      open: () => Effect.void,
      showFile: () => Effect.fail(gone),
    })
    const error = await withEngine({ folderOpener: opener }, (person) =>
      Effect.gen(function* () {
        const session = yield* openedSession(person)
        return yield* Effect.flip(person.ShowRunbookFile({ session }))
      }),
    )
    expect(error).toEqual(gone)
  })

  it("fails with an OpenFolderError in the CLI's engine, which has no file manager", async () => {
    const error = await withEngine({}, (person) =>
      Effect.gen(function* () {
        const session = yield* openedSession(person)
        return yield* Effect.flip(person.ShowRunbookFile({ session }))
      }),
    )
    expect(error).toBeInstanceOf(OpenFolderError)
  })

  it("refuses a session that is not open", async () => {
    const { shown, opener } = recording()
    const error = await withEngine({ folderOpener: opener }, (person) =>
      Effect.flip(person.ShowRunbookFile({ session: MISSING })),
    )
    expect(error).toBeInstanceOf(UnknownSession)
    expect(shown).toEqual([])
  })

  it("refuses an agent as personOnly before it looks up the session, and shows nothing", async () => {
    const { shown, opened, opener } = recording()
    const errors = await withEngine({ folderOpener: opener }, (person) =>
      Effect.gen(function* () {
        yield* person.ChangeSettings({ changes: { agentAccess: true } })
        const session = yield* openedSession(person)
        const agent = yield* makeInProcessClient("agent")
        return [
          yield* Effect.flip(agent.ShowRunbookFile({ session })),
          yield* Effect.flip(agent.ShowRunbookFile({ session: MISSING })),
        ]
      }),
    )
    for (const error of errors) {
      expect(error).toBeInstanceOf(Forbidden)
      expect(error).toMatchObject({ command: "ShowRunbookFile", reason: "personOnly" })
    }
    expect(shown).toEqual([])
    expect(opened).toEqual([])
  })
})
