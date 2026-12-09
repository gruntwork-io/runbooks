import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test"
import { Effect, Schema, Scope } from "effect"
import { Search as SearchIcon } from "lucide-react"
import type { View } from "@runbooks/blocks/viewMap"
import {
  DocumentView,
  type EngineClient,
  SessionSummary,
  type WindowCommand,
} from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { dies, fakeMain, type FakeMain } from "../fakeMain.ts"
import type { GeneratedFilesShown } from "../files/commands.ts"
import type { Following } from "../following.ts"
import { makeLiveStore } from "../live.ts"
import { makeReloadingStore } from "../reload.ts"
import { NO_NEXT_FILES } from "../nextFiles.ts"
import { NO_SCRIPT_FILES } from "../scriptFiles.ts"
import { NO_SESSION_FOLDER } from "../sessionFolder.ts"
import { makeSettingsStore } from "../settings.ts"
import { installDom } from "../testDom.ts"
import { makeTrustingStore } from "../trust.ts"
import type {
  CommandGroup,
  CommandSource,
  CommandWindow,
  HeaderMenuSection,
  Navigation,
} from "./commands.ts"
import type { WindowCommands } from "./windowCommands.ts"
import { makeNotKeptStore } from "../hidden.ts"

// The command palette (palette.tsx), the Header menu (headerMenu.tsx) and
// the window's commands (commands.ts, windowCommands.ts), in a jsdom page
// (testDom.ts), over a main that answers as each test says (fakeMain.ts).
// jsdom's platform is not macOS, so the shortcut is Ctrl+K. The commands
// load after the DOM, too: find's command event (find/commands.ts) extends
// the page's Event.
const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen, waitFor, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { App } = await import("../app.tsx")
const { findTextRanges } = await import("../find/matches.ts")
const { FollowingContext } = await import("../following.ts")
const { ViewsContext } = await import("../frame.tsx")
const { Runbook } = await import("../runbook.tsx")
const { COMMAND_SOURCES } = await import("./commands.ts")
const { CommandPalette } = await import("./palette.tsx")
const { makeWindowCommands, WindowCommandsContext } = await import("./windowCommands.ts")
afterEach(cleanup)

const SETTINGS = {
  theme: "system",
  instructionMode: false,
  runbookWidth: null,
  askAboutGeneratedFiles: true,
  caBundleFile: null,
  proxy: null,
  agentAccess: false,
  confirmAgentRuns: true,
  hiddenInRunbooks: [],
}
const VIEW = { settings: SETTINGS, file: "/home/settings.json", problems: [] }

/** What main streams: the events, the settings, and the window commands its menu sends. */
const STREAMS = new Set(["Events", "WatchSettings", "WatchWindowCommands"])

/** A main with no runbook open, which takes every settings change. */
const welcomeMain = () =>
  fakeMain((tag) => {
    if (tag === "ListSessions") return []
    if (tag === "ChangeSettings") return { _tag: "Changed", settings: VIEW }
    return undefined
  }, STREAMS)

const engineOf = (main: FakeMain): EngineClient =>
  Effect.runSync(
    Effect.flatMap(Scope.make(), (scope) => Scope.provide(makeEngineClient(main.bridge), scope)),
  )

/** What the window asked the engine to change, in order. */
const changes = (main: FakeMain) =>
  main.asked.filter(({ tag }) => tag === "ChangeSettings").map(({ payload }) => payload)

/** The window over `main`, with no runbook open, and its commands. */
async function windowOver(main: FakeMain, sources?: ReadonlyArray<CommandSource>) {
  const engine = engineOf(main)
  const commands = makeWindowCommands(engine, sources)
  render(<App engine={engine} commands={commands} version="0.31.0" />)
  await screen.findByRole("heading", { name: "Open a runbook to get started." })
  return commands
}

/** Main sends `sent`, in order, as clicks on its menu items do (`SendWindowCommand`). */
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

/** The engine streams its settings, `theme` and `instructionMode` as given. */
async function streamSettings(main: FakeMain, settings: Partial<typeof SETTINGS> = {}) {
  await waitFor(() => expect(main.asked.some(({ tag }) => tag === "WatchSettings")).toBe(true))
  await act(async () => {
    main.stream("WatchSettings", [{ ...VIEW, settings: { ...SETTINGS, ...settings } }])
    await new Promise((resolve) => {
      setTimeout(resolve, 10)
    })
  })
}

const palette = () => screen.queryByRole("dialog", { name: "Command Palette" })
const keys = () => globalThis.document.querySelector(".palette-keys")?.textContent

/** Waits for the palette's search to take the focus. */
const focused = () =>
  waitFor(() => expect(globalThis.document.activeElement).toBe(screen.getByRole("combobox")))

/** Opens the palette by the window's commands, as the menu does, and waits for the focus. */
async function openBy(commands: WindowCommands) {
  act(() => commands.setPalette(true))
  await focused()
}

/** Runs `id` by the window's commands, as the menu does, and says whether it ran. */
function runBy(commands: WindowCommands, id: string) {
  let ran = false
  act(() => {
    ran = commands.run(id)
  })
  return ran
}
const options = () =>
  within(screen.getByRole("dialog", { name: "Command Palette" }))
    .queryAllByRole("option")
    .map((option) => option.textContent)
const groups = () =>
  [...globalThis.document.querySelectorAll("[cmdk-group-heading]")].map((each) => each.textContent)
