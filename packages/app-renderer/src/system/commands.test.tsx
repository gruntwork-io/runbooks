import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import type { EngineClient } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { type FakeMain, fails, fakeMain } from "../fakeMain.ts"
import type { CommandSource } from "../palette/commands.ts"
import { installClipboard, installDom } from "../testDom.ts"
import { SETTINGS } from "../test-utils/settings.ts"

const uninstall = installDom()
afterAll(uninstall)
const { App } = await import("../app.tsx")
const { makeWindowCommands } = await import("../palette/windowCommands.ts")
const { COMMAND_SOURCES } = await import("../palette/commands.ts")
const { agentAccessOf } = await import("../agentAccess/control.ts")
const { pageSources } = await import("../pageSources.ts")
const { makeDialogOpener } = await import("./customCaDialog.tsx")
const { cleanup, render, screen, waitFor, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
  await new Promise((resolve) => {
    setTimeout(resolve, 10)
  })
})

const STREAMS = new Set(["Events", "WatchSettings", "WatchWindowCommands"])

const welcomeMain = () =>
  fakeMain((tag) => {
    if (tag === "ListSessions") return []
    return tag === "ListSavedSessions" ? { sessions: [], more: false } : undefined
  }, STREAMS)

const HASH = `sha256:${"3".repeat(64)}`
const OPEN = {
  session: "00000000-0000-7000-8000-000000000001",
  name: "brave-badger",
  path: "/work/deploy/runbook.mdx",
  blocks: 0,
  openedBy: "person",
}
const VIEW = {
  settings: { ...SETTINGS },
  file: "/home/settings.json",
  problems: [],
}

async function windowOver(
  main: FakeMain,
  heading: string,
  sources: (engine: EngineClient) => ReadonlyArray<CommandSource> = () => COMMAND_SOURCES,
) {
  const user = userEvent.setup()
  const scope = await Effect.runPromise(Scope.make())
  scopes.push(scope)
  const engine = await Effect.runPromise(Scope.provide(makeEngineClient(main.bridge), scope))
  render(
    <App engine={engine} commands={makeWindowCommands(engine, sources(engine))} version="0.31.0" />,
  )
  await screen.findByRole("heading", { name: heading })
  return user
}

const WELCOME = "Open a runbook to get started."

async function paletteOver(
  main: FakeMain,
  sources: (engine: EngineClient) => ReadonlyArray<CommandSource> = () => COMMAND_SOURCES,
) {
  const user = await windowOver(main, WELCOME, sources)
  await user.keyboard("{Control>}k{/Control}")
  return user
}

const menuItems = () =>
  [...screen.getByRole("menu").querySelectorAll("[role=menuitem], [role=separator]")].map((each) =>
    each.getAttribute("role") === "separator"
      ? "separator"
      : `${each.textContent}${each.getAttribute("aria-disabled") === "true" ? " (disabled)" : ""}`,
  )

const groupRows = (heading: string) => {
  const palette = screen.getByRole("dialog", { name: "Command Palette" })
  const group = [...palette.querySelectorAll("[cmdk-group]")].find(
    (each) => each.querySelector("[cmdk-group-heading]")?.textContent === heading,
  )
  return group === undefined
    ? []
    : within(group as HTMLElement)
        .queryAllByRole("option")
        .map((option) => option.textContent)
}

const sent = (main: FakeMain) =>
  main.asked.flatMap(({ tag, payload }) =>
    tag === "SendAppCommand" ? [(payload as { readonly command: string }).command] : [],
  )

const palette = () => screen.queryByRole("dialog", { name: "Command Palette" })

