import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { makeEngineClient } from "./engine.ts"
import { fakeMain, SETTINGS_VIEW } from "./fakeMain.ts"
import { installDom } from "./testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen, waitFor } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { App } = await import("./app.tsx")
const { agentAccessOf } = await import("./agentAccess/control.ts")
const { pageSources } = await import("./pageSources.ts")
const { makeWindowCommands } = await import("./palette/windowCommands.ts")
const { makeDialogOpener } = await import("./system/customCaDialog.tsx")
const { keepPlace, takePlace } = await import("./place.ts")

// jsdom loads no app.css, and the place is measured in what scrolls the runbook.
document.head.insertAdjacentHTML("beforeend", "<style>.app-main { overflow-y: auto }</style>")

// jsdom gives every element no height, as a covered runbook has.
const { prototype } = window.HTMLElement
Object.defineProperty(prototype, "clientHeight", {
  configurable: true,
  get(this: HTMLElement) {
    return this.matches(".app-main") ? 500 : 0
  },
})
afterAll(() => void Reflect.deleteProperty(prototype, "clientHeight"))

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  window.sessionStorage.clear()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
})

const HASH = `sha256:${"0".repeat(64)}`
const SPAN = { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } }
const titles = ["One", "Two", "Three"]
const DOCUMENT = {
  hash: HASH,
  tree: { type: "root", children: titles.map((_, index) => ({ type: "block", index })) },
  blocks: titles.map((title, index) => ({
    _tag: "Configured",
    index,
    tag: "Part",
    block: "Part",
    class: "display",
    span: SPAN,
    title,
    props: { title },
    step: false,
    effects: [],
    page: { noun: "part" },
  })),
  warnings: [],
}

const summaryOf = (session: string) => ({
  session,
  name: session,
  path: "/work/demo/runbook.mdx",
  blocks: 0,
  openedBy: "person",
})

const viewOf = (session: string) => ({
  session,
  name: session,
  path: "/work/demo/runbook.mdx",
  trust: { trusted: true, hash: HASH },
  blocks: [],
  shown: [],
  warnings: [],
})

async function windowOn(sessions: string[]) {
  let [shown, ...next] = sessions
  const main = fakeMain(
    (tag, payload) => {
      switch (tag) {
        case "ListSavedSessions":
          return { sessions: [], more: false }
        case "ListSessions":
          return shown === undefined ? [] : [summaryOf(shown)]
        case "GetDocument":
          return DOCUMENT
        case "GetSettings":
          return SETTINGS_VIEW
        case "GetSession":
          return viewOf((payload as { session: string }).session)
        case "ResetSession":
          shown = next.shift()!
          return { _tag: "Opened", session: viewOf(shown) }
        default:
          return undefined
      }
    },
    new Set([
      "Events",
      "WatchSettings",
      "WatchAgentListener",
      "WatchWindowCommands",
      "WatchLoginPath",
    ]),
  )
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
  await waitFor(() =>
    expect(document.querySelector("article.runbook, .welcome") !== null).toBe(true),
  )
  return commands
}

const onChapter = (number: number) =>
  waitFor(() =>
    expect(document.querySelector(".page-position")?.textContent).toStartWith(
      `Part ${number} of 3`,
    ),
  )

const stored = (session: string) => keepPlace({ session, page: 2, at: { _tag: "PageStart" } })

describe("the place a page takes as it loads", () => {
  it("opens the chapter the page before kept as it went away", async () => {
    await windowOn(["00000000-0000-7000-8000-000000000001"])
    await onChapter(1)
    await userEvent.setup().click(screen.getByRole("button", { name: /Next part: Two/ }))
    window.dispatchEvent(new window.Event("pagehide"))
    cleanup()
    await windowOn(["00000000-0000-7000-8000-000000000001"])
    await onChapter(2)
  })

  it("uses it once: another session, then the first again, opens at chapter 1", async () => {
    stored("00000000-0000-7000-8000-000000000001")
    const commands = await windowOn([
      "00000000-0000-7000-8000-000000000001",
      "00000000-0000-7000-8000-000000000002",
      "00000000-0000-7000-8000-000000000001",
    ])
    await onChapter(3)
    await waitFor(() => expect(document.activeElement?.getAttribute("data-runbook-page")).toBe("2"))
    for (const _ of ["to s-2", "back to s-1"]) {
      await act(() => Bun.sleep(20))
      const before = document.querySelector("article")
      act(() => commands.sessions.resetSession())
      await waitFor(() => expect(document.querySelector("article") === before).toBe(false))
      await onChapter(1)
    }
  })

  it("drops another session's place, and one kept when no runbook shows", async () => {
    for (const sessions of [["00000000-0000-7000-8000-000000000002"], []]) {
      stored("00000000-0000-7000-8000-000000000001")
      await windowOn(sessions)
      expect(takePlace("00000000-0000-7000-8000-000000000001")).toBeUndefined()
      cleanup()
    }
  })
})