/** The rows of the palette's group `heading`, as their text says them. */
const rowsOf = (heading: string) => {
  const group = [...globalThis.document.querySelectorAll("[cmdk-group]")].find(
    (each) => each.querySelector("[cmdk-group-heading]")?.textContent === heading,
  )
  return [...(group?.querySelectorAll("[role=option]") ?? [])].map((option) => option.textContent)
}

describe("opening the command palette", () => {
  it("opens and closes on Ctrl+K, with the focus in its search, and closes on Escape", async () => {
    const user = userEvent.setup()
    await windowOver(welcomeMain())
    expect(palette()).toBeNull()

    await user.keyboard("{Control>}k{/Control}")
    expect(palette()).not.toBeNull()
    await focused()
    expect(keys()).toBe("↑↓Navigate↵RunEscClose")
    await user.keyboard("{Control>}k{/Control}")
    await waitFor(() => expect(palette()).toBeNull())

    await user.keyboard("{Control>}k{/Control}")
    await user.keyboard("{Escape}")
    await waitFor(() => expect(palette()).toBeNull())
    // Elsewhere than macOS, ⌘K is not the shortcut, nor is Ctrl+Shift+K, nor
    // Ctrl+Alt+K, which AltGr+K is on Windows.
    await user.keyboard("{Meta>}k{/Meta}")
    await user.keyboard("{Control>}{Shift>}k{/Shift}{/Control}")
    await user.keyboard("{Control>}{Alt>}k{/Alt}{/Control}")
    expect(palette()).toBeNull()
  })

  it("opens on Ctrl+K by the key's place on a layout whose letters aren't Latin, and by the letter on a Latin one", async () => {
    await windowOver(welcomeMain())
    /** A key press on the window, as a layout types it, and whether the page took it. */
    const press = (key: string, code: string) => {
      const event = new globalThis.window.KeyboardEvent("keydown", {
        key,
        code,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
      act(() => {
        globalThis.window.dispatchEvent(event)
      })
      return event.defaultPrevented
    }
    // A Cyrillic layout: KeyK types "л".
    expect(press("л", "KeyK")).toBe(true)
    await focused()
    expect(press("л", "KeyK")).toBe(true)
    await waitFor(() => expect(palette()).toBeNull())
    // Another Cyrillic letter is no shortcut.
    expect(press("в", "KeyD")).toBe(false)
    // Dvorak: KeyK types "t", and "k" is on KeyV.
    expect(press("t", "KeyK")).toBe(false)
    expect(palette()).toBeNull()
    expect(press("k", "KeyV")).toBe(true)
    await focused()
  })

  it("opens from the Header menu's Command Palette… item, which shows the shortcut, with the focus in its search", async () => {
    const user = userEvent.setup()
    await windowOver(welcomeMain())
    await user.click(screen.getByRole("button", { name: "Menu" }))
    const item = screen.getByRole("menuitem", { name: /Command Palette…/ })
    expect(item.textContent).toBe("Command Palette…Ctrl+K")
    await user.click(item)
    await waitFor(() => expect(palette()).not.toBeNull())
    await focused()
    expect(screen.queryByRole("menu")).toBeNull()
  })

  it("is what the menu runs by id: commandPalette toggles it, and preferences opens the Header menu", async () => {
    const main = welcomeMain()
    const commands = await windowOver(main)
    expect(runBy(commands, "commandPalette")).toBe(true)
    expect(palette()).not.toBeNull()
    runBy(commands, "commandPalette")
    await waitFor(() => expect(palette()).toBeNull())

    expect(runBy(commands, "preferences")).toBe(true)
    expect(screen.getByRole("menu")).toBeDefined()
    // An id the window has no action for runs nothing, nor does one disabled:
    // instruction mode, until the settings are read.
    expect(runBy(commands, "nothing")).toBe(false)
    expect(runBy(commands, "instructionMode")).toBe(false)
    await streamSettings(main)
    expect(runBy(commands, "instructionMode")).toBe(true)
    await waitFor(() => expect(changes(main)).toEqual([{ changes: { instructionMode: true } }]))
  })
})

describe("the palette's dialog", () => {
  it("is not modal: opening it adds no <style>, which the CSP would refuse, and a click on its backdrop closes it", async () => {
    const user = userEvent.setup()
    await windowOver(welcomeMain())
    const styles = globalThis.document.querySelectorAll("style").length
    await user.keyboard("{Control>}k{/Control}")
    await focused()
    // Still a modal dialog to assistive technology, as its backdrop makes it.
    expect(palette()?.getAttribute("aria-modal")).toBe("true")
    await new Promise((resolve) => {
      setTimeout(resolve, 10)
    })
    expect(globalThis.document.querySelectorAll("style").length).toBe(styles)
    await user.click(screen.getByTestId("palette-backdrop"))
    await waitFor(() => expect(palette()).toBeNull())
    expect(screen.queryByTestId("palette-backdrop")).toBeNull()
  })

  it("gives the focus back to what had it on Escape and on a click on its backdrop, as today's does", async () => {
    const user = userEvent.setup()
    await windowOver(welcomeMain())
    const menu = screen.getByRole("button", { name: "Menu" })
    menu.focus()
    const focusing = spyOn(menu, "focus")
    await user.keyboard("{Control>}k{/Control}")
    await focused()
    await user.keyboard("{Escape}")
    await waitFor(() => expect(palette()).toBeNull())
    await waitFor(() => expect(globalThis.document.activeElement).toBe(menu))
    // Without scrolling to it: a jump's scroll stands.
    expect(focusing).toHaveBeenLastCalledWith({ preventScroll: true })

    await user.keyboard("{Control>}k{/Control}")
    await focused()
    await user.click(screen.getByTestId("palette-backdrop"))
    await waitFor(() => expect(palette()).toBeNull())
    await waitFor(() => expect(globalThis.document.activeElement).toBe(menu))
  })

  it("gives the focus back to the Menu button when the Header menu opened it", async () => {
    const user = userEvent.setup()
    await windowOver(welcomeMain())
    const menu = screen.getByRole("button", { name: "Menu" })
    await user.click(menu)
    await user.click(screen.getByRole("menuitem", { name: /Command Palette…/ }))
    await focused()
    await user.keyboard("{Escape}")
    await waitFor(() => expect(palette()).toBeNull())
    await waitFor(() => expect(globalThis.document.activeElement).toBe(menu))
  })
})

describe("the palette's commands with no runbook open", () => {
  it("are Open Runbook…, Open from URL…, the theme, instruction mode, the runbooks command and help, by group, and none of the menus' own", async () => {
    const user = userEvent.setup()
    await windowOver(welcomeMain())
    await user.keyboard("{Control>}k{/Control}")
    expect(groups()).toEqual(["Runbook", "Appearance", "Command line", "Help"])
    expect(options()).toEqual([
      "Open Runbook…Ctrl+O",
      "Open from URL…Ctrl+Shift+O",
      "Theme: Light",
      "Theme: Dark",
      "Theme: System",
      "Turn on Instruction mode",
      "Install 'runbooks' command in PATH",
      "Uninstall 'runbooks' command from PATH",
      "Open documentation",
      "Report an issue",
    ])
    expect(screen.getByRole("combobox").getAttribute("placeholder")).toBe(
      "Type a command or search…",
    )

    await user.keyboard("zzzz")
    expect(options()).toEqual([])
    expect(screen.getByText("No matching commands.")).toBeDefined()
  })

  it("change the theme and instruction mode through the engine, and mark the theme in force", async () => {
    const user = userEvent.setup()
    const main = welcomeMain()
    await windowOver(main)
    await streamSettings(main, { theme: "dark", instructionMode: true })
    await user.keyboard("{Control>}k{/Control}")
    expect(options()).toContain("Theme: Darkcurrent")
    expect(options()).toContain("Turn off Instruction mode")

    await user.keyboard("theme light{Enter}")
    await waitFor(() => expect(palette()).toBeNull())
    await waitFor(() => expect(changes(main)).toEqual([{ changes: { theme: "light" } }]))

    await user.keyboard("{Control>}k{/Control}")
    await user.keyboard("instruction{Enter}")
    await waitFor(() =>
      expect(changes(main)).toEqual([
        { changes: { theme: "light" } },
        { changes: { instructionMode: false } },
      ]),
    )
  })

  it("log why a settings change failed", async () => {
    const user = userEvent.setup()
    const main = fakeMain((tag) => {
      if (tag === "ListSessions") return []
      if (tag === "ChangeSettings") return dies({ name: "Error", message: "the disk is full" })
      return undefined
    })
    const logged: string[] = []
    const logging = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "))
    })
    try {
      await windowOver(main)
      await user.keyboard("{Control>}k{/Control}")
      await user.keyboard("theme dark{Enter}")
      await waitFor(() => expect(changes(main)).toEqual([{ changes: { theme: "dark" } }]))
      await waitFor(() =>
        expect(
          logged.some((line) => line.includes("The settings change failed: the disk is full")),
        ).toBe(true),
      )
    } finally {
      logging.mockRestore()
    }
  })

  it("open the documentation and the issues in the browser, through main", async () => {
    const user = userEvent.setup()
    const opened: unknown[] = []
    const own = globalThis.window.open
    Reflect.set(globalThis.window, "open", (url: unknown) => {
      opened.push(url)
      return null
    })
    try {
      await windowOver(welcomeMain())
      await user.keyboard("{Control>}k{/Control}")
      await user.keyboard("documentation{Enter}")
      await user.keyboard("{Control>}k{/Control}")
      await user.keyboard("report{Enter}")
      await waitFor(() =>
        expect(opened).toEqual([
          // The documentation site (docs/astro.config.mjs), as URL.parse writes it.
          "https://runbooks.gruntwork.io/",
          "https://github.com/gruntwork-io/runbooks/issues",
        ]),
      )
    } finally {
      Reflect.set(globalThis.window, "open", own)
    }
  })

  it("end with a search's row, the typed text in quotes, which runs on the text once the palette closes", async () => {
    const user = userEvent.setup()
    const found: string[] = []
    const find: CommandSource = () => [
      {
        _tag: "Search",
        id: "findText",
        icon: SearchIcon,
        before: "Find",
        after: "in page",
        run: (text) => found.push(text),
      },
    ]
    await windowOver(welcomeMain(), [...COMMAND_SOURCES, find])
    await user.keyboard("{Control>}k{/Control}")
    expect(options()).not.toContain('Find "" in page')

    await user.keyboard("  theme ")
    expect(options().at(-1)).toBe('Find "theme" in page')
    expect(options()[0]).toMatch(/^Theme: /)
    await user.keyboard("zzzz")
    expect(options()).toEqual(['Find "theme zzzz" in page'])
    expect(screen.queryByText("No matching commands.")).toBeNull()
    await user.keyboard("{Enter}")
    await waitFor(() => expect(palette()).toBeNull())
    await waitFor(() => expect(found).toEqual(["theme zzzz"]))
  })
})

