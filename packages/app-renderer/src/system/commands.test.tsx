import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import type { EngineClient } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { type FakeMain, fails, fakeMain } from "../fakeMain.ts"
import type { CommandSource } from "../palette/commands.ts"
import { installDom } from "../testDom.ts"

// The system package's palette commands (commands.ts) in the window
// (app.tsx), over a main with no runbook open that records each app command
// the window sends (`SendAppCommand`), and Close Runbook
// (sessions/windowCommands.ts), over a main with one open.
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

const welcomeMain = () => fakeMain((tag) => (tag === "ListSessions" ? [] : undefined), STREAMS)

const HASH = `sha256:${"3".repeat(64)}`
const OPEN = {
  session: "s-1",
  name: "brave-badger",
  path: "/work/deploy/runbook.mdx",
  blocks: 0,
  openedBy: "person",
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

/**
 * A main with one runbook open, session `s-1`, which `CloseSession`
 * closes, or fails with `closing` when given.
 */
const runbookMain = (closing?: unknown) => {
  let open = true
  return fakeMain((tag) => {
    if (tag === "ListSessions") return open ? [OPEN] : []
    if (tag === "CloseSession") {
      if (closing !== undefined) return closing
      open = false
      return null
    }
    if (tag === "GetDocument")
      return {
        hash: HASH,
        tree: {
          type: "root",
          children: [{ type: "heading", depth: 1, children: [{ type: "text", value: "Deploy" }] }],
        },
        blocks: [],
        warnings: [],
      }
    if (tag === "GetSettings") return VIEW
    if (tag === "GetSession")
      return {
        session: "s-1",
        name: "brave-badger",
        path: "/work/deploy/runbook.mdx",
        trust: { trusted: true, hash: HASH },
        blocks: [],
        shown: [],
        warnings: [],
      }
    return undefined
  }, STREAMS)
}

/** The window over `main`, with `sources` of its engine, once it shows `heading`. */
async function windowOver(
  main: FakeMain,
  heading: string,
  sources: (engine: EngineClient) => ReadonlyArray<CommandSource> = () => COMMAND_SOURCES,
) {
  const user = userEvent.setup()
  const scope = await Effect.runPromise(Scope.make())
  scopes.push(scope)
  const engine = await Effect.runPromise(Scope.provide(makeEngineClient(main.bridge), scope))
  render(<App engine={engine} commands={makeWindowCommands(engine, sources(engine))} />)
  await screen.findByRole("heading", { name: heading })
  return user
}

const WELCOME = "Open a runbook to get started."

/** The window over `main`, with no runbook open, and the palette open over `sources`. */
async function paletteOver(
  main: FakeMain,
  sources: (engine: EngineClient) => ReadonlyArray<CommandSource> = () => COMMAND_SOURCES,
) {
  const user = await windowOver(main, WELCOME, sources)
  await user.keyboard("{Control>}k{/Control}")
  return user
}

/** The Header menu's items and separators, opened, as their text says them. */
const menuItems = () =>
  [...screen.getByRole("menu").querySelectorAll("[role=menuitem], [role=separator]")].map((each) =>
    each.getAttribute("role") === "separator"
      ? "separator"
      : `${each.textContent}${each.getAttribute("aria-disabled") === "true" ? " (disabled)" : ""}`,
  )

/** The rows of the palette's group `heading`, as their text says them. */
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

/** The app commands the window sent main, in order. */
const sent = (main: FakeMain) =>
  main.asked.flatMap(({ tag, payload }) =>
    tag === "SendAppCommand" ? [(payload as { readonly command: string }).command] : [],
  )

const palette = () => screen.queryByRole("dialog", { name: "Command Palette" })

describe("the palette's commands that main runs", () => {
  it("list Open Runbook… under Runbook with its shortcut, before Open from URL…, which asks main for a runbook as File > Open Runbook… does", async () => {
    const main = welcomeMain()
    const user = await paletteOver(main)
    expect(groupRows("Runbook")).toEqual(["Open Runbook…Ctrl+O", "Open from URL…Ctrl+Shift+O"])
    await user.keyboard("folder{Enter}")
    await waitFor(() => expect(palette()).toBeNull())
    await waitFor(() => expect(sent(main)).toEqual(["openRunbook"]))
  })

  it("list installing and uninstalling the runbooks command under Command line, each sent to main as the menu's item", async () => {
    const main = welcomeMain()
    const user = await paletteOver(main)
    expect(groupRows("Command line")).toEqual([
      "Install 'runbooks' command in PATH",
      "Uninstall 'runbooks' command from PATH",
    ])
    await user.keyboard("install 'runbooks'{Enter}")
    await waitFor(() => expect(sent(main)).toEqual(["installCli"]))
    await user.keyboard("{Control>}k{/Control}")
    await user.keyboard("uninstall{Enter}")
    await waitFor(() => expect(sent(main)).toEqual(["installCli", "uninstallCli"]))
  })
})

describe("the palette's version row", () => {
  /** The clipboard the window writes to: jsdom has none. */
  const clipboard = () => {
    const written: string[] = []
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: (text: string) => {
          written.push(text)
          return Promise.resolve()
        },
      },
      configurable: true,
    })
    return written
  }
  afterEach(() => {
    Reflect.deleteProperty(navigator, "clipboard")
  })

  it("is the app's version, last under Help, which Enter copies, as today's", async () => {
    const written = clipboard()
    // The page's sources, with its version.
    const user = await paletteOver(welcomeMain(), (engine) =>
      pageSources({
        customCa: makeDialogOpener(),
        agentAccess: agentAccessOf(engine),
        version: "0.31.0",
      }),
    )
    expect(groupRows("Help").at(-1)).toBe("Runbooks v0.31.0Copy")
    await user.keyboard("version{Enter}")
    await waitFor(() => expect(palette()).toBeNull())
    await waitFor(() => expect(written).toEqual(["0.31.0"]))
  })
})

