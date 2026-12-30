import { afterAll, afterEach, describe, expect, it, jest } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { makeEngineClient } from "./engine.ts"
import { fakeMain, type FakeMain, SETTINGS_VIEW } from "./fakeMain.ts"
import { installDom } from "./testDom.ts"
import { quickTimers } from "./test-utils/quickTimers.ts"
import { withCanRun } from "./test-utils/canRun.ts"
import { seenAs } from "./test-utils/seenAs.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { App } = await import("./app.tsx")
const { agentAccessOf } = await import("./agentAccess/control.ts")
const { AgentAccess } = await import("./agentAccess/agentAccess.tsx")
const { pageSources } = await import("./pageSources.ts")
const { makeWindowCommands } = await import("./palette/windowCommands.ts")
const { makeDialogOpener } = await import("./system/customCaDialog.tsx")
const { secondClickArrives } = await import("./test-utils/secondClick.ts")
quickTimers()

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

const unanswered = () => new Promise<never>(() => {})

describe("a scroll key while a dialog over a runbook works", () => {
  async function runbookShown(tag: string) {
    const answers = answersOf(openable(SESSION, "brave-badger"))
    const main = fakeMain(
      (asked) => (asked === tag ? unanswered() : answers(asked)),
      new Set([...STREAMS, "WatchAgentListener"]),
    )
    const commands = windowOn(main)
    await screen.findByRole("heading", { name: "Haystack" })
    return { main, commands, page: screen.getByRole("main") }
  }

  /** As a browser does for a control that is disabled while it has the focus; jsdom doesn't. */
  const dropFocus = () => act(() => (document.activeElement as HTMLElement).blur())

  async function pressScrollKeys(page: HTMLElement) {
    for (const key of ["PageDown", " "]) {
      fireEvent.keyDown(document.body, { key })
      await act(() => Bun.sleep(20))
      expect(document.activeElement).not.toBe(page)
    }
  }

  it("leaves AI Agent Access open while it saves", async () => {
    const { main, page } = await runbookShown("ChangeSettings")
    const scope = Effect.runSync(Scope.make())
    scopes.push(scope)
    const engine = Effect.runSync(Scope.provide(makeEngineClient(main.bridge), scope))
    const control = agentAccessOf(engine)
    render(<AgentAccess control={control} />)
    await waitFor(() => expect(main.asked.some((a) => a.tag === "WatchAgentListener")).toBe(true))
    await act(async () => {
      main.stream("WatchSettings", [SETTINGS_VIEW])
      await Bun.sleep(10)
    })
    act(() => control.open())
    const enabled = await screen.findByTestId<HTMLInputElement>("agent-access-enabled")
    await userEvent.setup().click(enabled)
    await waitFor(() => expect(enabled.disabled).toBe(true))
    dropFocus()

    await pressScrollKeys(page)
    expect(screen.queryByRole("dialog", { name: "AI Agent Access" })).not.toBeNull()
  })

  it("leaves Open from URL downloading", async () => {
    const { main, commands, page } = await runbookShown("OpenFromUrl")
    act(() => commands.setOpenFromUrl(true))
    const field = await screen.findByRole<HTMLInputElement>("textbox", { name: "Runbook URL" })
    await userEvent.setup().type(field, "github.com/org/repo{Enter}")
    await waitFor(() => expect(field.disabled).toBe(true))
    dropFocus()

    await pressScrollKeys(page)
    expect(screen.queryByRole("dialog", { name: "Open from URL" })).not.toBeNull()
    expect(main.interrupted).not.toContain("OpenFromUrl")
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

const openable = (session: string, name: string) => ({
  summary: { session, name, path: PATH, blocks: 0, openedBy: "person" },
  view: {
    ...summary,
    session,
    name,
    trust: { trusted: true, hash: HASH },
    blocks: [],
    shown: [],
    warnings: [],
  },
  saved: {
    session,
    name,
    path: PATH,
    createdAt: "2026-12-01T12:00:00.000Z",
    usedAt: "2026-12-01T12:00:00.000Z",
    runbookFound: true,
  },
})

const NEEDLES = {
  hash: HASH,
  tree: {
    type: "root",
    children: [
      { type: "heading", depth: 1, children: [{ type: "text", value: "Haystack" }] },
      { type: "paragraph", children: [{ type: "text", value: "needle, needle and needle" }] },
    ],
  },
  blocks: [],
  warnings: [],
}

type Openable = ReturnType<typeof openable>

const answersOf = (listed: Openable | undefined, saved = listed) => {
  let shown = listed
  return (tag: string) => {
    if (tag === "ListSessions") return shown === undefined ? [] : [shown.summary]
    if (tag === "GetDocument") return NEEDLES
    if (tag === "GetSettings") return SETTINGS_VIEW
    if (tag === "GetSession") return shown?.view
    if (tag === "ListSavedSessions") return { sessions: [saved?.saved], more: false }
    if (tag === "ResumeSession") {
      shown = saved
      return { _tag: "Opened", session: saved?.view }
    }
    return undefined
  }
}

describe("a session that closed while on screen", () => {
  it("can be chosen with Switch Session, and then follows the runbook again", async () => {
    const main = fakeMain(answersOf(openable(SESSION, "brave-badger")), STREAMS)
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

describe("Find across sessions", () => {
  it("is closed by another session, and opens there with the same words, selected", async () => {
    const left = openable(SESSION, "brave-badger")
    const next = openable("0199a5c2-7e3b-7c4d-9a1f-000000000002", "calm-crane")
    const main = fakeMain(answersOf(left, next), STREAMS)
    const commands = windowOn(main)
    const user = userEvent.setup()
    const field = () => screen.queryByRole<HTMLInputElement>("textbox", { name: "Find in runbook" })
    const count = () => screen.getByTestId("find-status").textContent
    await screen.findByRole("heading", { name: "Haystack" })
    await user.keyboard("{Control>}f{/Control}")
    await user.keyboard("needle")
    await waitFor(() => expect(count()).toBe("1 of 3"))

    act(() => commands.sessions.switchSession())
    await user.click(
      await within(await screen.findByRole("dialog")).findByRole("button", { name: /^calm-crane/ }),
    )
    await waitFor(() => expect(screen.queryByRole("search")).toBeNull())
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    await screen.findByRole("heading", { name: "Haystack" })

    await user.keyboard("{Control>}f{/Control}")
    expect(field()?.value).toBe("needle")
    expect([field()?.selectionStart, field()?.selectionEnd]).toEqual([0, 6])
    await waitFor(() => expect(count()).toBe("1 of 3"))
  })
})

const waitingDocument = {
  hash: HASH,
  tree: {
    type: "root",
    children: [0, 1, 2].map((index) => ({ type: "block", index, children: [] })),
  },
  blocks: [
    ["config", "form"],
    ["azure", "credential"],
    ["deploy", "task"],
  ].map(([id, kind], index) => ({
    _tag: "Configured",
    index,
    id,
    tag: "Example",
    block: "Example",
    class: kind,
    span: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
    step: true,
    effects: [],
  })),
  warnings: [],
}

const idle = { tag: "Example", status: { _tag: "Idle" }, outputs: {} }

const WAITING_VIEWS = [
  {
    ...idle,
    block: "config",
    class: "form",
    actions: ["run", "setValues"],
    fields: [
      {
        name: "region",
        type: "string",
        description: { type: "root", children: [] },
        required: false,
        sensitive: false,
        validations: [],
        reviewed: false,
        linkedDefault: false,
        unresolved: [],
        value: { _tag: "Shown", value: "eu" },
      },
    ],
  },
  {
    ...idle,
    block: "azure",
    class: "credential",
    status: { _tag: "Done", outcome: "success" },
    actions: ["credential"],
    credential: {
      _tag: "Ready",
      identity: { principal: "ada", kind: "user", method: "sso", targets: {} },
      source: "env",
    },
    credentialActions: ["SignOut"],
  },
  { ...idle, block: "deploy", class: "task", actions: ["run"] },
].map(withCanRun)

describe("a run that waits for a sign-in", () => {
  it("is still named by its step after another session was on screen", async () => {
    const waiting = openable(SESSION, "brave-badger")
    const other = openable("0199a5c2-7e3b-7c4d-9a1f-000000000002", "calm-crane")
    const sessions = [{ ...waiting, view: { ...waiting.view, blocks: WAITING_VIEWS } }, other]
    let shown = sessions[0]!
    const main = fakeMain((tag, payload) => {
      if (tag === "ListSessions") return [shown.summary]
      if (tag === "GetDocument") return shown === other ? NEEDLES : waitingDocument
      if (tag === "GetSettings") return SETTINGS_VIEW
      if (tag === "GetSession") return shown.view
      if (tag === "ListSavedSessions")
        return { sessions: sessions.map(({ saved }) => saved), more: false }
      if (tag === "GetBlock") {
        const { block } = payload as { readonly block: string }
        return WAITING_VIEWS.find((view) => view.block === block)
      }
      if (tag === "ResumeSession") {
        const { session } = payload as { readonly session: string }
        shown = sessions.find((one) => one.summary.session === session)!
        return { _tag: "Opened", session: shown.view }
      }
      if (["SetValues", "ActOnCredential", "RunBlock"].includes(tag)) return new Promise(() => {})
      return undefined
    }, STREAMS)
    const commands = windowOn(main)
    const user = userEvent.setup()
    const switchTo = async (name: RegExp) => {
      act(() => commands.sessions.switchSession())
      const dialog = await screen.findByRole("dialog")
      await user.click(await within(dialog).findByRole("button", { name }))
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    }
    const strip = async () => (await screen.findByTestId("block-blockers")).textContent

    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "us-east" } })
    await waitFor(() => expect(main.asked.some(({ tag }) => tag === "SetValues")).toBe(true))
    await user.click(screen.getByRole("button", { name: "Sign out" }))
    await user.click(screen.getByRole("button", seenAs("Run")))
    expect(await strip()).toContain("Waiting for azure to be done.")

    await switchTo(/^calm-crane/)
    await screen.findByRole("heading", { name: "Haystack" })
    expect(screen.queryByTestId("block-blockers")).toBeNull()
    await switchTo(/^brave-badger/)
    expect(await strip()).toContain("Waiting for azure to be done.")
  })
})

describe("the second press of a double click that opens a session", () => {
  const session = openable(SESSION, "brave-badger")
  const firstPress = () => fireEvent.mouseDown(document.body, { detail: 1 })

  it.each([
    [
      "pressed in Recent sessions",
      async () => {
        const main: FakeMain = fakeMain(answersOf(undefined, session), STREAMS)
        windowOn(main)
        const recent = await screen.findByRole("region", { name: "Recent sessions" })
        await userEvent.setup().click(within(recent).getByRole("button"))
      },
    ],
    [
      "that the window starts with, as after Open Runbook…",
      async () => {
        windowOn(fakeMain(answersOf(session), STREAMS))
      },
    ],
  ])("presses nothing in the session %s", async (_, open) => {
    firstPress()
    await open()
    await screen.findByRole("heading", { name: "Haystack" })
    expect(secondClickArrives()).toBe(false)
  })
})