describe("the window's commands", () => {
  it("each have an id of their own, as the menu runs them by it", () => {
    const commands = makeWindowCommands(engineOf(welcomeMain()))
    const navigation: Navigation = {
      sections: () => [{ id: "runbook-section-0", level: 1, text: "Intro" }],
      jump: () => {},
      pages: { noun: "part", names: ["One", "Two"], current: 0, shown: 0, goTo: () => {} },
      showHidden: () => false,
    }
    const ids = commands.commands({ ...commands.now(), navigation }).map((command) => command.id)
    expect(ids).toContain("commandPalette")
    expect(ids).toContain("goToPage")
    expect(ids).toContain("jumpToSection")
    expect(new Set(ids).size).toBe(ids.length)
  })

  it("write each character a reader doesn't see in a page's or a section's name as its code point, and tell sections that read alike once marked apart", () => {
    const commands = makeWindowCommands(engineOf(welcomeMain()))
    const navigation: Navigation = {
      sections: () => [
        { id: "runbook-section-0", level: 1, text: "In\u202Etro" },
        { id: "runbook-section-1", level: 2, text: "Intro" },
        { id: "runbook-section-2", level: 2, text: "Setup\u200B" },
        { id: "runbook-section-3", level: 2, text: "Setup\u200B" },
        { id: "runbook-section-4", level: 2, text: "Setup\u200C" },
      ],
      jump: () => {},
      pages: {
        noun: "chapter",
        names: ["One\u2066", "Two\u200B\u200B"],
        current: 0,
        shown: 0,
        goTo: () => {},
      },
      showHidden: () => false,
    }
    const listed = commands.commands({ ...commands.now(), navigation })
    const labels = (id: string) => {
      const found = listed.find((command) => command.id === id)
      if (found?._tag !== "Choices") throw new Error(`${id} isn't listed`)
      return found.choices.map((choice) => choice.label)
    }
    expect(labels("goToPage")).toEqual(["1. One[U+2066]", "2. Two[U+200B ×2]"])
    expect(labels("jumpToSection")).toEqual([
      "In[U+202E]tro",
      "Intro",
      "Setup[U+200B]",
      "Setup[U+200B] (2)",
      "Setup[U+200C]",
    ])
  })

  it("go to a page and jump to a section once they bring the runbook into view, as today's onRevealRunbook", () => {
    const commands = makeWindowCommands(engineOf(welcomeMain()))
    const calls: string[] = []
    const navigation: Navigation = {
      sections: () => [{ id: "runbook-section-0", level: 1, text: "Intro" }],
      jump: (section) => calls.push(`jump to ${section.text}`),
      pages: {
        noun: "chapter",
        names: ["One", "Two"],
        current: 0,
        shown: 0,
        goTo: (page) => calls.push(`go to ${page}`),
      },
      showHidden: () => false,
    }
    // The Files split's, as filesPanel.tsx publishes it.
    const files: GeneratedFilesShown = {
      shown: true,
      toggle: () => calls.push("toggle"),
      revealRunbook: () => calls.push("reveal"),
    }
    /** Runs the first choice of the list `id`, and the second page's. */
    const runChoices = (published: Partial<Pick<CommandWindow, "files">>) => {
      const listed = commands.commands({ ...commands.now(), navigation, ...published })
      const choices = (id: string) => {
        const found = listed.find((command) => command.id === id)
        if (found?._tag !== "Choices") throw new Error(`${id} isn't listed`)
        return found.choices
      }
      choices("goToPage")[1]?.run()
      choices("jumpToSection")[0]?.run()
    }
    runChoices({ files })
    expect(calls).toEqual(["reveal", "go to 1", "reveal", "jump to Intro"])
    // With no Files split drawn, they move all the same.
    calls.length = 0
    runChoices({})
    expect(calls).toEqual(["go to 1", "jump to Intro"])
  })
})