describe("Close Runbook", () => {
  /** The CloseSession payloads the window sent. */
  const closes = (main: FakeMain) =>
    main.asked.filter(({ tag }) => tag === "CloseSession").map(({ payload }) => payload)

  it("is the Header menu's last session item, disabled with no runbook open, and the palette doesn't list it then", async () => {
    const user = await windowOver(welcomeMain(), WELCOME)
    await user.click(screen.getByRole("button", { name: "Menu" }))
    const items = menuItems()
    const at = items.indexOf("Close Runbook (disabled)")
    expect(items.slice(at - 1, at + 2)).toEqual([
      "Reset Session (disabled)",
      "Close Runbook (disabled)",
      "separator",
    ])
    await user.keyboard("{Escape}")
    await user.keyboard("{Control>}k{/Control}")
    expect(groupRows("Runbook")).toEqual(["Open Runbook…Ctrl+O", "Open from URL…Ctrl+Shift+O"])
  })

  it("from the Header menu, closes the shown session as the person, and the window shows what is open then", async () => {
    const main = runbookMain()
    const user = await windowOver(main, "Deploy")
    await user.click(screen.getByRole("button", { name: "Menu" }))
    await user.click(screen.getByRole("menuitem", { name: "Close Runbook" }))
    await screen.findByRole("heading", { name: WELCOME })
    expect(closes(main)).toEqual([{ session: "s-1" }])
  })

  it("from the palette, under Runbook with its shortcut, closes the shown session", async () => {
    const main = runbookMain()
    const user = await windowOver(main, "Deploy")
    await user.keyboard("{Control>}k{/Control}")
    expect(groupRows("Runbook")).toEqual([
      "Open Runbook…Ctrl+O",
      "Open from URL…Ctrl+Shift+O",
      "Close RunbookCtrl+Shift+W",
    ])
    await user.keyboard("close{Enter}")
    await screen.findByRole("heading", { name: WELCOME })
    expect(closes(main)).toEqual([{ session: "s-1" }])
  })

  it("leaves the runbook shown, asking nothing again, when the engine refuses to close it, and the console says why", async () => {
    const main = runbookMain(
      fails({ _tag: "Forbidden", command: "CloseSession", origin: "person", reason: "personOnly" }),
    )
    const logged: string[] = []
    const logging = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "))
    })
    try {
      const user = await windowOver(main, "Deploy")
      const listings = () => main.asked.filter(({ tag }) => tag === "ListSessions").length
      const listed = listings()
      await user.click(screen.getByRole("button", { name: "Menu" }))
      await user.click(screen.getByRole("menuitem", { name: "Close Runbook" }))
      await waitFor(() => expect(closes(main)).toEqual([{ session: "s-1" }]))
      await waitFor(() =>
        expect(
          logged.some((line) =>
            line.includes(
              "The engine doesn't take CloseSession from this window, so the runbook stays open.",
            ),
          ),
        ).toBe(true),
      )
      await new Promise((resolve) => {
        setTimeout(resolve, 50)
      })
      expect(screen.getByRole("heading", { name: "Deploy" })).toBeDefined()
      expect(screen.queryByRole("heading", { name: WELCOME })).toBeNull()
      expect(listings()).toBe(listed)
    } finally {
      logging.mockRestore()
    }
  })
})
