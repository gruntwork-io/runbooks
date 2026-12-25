import { afterAll, afterEach, describe, expect, it, jest } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { makeEngineClient } from "./engine.ts"
import { fakeMain, type FakeMain, SETTINGS_VIEW } from "./fakeMain.ts"
import { installDom } from "./testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen, waitFor, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { App } = await import("./app.tsx")
const { agentAccessOf } = await import("./agentAccess/control.ts")
const { pageSources } = await import("./pageSources.ts")
const { makeWindowCommands } = await import("./palette/windowCommands.ts")
const { makeDialogOpener } = await import("./system/customCaDialog.tsx")

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  jest.useRealTimers()
  window.sessionStorage.clear()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
})

const SESSION = "0199a5c2-7e3b-7c4d-9a1f-000000000001"
const HASH = `sha256:${"0".repeat(64)}`
const PATH = "/work/demo/runbook.mdx"
const summary = { session: SESSION, name: "brave-badger", path: PATH, blocks: 0 }

const STREAMS = new Set([
  "Events",
  "WatchSettings",
  "WatchAgentListener",
  "WatchWindowCommands",
  "WatchLoginPath",
])

function windowOn(main: FakeMain) {
  const scope = Effect.runSync(Scope.make())
  scopes.push(scope)
  const engine = Effect.runSync(Scope.provide(makeEngineClient(main.bridge), scope))
  const commands = makeWindowCommands(
    engine,
    pageSources({
      customCa: makeDialogOpener(),
      agentAccess: agentAccessOf(engine),
      version: "0.31.0",
    }),
  )
  render(<App engine={engine} commands={commands} version="0.31.0" />)
  return commands
}

describe("the window as it starts", () => {
  it("says Opening… only once it has waited half a second", () => {
    jest.useFakeTimers()
    windowOn(fakeMain(() => undefined))
    const page = () => screen.getByRole("main").textContent
    act(() => void jest.advanceTimersByTime(499))
    expect(page()).toBe("")
    act(() => void jest.advanceTimersByTime(1))
    expect(page()).toBe("Opening…")
  })
})

describe("a runbook that changed on disk", () => {
  it("says so in the window, whose Reload asks main to reload it", async () => {
    const view = {
      ...summary,
      trust: { trusted: true, hash: HASH },
      blocks: [],
      shown: [],
      warnings: [],
      runbookOnDisk: { _tag: "Changed", hash: `sha256:${"1".repeat(64)}` },
    }
    const answers: Record<string, unknown> = {
      ListSessions: [{ ...summary, openedBy: "person" }],
      GetDocument: { hash: HASH, tree: { type: "root", children: [] }, blocks: [], warnings: [] },
      GetSettings: SETTINGS_VIEW,
      GetSession: view,
      ListSavedSessions: { sessions: [], more: false },
      SendAppCommand: null,
    }
    const main = fakeMain((tag) => answers[tag], STREAMS)
    windowOn(main)
    const notice = await screen.findByRole("region", { name: "Runbook changed" })
    await userEvent.setup().click(within(notice).getByRole("button", { name: "Reload" }))
    await waitFor(() =>
      expect(main.asked).toContainEqual({
        tag: "SendAppCommand",
        payload: { command: "reloadRunbook" },
      }),
    )
  })
})

describe("a session that closed while on screen", () => {
  it("can be chosen with Switch Session, and then follows the runbook again", async () => {
    const view = {
      ...summary,
      trust: { trusted: true, hash: HASH },
      blocks: [],
      shown: [],
      warnings: [],
    }
    const answers: Record<string, unknown> = {
      ListSessions: [{ ...summary, openedBy: "person" }],
      GetDocument: { hash: HASH, tree: { type: "root", children: [] }, blocks: [], warnings: [] },
      GetSettings: SETTINGS_VIEW,
      GetSession: view,
      ResumeSession: { _tag: "Opened", session: view },
      ListSavedSessions: {
        sessions: [
          {
            session: SESSION,
            name: "brave-badger",
            path: PATH,
            createdAt: "2026-12-01T12:00:00.000Z",
            usedAt: "2026-12-01T12:00:00.000Z",
            runbookFound: true,
          },
        ],
        more: false,
      },
    }
    const main = fakeMain((tag) => answers[tag], STREAMS)
    const commands = windowOn(main)
    const ended = () => document.querySelector("article > p")
    await waitFor(() => expect(main.asked.some(({ tag }) => tag === "Events")).toBe(true))
    await act(async () => {
      main.stream("Events", [
        {
          session: SESSION,
          sequence: 0,
          at: "2026-12-01T12:00:00.000Z",
          event: { _tag: "SessionClosed" },
        },
      ])
      await Bun.sleep(20)
    })
    await waitFor(() => expect(ended()?.textContent).toStartWith("This session is closed"))

    act(() => commands.sessions.switchSession())
    const dialog = await screen.findByRole("dialog")
    const row = await within(dialog).findByRole("button", { name: /^brave-badger/ })
    await userEvent.setup().click(row)

    await waitFor(() => expect(ended() === null).toBe(true))
    expect(main.asked.filter(({ tag }) => tag === "ResumeSession")).toHaveLength(1)
  })
})