describe("the palette's commands that main runs", () => {
  it("list Open Runbook… under Runbook with its shortcut, before Open from URL…, which asks main for a runbook as File > Open Runbook… does", async () => {
    const main = welcomeMain()
    const user = await paletteOver(main)
    expect(groupRows("Runbook")).toEqual([
      "Open Runbook…Ctrl+O",
      "Open from URL…Ctrl+Shift+O",
      "Switch Session…",
    ])
    await user.keyboard("folder{Enter}")
    await waitFor(() => expect(palette()).toBeNull())
    await waitFor(() => expect(sent(main)).toEqual(["openRunbook"]))
  })

  it("list installing and uninstalling the runbooks command under Command line, each sent to main as the menu's item", async () => {
    const main = welcomeMain()
    const user = await paletteOver(main)
    expect(groupRows("Command line")).toEqual([
      "Install 'runbooks' Command in PATH",
      "Uninstall 'runbooks' Command from PATH…",
    ])
    await user.keyboard("install 'runbooks'{Enter}")
    await waitFor(() => expect(sent(main)).toEqual(["installCli"]))
    await user.keyboard("{Control>}k{/Control}")
    await user.keyboard("uninstall{Enter}")
    await waitFor(() => expect(sent(main)).toEqual(["installCli", "uninstallCli"]))
  })
})

describe("the palette's version row", () => {
  it("is the app's version, last under Help, which Enter copies", async () => {
    const written = installClipboard()
    const user = await paletteOver(welcomeMain(), (engine) =>
      pageSources({
        customCa: makeDialogOpener(),
        agentAccess: agentAccessOf(engine),
        version: "0.31.0",
      }),
    )
    expect(groupRows("Help").at(-1)).toBe("Copy Version (v0.31.0)")
    await user.keyboard("version{Enter}")
    await waitFor(() => expect(palette()).toBeNull())
    await waitFor(() => expect(written).toEqual(["0.31.0"]))
  })
})

