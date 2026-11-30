import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import type { EngineClient, WindowCommand } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fakeMain, type FakeMain } from "../fakeMain.ts"
import { makeWindowCommands } from "../palette/windowCommands.ts"
import { installDom } from "../testDom.ts"

// The window (app.tsx) over a main with no runbook open, which streams the
// window commands its menu sends: the window runs the sessions package's
// with its own requests (`WindowCommands.sessions`).
const uninstall = installDom()
afterAll(uninstall)
const dialogs = window.HTMLDialogElement.prototype
if (!("showModal" in dialogs)) {
  Reflect.set(dialogs, "showModal", function showModal(this: HTMLDialogElement) {
    this.setAttribute("open", "")
  })
  Reflect.set(dialogs, "close", function close(this: HTMLDialogElement) {
    this.removeAttribute("open")
  })
}
const { App } = await import("../app.tsx")
const { useState } = await import("react")
const { act, cleanup, render, screen, waitFor } = await import("@testing-library/react")

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
  // React's scheduler runs what the last commit left on a later turn: let
  // it, while the page is still there, before the file's last test ends.
  await new Promise((resolve) => {
    setTimeout(resolve, 10)
  })
})

const welcomeMain = () =>
  fakeMain(
    (tag) => {
      if (tag === "ListSessions") return []
      if (tag === "ListSavedSessions") return { sessions: [], more: false }
      return undefined
    },
    new Set(["Events", "WatchSettings", "WatchWindowCommands"]),
  )

const engineOf = async (main: FakeMain): Promise<EngineClient> => {
  const scope = await Effect.runPromise(Scope.make())
  scopes.push(scope)
  return Effect.runPromise(Scope.provide(makeEngineClient(main.bridge), scope))
}

/** The window over `engine`, with its own commands, as the page makes it. */
const Window = ({ engine }: { readonly engine: EngineClient }) => {
  const [commands] = useState(() => makeWindowCommands(engine))
  return <App engine={engine} commands={commands} />
}

/** Main sends `sent`, in order, as clicks on its menu items do. */
async function send(main: FakeMain, ...sent: ReadonlyArray<WindowCommand>) {
  await waitFor(() =>
    expect(main.asked.some(({ tag }) => tag === "WatchWindowCommands")).toBe(true),
  )
  await act(async () => {
    main.stream(
      "WatchWindowCommands",
      sent.map((command) => ({ command })),
    )
    await new Promise((resolve) => {
      setTimeout(resolve, 10)
    })
  })
}

describe("the window's session requests", () => {
  it("open the Sessions dialog on File > Switch Session…, where a rename or a reset with no session open does nothing", async () => {
    const main = welcomeMain()
    render(<Window engine={await engineOf(main)} />)
    await screen.findByRole("heading", { name: "Open a runbook" })
    await send(main, "renameSession", "resetSession")
    expect(screen.queryByRole("dialog", { name: "Sessions" })).toBeNull()
    await send(main, "switchSession")
    expect(await screen.findByText("No saved sessions yet.")).toBeDefined()
  })

  it("reach only their own window, of two in one page", async () => {
    const one = welcomeMain()
    const other = welcomeMain()
    render(<Window engine={await engineOf(one)} />)
    render(<Window engine={await engineOf(other)} />)
    await waitFor(() =>
      expect(screen.getAllByRole("heading", { name: "Open a runbook" })).toHaveLength(2),
    )
    await send(other, "switchSession")
    await waitFor(() =>
      expect(other.asked.some(({ tag }) => tag === "ListSavedSessions")).toBe(true),
    )
    expect(one.asked.some(({ tag }) => tag === "ListSavedSessions")).toBe(false)
    expect(screen.getAllByRole("dialog", { name: "Sessions" })).toHaveLength(1)
  })
})