describe("the window commands main sends", () => {
  it("run the window's command of each id, and an id it has none for does nothing", async () => {
    const main = welcomeMain()
    const errors: string[] = []
    const erring = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "))
    })
    try {
      await windowOver(main)
      await send(main, "commandPalette")
      await focused()

      // The id these sources don't run (the page adds customCa's); then the
      // palette's, which closes it, so each ran, in order, and none threw.
      // The sessions package's own test runs switchSession and
      // renameSession, and the system package's openFromUrl
      // (system/openFromUrl.test.tsx).
      await send(main, "customCa")
      expect(palette()).not.toBeNull()
      await send(main, "commandPalette")
      await waitFor(() => expect(palette()).toBeNull())

      await send(main, "preferences")
      expect(screen.getByRole("menu")).toBeDefined()
      expect(errors).toEqual([])
    } finally {
      erring.mockRestore()
    }
  })

  it("open find in page's bar on Edit > Find…, and move through the matches on Find Next and Find Previous, with no runbook open, as the shortcuts do", async () => {
    const user = userEvent.setup()
    const main = welcomeMain()
    await windowOver(main)
    await send(main, "find")
    await waitFor(() => expect(globalThis.document.activeElement).toBe(findBox()))
    // The welcome screen's heading, its Open Runbook, Open from URL and
    // Install command line tool buttons, its Drag & drop card, and its
    // version.
    await user.keyboard("runbook")
    await waitFor(() => expect(findStatus()).toBe("1 of 8"))
    await send(main, "findNext")
    await waitFor(() => expect(findStatus()).toBe("2 of 8"))
    await send(main, "findPrevious")
    await send(main, "findPrevious")
    await waitFor(() => expect(findStatus()).toBe("8 of 8"))
  })
})

