import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test"
import { Effect, Layer } from "effect"
import * as registry from "@runbooks/blocks"
import * as fakeScripts from "@runbooks/blocks/fakes"
import { fakeCredentialProviders } from "@runbooks/core/credential/fake"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type { BlockId, EngineClient, SessionId } from "@runbooks/core/protocol"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { ProcessSpawner } from "@runbooks/core/services/ProcessSpawner"
import { testBash } from "@runbooks/core/test-utils/TestBash"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import {
  makeTestBoilerplate,
  makeTestGitClient,
  makeTestGitHubClient,
  makeTestGitLabClient,
} from "@runbooks/core/test-utils/TestLayer"
import { memorySessionDatabase } from "@runbooks/core/test-utils/TestSessionDatabase"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import { installDom } from "@runbooks/ui/test-dom"

const uninstall = installDom()
afterAll(uninstall)
let bursts = 0
await mock.module("@runbooks/ui/celebrate", () => ({ celebrate: () => void bursts++ }))
const { App } = await import("@runbooks/app-renderer/app")
const { makeWindowCommands } = await import("@runbooks/app-renderer/windowCommands")
const { act, cleanup, render } = await import("@testing-library/react")
const { createElement } = await import("react")
beforeEach(() => {
  bursts = 0
})
afterEach(() => cleanup())

const RUNBOOK = "/rb/runbook.mdx"
const DONE = "done" as BlockId
const OTHER = "other" as BlockId

interface Window {
  readonly client: EngineClient
  readonly session: SessionId
  readonly open: Effect.Effect<void>
  readonly run: (block: BlockId) => Effect.Effect<void, unknown>
  readonly settle: Effect.Effect<void>
}

const exits = { next: 0 }

const inTheWindow = (
  source: string,
  test: (window: Window) => Effect.Effect<void, unknown>,
): Promise<void> => {
  exits.next = 0
  const files = testFileSystem({ [RUNBOOK]: source }, ["/rb"])
  const spawner = testBash(files, () => ({ exit: exits.next })).spawner
  const served = serveEngine({
    registry,
    appVersion: "0.36.0",
    workingFolders: "/work",
    stateFolders: "/state",
    processEnvironment: {},
  }).pipe(
    Layer.provideMerge(testSettingsStore({ agentAccess: false })),
    Layer.provideMerge(makeTestBoilerplate()),
    Layer.provideMerge(makeTestGitClient()),
    Layer.provideMerge(makeTestGitHubClient()),
    Layer.provideMerge(makeTestGitLabClient()),
    Layer.provideMerge(Layer.succeed(ProcessSpawner, spawner)),
    Layer.provide(fakeCredentialProviders(fakeScripts)),
    Layer.provide(testSessionStore({ database: memorySessionDatabase() })),
    Layer.provide(Layer.succeed(FileSystem, files)),
  )
  return Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* makeInProcessClient("person")
      const opened = yield* client.OpenSession({ path: RUNBOOK })
      if (opened._tag !== "Opened") throw new Error("The runbook did not open.")
      const { session, trust } = opened.session
      yield* client.TrustSession({ session, hash: trust.hash })
      const settle = Effect.promise(() => act(() => Bun.sleep(150)))
      const open = Effect.promise(async () => {
        cleanup()
        await act(async () => {
          render(
            createElement(App, {
              engine: client,
              commands: makeWindowCommands(client),
              version: "0.0.0",
            }),
          )
        })
        for (let waited = 0; waited < 8_000; waited += 20) {
          if (globalThis.document.body.textContent?.includes("Release notes") === true) break
          await act(() => Bun.sleep(20))
        }
      }).pipe(Effect.andThen(settle))
      const run = (block: BlockId) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => act(() => Bun.sleep(1)))
          yield* client.RunBlock({ session, block })
          for (let waited = 0; waited < 8_000; waited += 20) {
            const view = yield* client.GetBlock({ session, block })
            if ("status" in view && (view.status._tag === "Done" || view.status._tag === "Failed"))
              break
            yield* Effect.promise(() => act(() => Bun.sleep(20)))
          }
          yield* settle
        })
      yield* test({ client, session, open, run, settle })
    }).pipe(Effect.scoped, Effect.orDie, Effect.provide(served)),
  )
}

const finish = (id: BlockId, more = "") => `<Finish id="${id}" title="End" command="true" ${more}/>`
const runbook = (...blocks: ReadonlyArray<string>) =>
  ["# Release notes", ...blocks].join("\n\n") + "\n"

describe("the window's confetti, with the engine", () => {
  it(
    "bursts for the first finish, folded or not, and not for a re-run, a reset, a second Finish or the window opened again",
    () =>
      inTheWindow(
        runbook(finish(DONE, "autoCollapse "), finish(OTHER)),
        ({ client, session, open, run, settle }) =>
          Effect.gen(function* () {
            yield* open
            expect(bursts).toBe(0)
            yield* run(DONE)
            expect(bursts).toBe(1)
            yield* run(DONE)
            yield* client.ResetBlock({ session, block: DONE })
            yield* settle
            yield* run(DONE)
            yield* run(OTHER)
            expect(bursts).toBe(1)
            yield* open
            yield* run(DONE)
            expect(bursts).toBe(1)
          }),
      ),
    30_000,
  )

  it(
    "bursts for a Finish on a page that isn't showing",
    () =>
      inTheWindow(
        runbook(
          '<Chapter title="One">\n\nRelease notes\n\n</Chapter>',
          `<Chapter title="Two">\n\n${finish(DONE)}\n\n</Chapter>`,
        ),
        ({ open, run }) =>
          Effect.gen(function* () {
            yield* open
            const shown = [...globalThis.document.querySelectorAll("button")]
              .filter((button) => button.textContent === "Finish")
              .filter((button) => button.closest("[hidden]") === null)
            expect(shown).toEqual([])
            yield* run(DONE)
            expect(bursts).toBe(1)
          }),
      ),
    30_000,
  )

  it(
    "keeps the burst for the pass when the Finish first ends with a warning or fails",
    () =>
      inTheWindow(runbook(finish(DONE)), ({ open, run }) =>
        Effect.gen(function* () {
          yield* open
          exits.next = 2
          yield* run(DONE)
          exits.next = 1
          yield* run(DONE)
          expect(bursts).toBe(0)
          exits.next = 0
          yield* run(DONE)
          expect(bursts).toBe(1)
        }),
      ),
    30_000,
  )

  it(
    "bursts once for a Finish marked done, unmarked and marked again",
    () =>
      inTheWindow(runbook(finish(DONE)), ({ client, session, open, settle }) =>
        Effect.gen(function* () {
          yield* client.ChangeSettings({ changes: { instructionMode: true } })
          yield* open
          for (const done of [true, false, true]) {
            yield* client.MarkDone({ session, block: DONE, done })
            yield* settle
          }
          expect(bursts).toBe(1)
        }),
      ),
    30_000,
  )

  it(
    "bursts for no other block's pass",
    () =>
      inTheWindow(runbook(`<Command id="${DONE}" title="End" command="true" />`), ({ open, run }) =>
        Effect.gen(function* () {
          yield* open
          yield* run(DONE)
          expect(bursts).toBe(0)
        }),
      ),
    30_000,
  )
})
