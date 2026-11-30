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
const { App } = await import("../app.tsx")
const { useState } = await import("react")
const { act, cleanup, render, screen, waitFor } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")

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

/** A main with one runbook open, its session `s-1`, which leaves a reset unanswered. */
const runbookMain = () =>
  fakeMain(
    (tag) => {
      if (tag === "ListSessions") return [OPEN]
      if (tag === "GetDocument") return DOCUMENT
      if (tag === "GetSettings") return VIEW
      if (tag === "ListSavedSessions") return { sessions: [], more: false }
      // No script runs, so a reset doesn't ask first.
      if (tag === "GetSession") return SESSION
      return undefined
    },
    new Set(["Events", "WatchSettings", "WatchWindowCommands"]),
  )
const OPEN = {
  session: "s-1",
  name: "brave-badger",
  path: "/work/deploy/runbook.mdx",
  blocks: 0,
  openedBy: "person",
}
const SESSION = {
  session: "s-1",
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
  settings: {
    theme: "system",
    instructionMode: false,
    runbookWidth: null,
    askAboutGeneratedFiles: true,
    caBundleFile: null,
    proxy: null,
    agentAccess: false,
    confirmAgentRuns: true,
    recentGitHubHosts: [],
    lastSelectedGitHubHost: null,
    recentGitLabHosts: [],
    lastSelectedGitLabHost: null,
    hiddenInRunbooks: [],
  },
  file: "/home/settings.json",
  problems: [],
}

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
    await screen.findByRole("heading", { name: "Open a runbook to get started." })
    await send(main, "renameSession", "resetSession")
    expect(screen.queryByRole("dialog", { name: "Sessions" })).toBeNull()
    await send(main, "switchSession")
    expect(await screen.findByText("No saved sessions yet.")).toBeDefined()
  })

  it("open the Sessions dialog on File > Switch Session… with a runbook open", async () => {
    const main = runbookMain()
    render(<Window engine={await engineOf(main)} />)
    await screen.findByRole("heading", { name: "Deploy" })
    await send(main, "switchSession")
    expect(await screen.findByRole("dialog", { name: "Sessions" })).toBeDefined()
    expect(await screen.findByText("No saved sessions yet.")).toBeDefined()
  })

  it("start the open runbook's session over on File > Reset Session", async () => {
    const main = runbookMain()
    render(<Window engine={await engineOf(main)} />)
    await screen.findByRole("heading", { name: "Deploy" })
    await send(main, "resetSession")
    await waitFor(() =>
      expect(
        main.asked.filter(({ tag }) => tag === "ResetSession").map(({ payload }) => payload),
      ).toEqual([{ session: "s-1" }]),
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
    await send(other, "switchSession")
    await waitFor(() =>
      expect(other.asked.some(({ tag }) => tag === "ListSavedSessions")).toBe(true),
    )
    expect(one.asked.some(({ tag }) => tag === "ListSavedSessions")).toBe(false)
    expect(screen.getAllByRole("dialog", { name: "Sessions" })).toHaveLength(1)
  })
})

describe("the Header menu's session items", () => {
  /** The Header menu's items and separators, opened, as their text says them. */
  const menuItems = () =>
    [...screen.getByRole("menu").querySelectorAll("[role=menuitem], [role=separator]")].map(
      (each) =>
        each.getAttribute("role") === "separator"
          ? "separator"
          : `${each.textContent}${each.getAttribute("aria-disabled") === "true" ? " (disabled)" : ""}`,
    )

  it("are Switch Session…, Rename Session, Reset Session and Close Runbook after the logs' section, as today's, the last three disabled with no runbook open", async () => {
    const user = userEvent.setup()
    const main = welcomeMain()
    render(<Window engine={await engineOf(main)} />)
    await screen.findByRole("heading", { name: "Open a runbook to get started." })
    await user.click(screen.getByRole("button", { name: "Menu" }))
    expect(menuItems().slice(4, 10)).toEqual([
      "separator",
      "Switch Session…",
      "Rename Session (disabled)",
      "Reset Session (disabled)",
      "Close Runbook (disabled)",
      "separator",
    ])
    await user.click(screen.getByRole("menuitem", { name: "Switch Session…" }))
    expect(await screen.findByRole("dialog", { name: "Sessions" })).toBeDefined()
    expect(await screen.findByText("No saved sessions yet.")).toBeDefined()
  })

  it("with a runbook open, Rename Session gives the name's field the focus, and Reset Session starts the session over", async () => {
    const user = userEvent.setup()
    const main = runbookMain()
    render(<Window engine={await engineOf(main)} />)
    await screen.findByRole("heading", { name: "Deploy" })
    await user.click(screen.getByRole("button", { name: "Menu" }))
    expect(menuItems().slice(5, 8)).toEqual(["Switch Session…", "Rename Session", "Reset Session"])
    await user.click(screen.getByRole("menuitem", { name: "Rename Session" }))
    // The menu gives the focus back to its button as it closes: the field takes it after.
    await waitFor(() =>
      expect(globalThis.document.activeElement).toBe(
        screen.getByRole("textbox", { name: "Session name" }),
      ),
    )
    await user.keyboard("{Escape}")
    await user.click(screen.getByRole("button", { name: "Menu" }))
    await user.click(screen.getByRole("menuitem", { name: "Reset Session" }))
    await waitFor(() =>
      expect(
        main.asked.filter(({ tag }) => tag === "ResetSession").map(({ payload }) => payload),
      ).toEqual([{ session: "s-1" }]),
    )
  })
})