describe("the Header menu", () => {
  it("is not modal: opening it adds no <style>, which the CSP would refuse", async () => {
    const user = userEvent.setup()
    await windowOver(welcomeMain())
    const styles = globalThis.document.querySelectorAll("style").length
    await user.click(screen.getByRole("button", { name: "Menu" }))
    expect(screen.getByRole("menu")).toBeDefined()
    await new Promise((resolve) => {
      setTimeout(resolve, 10)
    })
    expect(globalThis.document.querySelectorAll("style").length).toBe(styles)
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
  })

  it("changes the theme and instruction mode through the engine, marking the ones in force once the settings are read", async () => {
    const user = userEvent.setup()
    const main = welcomeMain()
    await windowOver(main)
    await user.click(screen.getByRole("button", { name: "Menu" }))
    const checked = () =>
      [
        ...screen.getAllByRole("menuitemradio"),
        screen.getByRole("menuitemcheckbox", { name: "Instruction mode" }),
      ].map((item) => [item.textContent, item.getAttribute("aria-checked")])
    expect(checked()).toEqual([
      ["Light", "false"],
      ["Dark", "false"],
      ["System", "false"],
      ["Instruction mode", "false"],
    ])
    // Which way it would turn is unknown until the settings are read.
    const mode = () => screen.getByRole("menuitemcheckbox", { name: "Instruction mode" })
    expect(mode().getAttribute("aria-disabled")).toBe("true")
    await user.keyboard("{Escape}")

    await streamSettings(main)
    await user.click(screen.getByRole("button", { name: "Menu" }))
    expect(checked()).toEqual([
      ["Light", "false"],
      ["Dark", "false"],
      ["System", "true"],
      ["Instruction mode", "false"],
    ])
    expect(mode().hasAttribute("aria-disabled")).toBe(false)
    await user.click(screen.getByRole("menuitemradio", { name: "Dark" }))
    await user.click(screen.getByRole("button", { name: "Menu" }))
    await user.click(screen.getByRole("menuitemcheckbox", { name: "Instruction mode" }))
    await waitFor(() =>
      expect(changes(main)).toEqual([
        { changes: { theme: "dark" } },
        { changes: { instructionMode: true } },
      ]),
    )
  })
})

describe("a package's commands in the Header menu", () => {
  it("list each under its section, in the Header menu's order, not the palette's, and run it once the menu has closed", async () => {
    const user = userEvent.setup()
    const ran: string[] = []
    const action = (
      id: string,
      group: CommandGroup,
      headerMenu: HeaderMenuSection | undefined,
    ) => ({
      _tag: "Action" as const,
      id,
      group,
      label: `${id}…`,
      icon: SearchIcon,
      ...(headerMenu === undefined ? {} : { headerMenu }),
      run: () =>
        ran.push(`${id} with the menu ${screen.queryByRole("menu") === null ? "closed" : "open"}`),
    })
    // The palette's groups put Runbook first; today's Header menu puts the
    // logs first, as its Logs section does.
    const fake: CommandSource = () => [
      action("switchSession", "Runbook", "Session"),
      action("customCa", "Runbook", "Connections"),
      action("downloadLogsRaw", "Help", "Logs"),
      action("openFromUrl", "Runbook", undefined),
    ]
    // Its source alone: the packages' own Header menu items are their tests'
    // (sessions/windowRequests.test.tsx).
    await windowOver(welcomeMain(), [fake])
    await user.click(screen.getByRole("button", { name: "Menu" }))
    const menu = screen.getByRole("menu")
    expect(
      [...menu.querySelectorAll("[role=menuitem], [role=separator]")].map(
        (each) => each.textContent || each.getAttribute("role"),
      ),
    ).toEqual([
      "Command Palette…Ctrl+K",
      "separator",
      "downloadLogsRaw…",
      "separator",
      "switchSession…",
      "separator",
      "customCa…",
      "separator",
      "separator",
    ])
    await user.click(screen.getByRole("menuitem", { name: "switchSession…" }))
    await waitFor(() => expect(ran).toEqual(["switchSession with the menu closed"]))
  })
})