describe("Close Runbook", () => {
  const closes = (main: FakeMain) =>
    main.asked.filter(({ tag }) => tag === "CloseSession").map(({ payload }) => payload)

  const SWITCHED = {
    session: "00000000-0000-7000-8000-000000000002",
    name: "quiet-otter",
    path: "/work/verify/runbook.mdx",
    blocks: 0,
    openedBy: "person",
  }

  const switchingMain = (sending: unknown = null) => {
    let open: ReadonlyArray<typeof OPEN> = [OPEN]
    const heading = (session: unknown) =>
      session === "00000000-0000-7000-8000-000000000002" ? "Verify" : "Deploy"
    const view = (session: unknown) => ({
      session,
      name: session === "00000000-0000-7000-8000-000000000002" ? SWITCHED.name : OPEN.name,
      path: session === "00000000-0000-7000-8000-000000000002" ? SWITCHED.path : OPEN.path,
      trust: { trusted: true, hash: HASH },
      blocks: [],
      shown: [],
      warnings: [],
    })
    const saved = (summary: typeof OPEN, isOpen: boolean) => ({
      session: summary.session,
      name: summary.name,
      path: summary.path,
      createdAt: new Date(Date.now() - 7_200_000).toISOString(),
      usedAt: new Date(Date.now() - 3_600_000).toISOString(),
      open: isOpen,
      runbookFound: true,
    })
    return fakeMain((tag, payload) => {
      const { session } = (payload ?? {}) as { readonly session?: unknown }
      switch (tag) {
        case "ListSessions":
          return open
        case "ListSavedSessions":
          return {
            sessions: [saved(OPEN, open.includes(OPEN)), saved(SWITCHED, open.includes(SWITCHED))],
            more: false,
          }
        case "ResumeSession":
          open = [SWITCHED]
          return { _tag: "Opened", session: view(session) }
        case "GetDocument":
          return {
            hash: HASH,
            tree: {
              type: "root",
              children: [
                {
                  type: "heading",
                  depth: 1,
                  children: [{ type: "text", value: heading(session) }],
                },
              ],
            },
            blocks: [],
            warnings: [],
          }
        case "GetSettings":
          return VIEW
        case "GetSession":
          return view(session)
        case "SendAppCommand":
          return sending
        default:
          return undefined
      }
    }, STREAMS)
  }

  async function switched(main: FakeMain) {
    const user = await windowOver(main, "Deploy")
    await user.click(screen.getByRole("button", { name: "Menu" }))
    await user.click(screen.getByRole("menuitem", { name: "Switch Session…" }))
    const dialog = await screen.findByRole("dialog", { name: "Sessions" })
    await user.click(within(dialog).getByRole("button", { name: /^quiet-otter/ }))
    await screen.findByRole("heading", { name: "Verify" })
    expect(screen.queryByRole("heading", { name: "Deploy" })).toBeNull()
    return user
  }

  it("is the last of the Header menu's first group, disabled with no runbook open, and the palette doesn't list it then", async () => {
    const user = await windowOver(welcomeMain(), WELCOME)
    await user.click(screen.getByRole("button", { name: "Menu" }))
    const items = menuItems()
    const at = items.indexOf("Close RunbookCtrl+Shift+W (disabled)")
    expect(items.slice(at - 1, at + 2)).toEqual([
      "ReloadCtrl+R (disabled)",
      "Close RunbookCtrl+Shift+W (disabled)",
      "separator",
    ])
    await user.keyboard("{Escape}")
    await user.keyboard("{Control>}k{/Control}")
    expect(groupRows("Runbook")).toEqual([
      "Open Runbook…Ctrl+O",
      "Open from URL…Ctrl+Shift+O",
      "Switch Session…",
    ])
  })

  it("after a switch, from the Header menu, asks main to close the shown runbook, as File > Close Runbook does, and closes none itself", async () => {
    const main = switchingMain()
    const user = await switched(main)
    await user.click(screen.getByRole("button", { name: "Menu" }))
    await user.click(screen.getByRole("menuitem", { name: "Close RunbookCtrl+Shift+W" }))
    await waitFor(() => expect(sent(main)).toEqual(["closeRunbook"]))
    expect(closes(main)).toEqual([])
  })

  it("after a switch, from the palette, under Runbook with its shortcut, asks main the same", async () => {
    const main = switchingMain()
    const user = await switched(main)
    await user.keyboard("{Control>}k{/Control}")
    expect(groupRows("Runbook")).toEqual([
      "Open Runbook…Ctrl+O",
      "Open from URL…Ctrl+Shift+O",
      "ReloadCtrl+R",
      "Switch Session…",
      "Rename Session",
      "Start New Session",
      "Copy Session Name",
      "Open Session Folder",
      "Copy Session Folder Path",
      "Copy Runbook Path",
      "Close RunbookCtrl+Shift+W",
    ])
    await user.keyboard("close{Enter}")
    await waitFor(() => expect(palette()).toBeNull())
    await waitFor(() => expect(sent(main)).toEqual(["closeRunbook"]))
    expect(closes(main)).toEqual([])
  })

  it("leaves the runbook shown when the engine refuses the app command, and the console says why", async () => {
    const main = switchingMain(
      fails({
        _tag: "Forbidden",
        command: "SendAppCommand",
        origin: "agent",
        reason: "personOnly",
      }),
    )
    const logged: string[] = []
    const logging = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "))
    })
    try {
      const user = await windowOver(main, "Deploy")
      await user.click(screen.getByRole("button", { name: "Menu" }))
      await user.click(screen.getByRole("menuitem", { name: "Close RunbookCtrl+Shift+W" }))
      await waitFor(() =>
        expect(
          logged.some((line) =>
            line.includes(
              "Runbooks can't do that from this window, so nothing was asked of Runbooks. This is a fault in Runbooks: please report it. Details: SendAppCommand",
            ),
          ),
        ).toBe(true),
      )
      expect(screen.getByRole("heading", { name: "Deploy" })).toBeDefined()
      expect(closes(main)).toEqual([])
    } finally {
      logging.mockRestore()
    }
  })
})
