import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import type { EngineClient, WindowCommand } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fakeMain, type FakeMain } from "../fakeMain.ts"
import { makeWindowCommands } from "../palette/windowCommands.ts"
import { installDom } from "../testDom.ts"
import { SETTINGS } from "../test-utils/settings.ts"

const uninstall = installDom()
afterAll(uninstall)
const { App } = await import("../app.tsx")
const { useState } = await import("react")
const { act, cleanup, render, screen, waitFor } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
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

const runbookMain = () =>
  fakeMain(
    (tag) => {
      if (tag === "ListSessions") return [OPEN]
      if (tag === "GetDocument") return DOCUMENT
      if (tag === "GetSettings") return VIEW
      if (tag === "ListSavedSessions") return { sessions: [], more: false }
      if (tag === "GetSession") return SESSION
      return undefined
    },
    new Set(["Events", "WatchSettings", "WatchWindowCommands"]),
  )
const OPEN = {
  session: "00000000-0000-7000-8000-000000000001",
  name: "brave-badger",
  path: "/work/deploy/runbook.mdx",
  blocks: 0,
  openedBy: "person",
}
const SESSION = {
  session: "00000000-0000-7000-8000-000000000001",
  name: "brave-badger",
  path: "/work/deploy/runbook.mdx",
  trust: { trusted: true, hash: `sha256:${"3".repeat(64)}` },
  blocks: [],
  shown: [],
  warnings: [],
}
const DOCUMENT = {
  hash: `sha256:${"3".repeat(64)}`,
  tree: {
    type: "root",
    children: [{ type: "heading", depth: 1, children: [{ type: "text", value: "Deploy" }] }],
  },
  blocks: [],
  warnings: [],
}
const VIEW = {
  settings: { ...SETTINGS },
  file: "/home/settings.json",
  problems: [],
}

const engineOf = async (main: FakeMain): Promise<EngineClient> => {
  const scope = await Effect.runPromise(Scope.make())
  scopes.push(scope)
  return Effect.runPromise(Scope.provide(makeEngineClient(main.bridge), scope))
}

const Window = ({ engine }: { readonly engine: EngineClient }) => {
  const [commands] = useState(() => makeWindowCommands(engine))
  return <App engine={engine} commands={commands} version="0.31.0" />
}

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
    await screen.findByRole("heading", { name: "Open a runbook to get started." })
    await send(main, "renameSession", "resetSession")
    expect(screen.queryByRole("dialog", { name: "Sessions" })).toBeNull()
    await send(main, "switchSession")
    expect(await screen.findByText("No saved sessions yet.")).toBeDefined()
  })

  it("leave the start screen with no contents panel, and no button that would show one", async () => {
    render(<Window engine={await engineOf(welcomeMain())} />)
    await screen.findByRole("heading", { name: "Open a runbook to get started." })
    expect(screen.queryByRole("navigation", { name: "Contents" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Show contents" })).toBeNull()
  })

  it("open the Sessions dialog on File > Switch Session… with a runbook open", async () => {
    const main = runbookMain()
    render(<Window engine={await engineOf(main)} />)
    await screen.findByRole("heading", { name: "Deploy" })
    await send(main, "switchSession")
    expect(await screen.findByRole("dialog", { name: "Sessions" })).toBeDefined()
    expect(await screen.findByText("No saved sessions yet.")).toBeDefined()
  })

  it("start the open runbook's session over on File > Start New Session", async () => {
    const main = runbookMain()
    render(<Window engine={await engineOf(main)} />)
    await screen.findByRole("heading", { name: "Deploy" })
    await send(main, "resetSession")
    await waitFor(() =>
      expect(
        main.asked.filter(({ tag }) => tag === "ResetSession").map(({ payload }) => payload),
      ).toEqual([{ session: "00000000-0000-7000-8000-000000000001" }]),
    )
  })

  it("reach only their own window, of two in one page", async () => {
    const one = welcomeMain()
    const other = welcomeMain()
    render(<Window engine={await engineOf(one)} />)
    render(<Window engine={await engineOf(other)} />)
    await waitFor(() =>
      expect(
        screen.getAllByRole("heading", { name: "Open a runbook to get started." }),
      ).toHaveLength(2),
    )
    const listings = (main: FakeMain) =>
      main.asked.filter(({ tag }) => tag === "ListSavedSessions").length
    await waitFor(() => expect([listings(one), listings(other)]).toEqual([2, 2]))
    await send(other, "switchSession")
    await waitFor(() => expect(listings(other)).toBe(3))
    expect(listings(one)).toBe(2)
    expect(screen.getAllByRole("dialog", { name: "Sessions" })).toHaveLength(1)
  })
})

describe("the Header menu's session items", () => {
  const menuItems = () =>
    [...screen.getByRole("menu").querySelectorAll("[role=menuitem], [role=separator]")].map(
      (each) =>
        each.getAttribute("role") === "separator"
          ? "separator"
          : `${each.textContent}${each.getAttribute("aria-disabled") === "true" ? " (disabled)" : ""}`,
    )

  it("are Switch Session…, Rename Session and Start New Session after the runbook's section, the last two disabled with no runbook open", async () => {
    const user = userEvent.setup()
    const main = welcomeMain()
    render(<Window engine={await engineOf(main)} />)
    await screen.findByRole("heading", { name: "Open a runbook to get started." })
    await user.click(screen.getByRole("button", { name: "Menu" }))
    expect(menuItems().slice(7, 12)).toEqual([
      "separator",
      "Switch Session…",
      "Rename Session (disabled)",
      "Start New Session (disabled)",
      "separator",
    ])
    await user.click(screen.getByRole("menuitem", { name: "Switch Session…" }))
    expect(await screen.findByRole("dialog", { name: "Sessions" })).toBeDefined()
    expect(await screen.findByText("No saved sessions yet.")).toBeDefined()
  })

  it("with a runbook open, Rename Session gives the name's field the focus, and Start New Session starts the session over", async () => {
    const user = userEvent.setup()
    const main = runbookMain()
    render(<Window engine={await engineOf(main)} />)
    await screen.findByRole("heading", { name: "Deploy" })
    await user.click(screen.getByRole("button", { name: "Menu" }))
    expect(menuItems().slice(8, 11)).toEqual([
      "Switch Session…",
      "Rename Session",
      "Start New Session",
    ])
    await user.click(screen.getByRole("menuitem", { name: "Rename Session" }))
    // The menu gives the focus back to its button as it closes: the field takes it after.
    await waitFor(() =>
      expect(globalThis.document.activeElement).toBe(
        screen.getByRole("textbox", { name: "Session name" }),
      ),
    )
    await user.keyboard("{Escape}")
    await user.click(screen.getByRole("button", { name: "Menu" }))
    await user.click(screen.getByRole("menuitem", { name: "Rename Session" }))
    await waitFor(() =>
      expect(globalThis.document.activeElement).toBe(
        screen.getByRole("textbox", { name: "Session name" }),
      ),
    )
    await user.keyboard("{Escape}")
    await user.click(screen.getByRole("button", { name: "Menu" }))
    await user.click(screen.getByRole("menuitem", { name: "Start New Session" }))
    await waitFor(() =>
      expect(
        main.asked.filter(({ tag }) => tag === "ResetSession").map(({ payload }) => payload),
      ).toEqual([{ session: "00000000-0000-7000-8000-000000000001" }]),
    )
  })
})