// A runbook with two parts, each a page: "Intro" outside them, "Deploy"
// twice on the first, "Verify" on the second, and "End" after them.
type TreeNode = DocumentView["tree"]
const SPAN = { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } }
const text = (value: string): TreeNode => ({ type: "text", value })
const heading = (depth: number, value: string): TreeNode => ({
  type: "heading",
  depth,
  children: [text(value)],
})
const part = (index: number, title: string) => ({
  _tag: "Configured",
  index,
  tag: "Part",
  block: "Part",
  class: "display",
  span: SPAN,
  step: false,
  effects: [],
  props: { title },
  title,
  page: { noun: "part" },
})
const DOCUMENT = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"0".repeat(64)}`,
  tree: {
    type: "root",
    children: [
      heading(1, "Intro"),
      { type: "block", index: 0, children: [heading(2, "Deploy"), heading(3, "Deploy")] },
      { type: "block", index: 1, children: [heading(2, "Verify")] },
      heading(2, "End"),
    ],
  },
  blocks: [part(0, "One"), part(1, "Two")],
  warnings: [],
})

const PartView: View<Schema.Json, Schema.Json, Schema.Json> = ({ props, children }) => (
  <section aria-label={String((props as { title?: unknown }).title)}>{children}</section>
)

/** The runbook of `document` in the window, with the palette over `commands`. */
function runbookIn(commands: WindowCommands, document: DocumentView = DOCUMENT) {
  const live = makeLiveStore()
  live.set({ blocks: new Map(), document })
  const following: Following = {
    live,
    settings: makeSettingsStore(undefined),
    trusting: makeTrustingStore(),
    reloading: makeReloadingStore(),
    scriptFiles: NO_SCRIPT_FILES,
    nextFiles: NO_NEXT_FILES,
    sessionFolder: NO_SESSION_FOLDER,
    act: () => Effect.succeed(undefined),
    enterOutput: () => Effect.succeed(undefined),
    markDone: () => Effect.succeed(undefined),
    enter: () => Effect.succeed({ said: undefined, sequence: undefined }),
    resolve: () => Effect.succeed(undefined),
    trust: () => Effect.void,
    forgetTrust: () => Effect.void,
    reload: () => Effect.void,
    hide: () => Effect.void,
    notKept: makeNotKeptStore(),
    keepWidth: () => Effect.void,
    pickPath: () => Effect.succeed({ _tag: "Cancelled" }),
    previewMarkdown: () =>
      Effect.succeed({ _tag: "Failed", said: "Couldn't preview: No engine answers previews." }),
    lookup: () => Effect.succeed({ _tag: "Failed", said: "No engine answers lookups." }),
  }
  const session = Schema.decodeUnknownSync(SessionSummary)({
    session: "s-1",
    name: "demo",
    path: "/work/demo/runbook.mdx",
    blocks: 2,
    openedBy: "person",
  })
  return render(
    <WindowCommandsContext value={commands}>
      <FollowingContext value={following}>
        <ViewsContext value={{ Part: PartView }}>
          <Runbook session={session} document={document} />
        </ViewsContext>
      </FollowingContext>
      <CommandPalette commands={commands} />
    </WindowCommandsContext>,
  )
}

/** The ids of the elements scrolled into view while `during` runs. */
async function scrolled(during: () => Promise<void>) {
  const prototype = globalThis.window.Element.prototype
  const own = prototype.scrollIntoView
  const ids: string[] = []
  prototype.scrollIntoView = function (this: Element) {
    if (this.id.startsWith("runbook-section-")) ids.push(this.id)
  }
  try {
    await during()
    await new Promise((resolve) => {
      setTimeout(resolve, 10)
    })
  } finally {
    prototype.scrollIntoView = own
  }
  return ids
}

/**
 * What Chromium says is drawn, for jsdom, which has no `checkVisibility`
 * and lays nothing out: while `during` runs, an element in a closed
 * `<details>`, past its `<summary>`, or `hidden`, isn't drawn, nor, asked
 * with `visibilityProperty`, one whose visibility is hidden. As Chromium,
 * the first still has a box (`getClientRects`): a closed `<details>` hides
 * its content with content-visibility, which keeps its layout. Only a
 * `hidden` element has none.
 */
async function drawnAsChromium(during: () => Promise<void>) {
  const prototype = globalThis.window.Element.prototype
  const ownRects = prototype.getClientRects
  prototype.getClientRects = function (this: Element) {
    return (this.closest("[hidden]") === null ? [{}] : []) as unknown as DOMRectList
  }
  prototype.checkVisibility = function (this: Element, asked?: CheckVisibilityOptions) {
    if (this.closest("[hidden], details:not([open]) > :not(summary)") !== null) return false
    return !(
      asked?.visibilityProperty === true &&
      globalThis.getComputedStyle(this).visibility === "hidden"
    )
  }
  try {
    await during()
  } finally {
    prototype.getClientRects = ownRects
    Reflect.deleteProperty(prototype, "checkVisibility")
  }
}

// A runbook with a heading in a closed <details>, between two outside it.
const jsxElement = (name: string, ...children: TreeNode[]): TreeNode => ({
  type: "mdxJsxFlowElement",
  name,
  props: {},
  children,
})
const FOLDED = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"1".repeat(64)}`,
  tree: {
    type: "root",
    children: [
      heading(1, "Folded"),
      jsxElement("details", jsxElement("summary", text("More")), heading(2, "Hidden step")),
      heading(2, "Shown step"),
    ],
  },
  blocks: [],
  warnings: [],
})

const shownPages = () =>
  [...globalThis.document.querySelectorAll("[data-runbook-page]")].map(
    (each) => !each.hasAttribute("hidden"),
  )

/** The palette's dialog element, open or fading out. */
const dialogContent = () => globalThis.document.querySelector('[data-slot="dialog-content"]')

/** Ends the closing palette's fade, as Chromium does (`closingAnimated`), and waits for it to go. */
async function fadeOut() {
  const content = dialogContent()
  if (content === null) throw new Error("no dialog is fading out")
  expect(content.getAttribute("data-state")).toBe("closed")
  const ended = new globalThis.window.Event("animationend", { bubbles: true })
  Object.defineProperty(ended, "animationName", { value: "exit" })
  act(() => {
    content.dispatchEvent(ended)
  })
  await waitFor(() => expect(dialogContent()).toBeNull())
}

/**
 * The palette's dialog as Chromium closes it: the kit's dialog fades out
 * (`data-[state=closed]:animate-out`), and Radix keeps it in the page until
 * the animation ends (Presence), which jsdom, laying nothing out, never
 * starts. While `during` runs, a dialog's computed style names an opening
 * animation while it is open and a closing one once it is closed, live, as
 * Chromium's is.
 */
