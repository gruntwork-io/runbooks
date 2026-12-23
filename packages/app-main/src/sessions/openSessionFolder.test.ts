import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Schema, type Scope } from "effect"
import { FolderOpener } from "@runbooks/core/domain/system/folderOpener"
import { OpenFolderError } from "@runbooks/core/errors"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import {
  type EngineClient,
  type EngineServed,
  Forbidden,
  SessionId,
  UnknownSession,
} from "@runbooks/core/protocol"
import { testEngine } from "../test-utils/testEngine.ts"

let folder: string
beforeEach(() => {
  folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-open-folder-")))
  mkdirSync(path.join(folder, "user data"))
  mkdirSync(path.join(folder, "deploy"))
  writeFileSync(path.join(folder, "deploy", "runbook.mdx"), "# Deploy\n")
})
afterEach(() => rmSync(folder, { recursive: true, force: true }))

const withEngine = <A>(
  opener: FolderOpener["Service"] | undefined,
  use: (person: EngineClient) => Effect.Effect<A, unknown, Scope.Scope | EngineServed>,
) =>
  Effect.runPromise(
    Effect.flatMap(makeInProcessClient("person"), use).pipe(
      Effect.scoped,
      Effect.provide(testEngine(folder, opener === undefined ? {} : { folderOpener: opener })),
    ),
  )

const openedSession = (client: EngineClient) =>
  Effect.gen(function* () {
    const opened = yield* client.OpenSession({ path: path.join(folder, "deploy", "runbook.mdx") })
    if (opened._tag !== "Opened") throw new Error("The runbook did not open.")
    return opened.session.session
  })

describe("OpenSessionFolder", () => {
  it("hands the folder GetSessionFolder gives to the app's opener, for a person", async () => {
    const handed: string[] = []
    const opener = FolderOpener.of({
      ...FolderOpener.none,
      open: (target) => Effect.sync(() => void handed.push(target)),
    })
    const answered = await withEngine(opener, (person) =>
      Effect.gen(function* () {
        const session = yield* openedSession(person)
        yield* person.OpenSessionFolder({ session })
        return (yield* person.GetSessionFolder({ session })).folder
      }),
    )
    expect(handed).toEqual([answered])
    expect(path.isAbsolute(answered)).toBe(true)
  })

  it("fails with the opener's error, which the window shows beside the button", async () => {
    const opener = FolderOpener.of({
      ...FolderOpener.none,
      open: () => Effect.fail(new OpenFolderError({ message: "The file manager did not answer." })),
    })
    const error = await withEngine(opener, (person) =>
      Effect.gen(function* () {
        const session = yield* openedSession(person)
        return yield* Effect.flip(person.OpenSessionFolder({ session }))
      }),
    )
    expect(error).toEqual(new OpenFolderError({ message: "The file manager did not answer." }))
  })

  it("fails with an OpenFolderError when only the app can open a folder, as the CLI's engine can't", async () => {
    const error = await withEngine(undefined, (person) =>
      Effect.gen(function* () {
        const session = yield* openedSession(person)
        return yield* Effect.flip(person.OpenSessionFolder({ session }))
      }),
    )
    expect(error).toBeInstanceOf(OpenFolderError)
  })

  it("refuses a session that is not open", async () => {
    const handed: string[] = []
    const opener = FolderOpener.of({
      ...FolderOpener.none,
      open: (target) => Effect.sync(() => void handed.push(target)),
    })
    const missing = Schema.decodeSync(SessionId)("0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f70")
    const error = await withEngine(opener, (person) =>
      Effect.flip(person.OpenSessionFolder({ session: missing })),
    )
    expect(error).toBeInstanceOf(UnknownSession)
    expect(handed).toEqual([])
  })

  it("refuses an agent as personOnly, and opens nothing", async () => {
    const handed: string[] = []
    const opener = FolderOpener.of({
      ...FolderOpener.none,
      open: (target) => Effect.sync(() => void handed.push(target)),
    })
    const error = await withEngine(opener, (person) =>
      Effect.gen(function* () {
        yield* person.ChangeSettings({ changes: { agentAccess: true } })
        const session = yield* openedSession(person)
        const agent = yield* makeInProcessClient("agent")
        return yield* Effect.flip(agent.OpenSessionFolder({ session }))
      }),
    )
    expect(error).toBeInstanceOf(Forbidden)
    expect(error).toMatchObject({ command: "OpenSessionFolder", reason: "personOnly" })
    expect(handed).toEqual([])
  })
})