async function closingAnimated(during: () => Promise<void>) {
  // Radix calls the global, which the DOM's install copied from jsdom's window.
  const own = globalThis.getComputedStyle
  globalThis.getComputedStyle = (element: Element, pseudo?: string | null) => {
    const style = own(element, pseudo)
    if (element.getAttribute("data-slot") !== "dialog-content") return style
    return new Proxy(style, {
      get: (target, property) => {
        if (property === "animationName")
          return element.getAttribute("data-state") === "closed" ? "exit" : "enter"
        const value: unknown = Reflect.get(target, property, target)
        return typeof value === "function" ? value.bind(target) : value
      },
    })
  }
  try {
    await during()
  } finally {
    globalThis.getComputedStyle = own
  }
}

/** A page block at `index`, whose noun is "chapter", as the chapter block's is: a `Part` here. */
const chapter = (index: number, title: string) => ({
  ...part(index, title),
  page: { noun: "chapter" },
})
// A runbook in three chapters, as the chapter block's chapters test runbook is.
const CHAPTERS = {
  hash: `sha256:${"2".repeat(64)}`,
  tree: {
    type: "root",
    children: [
      heading(1, "Chapters"),
      { type: "block", index: 0, children: [heading(2, "Name the app")] },
      { type: "block", index: 1, children: [heading(2, "Deploy the app")] },
      { type: "block", index: 2, children: [heading(2, "Check the deployment")] },
    ],
  },
  blocks: [chapter(0, "Set up"), chapter(1, "Deploy"), chapter(2, "Verify")],
  warnings: [],
}

/** The window over a main that has the runbook in chapters open, its first chapter shown. */
async function chaptersWindow() {
  const session = {
    session: "s-1",
    name: "chapters",
    path: "/work/chapters/runbook.mdx",
    blocks: 3,
    openedBy: "person",
  }
  const main = fakeMain((tag) => {
    if (tag === "ListSessions") return [session]
    if (tag === "GetDocument") return CHAPTERS
    if (tag === "GetSettings") return VIEW
    return undefined
  })
  const engine = engineOf(main)
  render(
    <ViewsContext value={{ Part: PartView }}>
      <App engine={engine} commands={makeWindowCommands(engine)} version="0.31.0" />
    </ViewsContext>,
  )
  await screen.findByRole("heading", { name: "Name the app" })
}

const findBox = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Find in page" })
const findStatus = () => within(screen.getByRole("search")).getByRole("status").textContent

describe("the palette in the window, over a runbook in chapters", () => {
  it("starts afresh when opened again while it is still closing, Go to chapter… among its commands", async () => {
    const user = userEvent.setup()
    await chaptersWindow()
    await closingAnimated(async () => {
      await user.keyboard("{Control>}k{/Control}")
      await focused()
      expect(rowsOf("Navigate").slice(0, 2)).toEqual([
        "Go to chapter…3 chapters",
        "Jump to section…2 sections",
      ])
      await user.keyboard("jump{Enter}")
      expect(options()).toEqual(["Chapters", "Name the app"])

      await user.keyboard("{Escape}")
      // Closed, and still in the page as it fades out.
      expect(dialogContent()?.getAttribute("data-state")).toBe("closed")
      await user.keyboard("{Control>}k{/Control}")
      await focused()
      expect(dialogContent()?.getAttribute("data-state")).toBe("open")
      expect(screen.getByRole("combobox").getAttribute("placeholder")).not.toBe("Jump to section…")
      expect(rowsOf("Navigate").slice(0, 2)).toEqual([
        "Go to chapter…3 chapters",
        "Jump to section…2 sections",
      ])
    })
  })
  it("opens find in page's bar with the focus on Find in page…, and finds the typed text on the last row", async () => {
    const user = userEvent.setup()
    await chaptersWindow()
    // The focus would go back to the Menu button as the palette goes, but
    // the bar has taken it by then: it opens as the palette starts fading
    // out, and the palette goes when the fade ends.
    screen.getByRole("button", { name: "Menu" }).focus()
    await closingAnimated(async () => {
      await user.keyboard("{Control>}k{/Control}")
      await focused()
      expect(options()).toContain("Find in page…Ctrl+F")
      await user.keyboard("find in page{Enter}")
      await waitFor(() => expect(globalThis.document.activeElement).toBe(findBox()))
      await fadeOut()
      expect(globalThis.document.activeElement).toBe(findBox())
      // Keys typed right away land in the bar.
      await user.keyboard("name the app")
      expect(findBox().value).toBe("name the app")
      await waitFor(() => expect(findStatus()).toBe("1 of 1"))

      await user.keyboard("{Control>}k{/Control}")
      await focused()
      await user.keyboard("chapters")
      expect(options().at(-1)).toBe('Find "chapters" in page')
      await user.keyboard("{End}{Enter}")
      await waitFor(() => expect(globalThis.document.activeElement).toBe(findBox()))
      await fadeOut()
      expect(globalThis.document.activeElement).toBe(findBox())
      expect(findBox().value).toBe("chapters")
      await waitFor(() => expect(findStatus()).toBe("1 of 1"))
    })
  })

  it("leaves its rows, title and description out of find in page", async () => {
    const user = userEvent.setup()
    await chaptersWindow()
    await user.keyboard("{Control>}k{/Control}")
    await focused()
    expect(options()).toContain("Jump to section…2 sections")
    expect(findTextRanges(globalThis.document.body, "Jump to section")).toEqual([])
    expect(findTextRanges(globalThis.document.body, "Find in page")).toEqual([])
    // Its name and description, which only assistive technology reads.
    expect(palette()?.getAttribute("aria-describedby")).not.toBeNull()
    expect(findTextRanges(globalThis.document.body, "Command Palette").length).toBe(0)
    expect(findTextRanges(globalThis.document.body, "Search for a command").length).toBe(0)
  })
})

describe("the palette's places in a runbook", () => {
  it("lists the parts and the sections on screen, and jumps to the one chosen", async () => {
    const user = userEvent.setup()
    const commands = makeWindowCommands(engineOf(welcomeMain()))
    runbookIn(commands)
    await openBy(commands)
    expect(groups()).toEqual(["Runbook", "Navigate", "Appearance", "Command line", "Help"])
    expect(rowsOf("Navigate").slice(0, 2)).toEqual([
      "Go to part…2 parts",
      "Jump to section…4 sections",
    ])

    await user.keyboard("jump{Enter}")
    expect(screen.getByRole("combobox").getAttribute("placeholder")).toBe("Jump to section…")
    expect(groups()).toEqual(["Sections"])
    // "Verify" is on the part not shown.
    expect(options()).toEqual(["Intro", "Deploy", "Deploy (2)", "End"])
    expect(
      screen.getAllByRole("option").map((option) => (option as HTMLElement).style.paddingLeft),
    ).toEqual(["0.5rem", "1.5rem", "2.5rem", "1.5rem"])
    expect(keys()).toBe("↑↓Navigate↵Jump⌫BackEscClose")

    const ids = await scrolled(async () => {
      await user.keyboard("deploy (2){Enter}")
      await waitFor(() => expect(palette()).toBeNull())
    })
    expect(ids).toEqual(["runbook-section-2"])
    expect(globalThis.document.getElementById("runbook-section-2")?.textContent).toBe("Deploy")
  })

  it("shows a section's choice in the commands once something is typed, and goes back from a list on Backspace", async () => {
    const user = userEvent.setup()
    const commands = makeWindowCommands(engineOf(welcomeMain()))
    runbookIn(commands)
    await openBy(commands)
    expect(options()).not.toContain("Jump to section › End")

    await user.keyboard("end")
    expect(options()[0]).toBe("Jump to section › End")
    expect(groups()[0]).toBe("Sections")
    // "section" matches every section, and "part" every part.
    await user.clear(screen.getByRole("combobox"))
    await user.keyboard("section")
    expect(options().filter((each) => each?.startsWith("Jump to section › "))).toHaveLength(4)
    await user.clear(screen.getByRole("combobox"))
    await user.keyboard("part")
    expect(options().filter((each) => each?.startsWith("Go to part › "))).toEqual([
      "Go to part › 1. One",
      "Go to part › 2. Two",
    ])

    await user.clear(screen.getByRole("combobox"))
    await user.keyboard("jump{Enter}x")
    expect(screen.getByText("No matching sections.")).toBeDefined()
    await user.keyboard("{Backspace}{Backspace}")
    expect(screen.getByRole("combobox").getAttribute("placeholder")).toBe(
      "Type a command or search…",
    )
    const ids = await scrolled(async () => {
      await user.keyboard("end{Enter}")
      await waitFor(() => expect(palette()).toBeNull())
    })
    expect(ids).toEqual(["runbook-section-4"])
  })

  it("goes to the part chosen, marking the one shown, and then lists that part's sections", async () => {
    const user = userEvent.setup()
    const commands = makeWindowCommands(engineOf(welcomeMain()))
    runbookIn(commands)
    expect(shownPages()).toEqual([true, false])
    await openBy(commands)
    await user.keyboard("go to part{Enter}")
    expect(screen.getByRole("combobox").getAttribute("placeholder")).toBe("Go to part…")
    expect(options()).toEqual(["1. Onecurrent", "2. Two"])
    await user.keyboard("two{Enter}")
    await waitFor(() => expect(shownPages()).toEqual([false, true]))

    await openBy(commands)
    await user.keyboard("jump{Enter}")
    expect(options()).toEqual(["Intro", "Verify", "End"])
    const ids = await scrolled(async () => {
      await user.keyboard("verify{Enter}")
      await waitFor(() => expect(palette()).toBeNull())
    })
    expect(ids).toEqual(["runbook-section-3"])
  })

  it("leaves out a heading find in page says isn't drawn, as in a closed <details>, until it shows", async () => {
    const user = userEvent.setup()
    const commands = makeWindowCommands(engineOf(welcomeMain()))
    runbookIn(commands, FOLDED)
    await drawnAsChromium(async () => {
      await openBy(commands)
      expect(rowsOf("Navigate")[0]).toBe("Jump to section…2 sections")
      await user.keyboard("jump{Enter}")
      expect(options()).toEqual(["Folded", "Shown step"])
      await user.keyboard("{Escape}")
      await waitFor(() => expect(palette()).toBeNull())

      const details = globalThis.document.querySelector("details")
      if (details === null) throw new Error("the runbook has no <details>")
      details.open = true
      await openBy(commands)
      await user.keyboard("jump{Enter}")
      expect(options()).toEqual(["Folded", "Hidden step", "Shown step"])
      await user.keyboard("{Escape}")
      await waitFor(() => expect(palette()).toBeNull())

      // Nor is a heading whose visibility is hidden drawn, as find says.
      screen.getByRole("heading", { name: "Shown step" }).style.visibility = "hidden"
      await openBy(commands)
      await user.keyboard("jump{Enter}")
      expect(options()).toEqual(["Folded", "Hidden step"])
    })
  })

  it("leaves the runbook's places when it closes", () => {
    const commands = makeWindowCommands(engineOf(welcomeMain()))
    const { unmount } = runbookIn(commands)
    expect(commands.published.get().navigation?.sections()).toHaveLength(4)
    unmount()
    expect(commands.published.get().navigation).toBeUndefined()
  })
})
