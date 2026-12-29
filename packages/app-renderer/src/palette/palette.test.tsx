import { afterAll, afterEach, describe, expect, it, spyOn, onTestFinished } from "bun:test"
import { Effect, Schema, Scope } from "effect"
import { Search as SearchIcon } from "lucide-react"
import type { View } from "@runbooks/blocks/viewMap"
import {
  DocumentView,
  type EngineClient,
  SessionSummary,
  TrustState,
  type WindowCommand,
  WINDOW_COMMANDS,
} from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { dies, fakeMain, type FakeMain } from "../fakeMain.ts"
import type { GeneratedFilesShown } from "../files/commands.ts"
import type { ContentsRow, Sign } from "../contents/rows.ts"
import { type Live, makeLiveStore } from "../live.ts"
import { fakeFollowing } from "../test-utils/fakeFollowing.ts"
import { installDom } from "../testDom.ts"
import { SETTINGS } from "../test-utils/settings.ts"
import type {
  CommandGroup,
  CommandSource,
  CommandWindow,
  HeaderMenuSection,
  Navigation,
} from "./commands.ts"
import type { WindowCommands } from "./windowCommands.ts"
import { quickTimers } from "../test-utils/quickTimers.ts"

// jsdom's platform is not macOS, so the shortcut is Ctrl+K.
const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { App } = await import("../app.tsx")
const { findTextRanges } = await import("../find/matches.ts")
const { FollowingContext } = await import("../following.ts")
const { ViewsContext } = await import("../frame.tsx")
const { Runbook } = await import("../runbook.tsx")
const { COMMAND_SOURCES } = await import("./commands.ts")
const { CommandPalette } = await import("./palette.tsx")
const { placesOf } = await import("./runbookRows.ts")
const { makeWindowCommands, WindowCommandsContext } = await import("./windowCommands.ts")
const { customCaCommands, makeDialogOpener } = await import("../system/customCaDialog.tsx")
const { agentAccessOf } = await import("../agentAccess/control.ts")
const { pageSources } = await import("../pageSources.ts")
const { makeRunLogStore } = await import("../logs/runLog.ts")
quickTimers()
afterEach(cleanup)

const VIEW = { settings: SETTINGS, file: "/home/settings.json", problems: [] }

const STREAMS = new Set(["Events", "WatchSettings", "WatchWindowCommands"])

const welcomeMain = () =>
  fakeMain((tag) => {
    if (tag === "ListSessions") return []
    if (tag === "ListSavedSessions") return { sessions: [], more: false }
    if (tag === "ChangeSettings") return { _tag: "Changed", settings: VIEW }
    return undefined
  }, STREAMS)

const engineOf = (main: FakeMain): EngineClient =>
  Effect.runSync(
    Effect.flatMap(Scope.make(), (scope) => Scope.provide(makeEngineClient(main.bridge), scope)),
  )

const changes = (main: FakeMain) =>
  main.asked.filter(({ tag }) => tag === "ChangeSettings").map(({ payload }) => payload)

async function windowOver(main: FakeMain, sources?: ReadonlyArray<CommandSource>) {
  const engine = engineOf(main)
  const commands = makeWindowCommands(engine, sources)
  render(<App engine={engine} commands={commands} version="0.31.0" />)
  await screen.findByRole("heading", { name: "Open a runbook to get started." })
  return commands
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
const keys = () => screen.queryByTestId("palette-keys")?.textContent

const focused = () =>
  waitFor(() => expect(globalThis.document.activeElement).toBe(screen.getByRole("combobox")))

async function openBy(commands: WindowCommands) {
  act(() => commands.setPalette(true))
  await focused()
}

function runBy(commands: WindowCommands, id: string) {
  let ran = false
  act(() => {
    ran = commands.run(id)
  })
  return ran
}
const placesNamed = (...texts: ReadonlyArray<string>) =>
  placesOf(
    texts.map((text, at) => {
      const section = { id: `runbook-section-${at}`, level: 2, text }
      return { kind: "section", key: section.id, section, deep: false, outside: true }
    }),
  )
const options = () =>
  within(screen.getByRole("dialog", { name: "Command Palette" }))
    .queryAllByRole("option")
    .map((option) => option.textContent)
const groups = () =>
  [...globalThis.document.querySelectorAll("[cmdk-group-heading]")].map((each) => each.textContent)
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
    await user.keyboard("{Meta>}k{/Meta}")
    await user.keyboard("{Control>}{Shift>}k{/Shift}{/Control}")
    await user.keyboard("{Control>}{Alt>}k{/Alt}{/Control}")
    expect(palette()).toBeNull()
  })

  it("opens on Ctrl+K by the key's place on a layout whose letters aren't Latin, and by the letter on a Latin one", async () => {
    await windowOver(welcomeMain())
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
    expect(press("л", "KeyK")).toBe(true)
    await focused()
    expect(press("л", "KeyK")).toBe(true)
    await waitFor(() => expect(palette()).toBeNull())
    expect(press("в", "KeyD")).toBe(false)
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
    expect(palette()?.getAttribute("aria-modal")).toBe("true")
    await new Promise((resolve) => {
      setTimeout(resolve, 10)
    })
    expect(globalThis.document.querySelectorAll("style").length).toBe(styles)
    await user.click(screen.getByTestId("palette-backdrop"))
    await waitFor(() => expect(palette()).toBeNull())
    expect(screen.queryByTestId("palette-backdrop")).toBeNull()
  })

  it("gives the focus back to what had it on Escape and on a click on its backdrop", async () => {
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
    expect(focusing).toHaveBeenLastCalledWith({ preventScroll: true })

    await user.keyboard("{Control>}k{/Control}")
    await focused()
    await user.click(screen.getByTestId("palette-backdrop"))
    await waitFor(() => expect(palette()).toBeNull())
    await waitFor(() => expect(globalThis.document.activeElement).toBe(menu))
  })

  it("leaves the focus to a dialog that opens over a match Find is on", async () => {
    const user = userEvent.setup()
    const { commands } = await chaptersCommanded()
    await user.keyboard("{Control>}f{/Control}")
    await user.keyboard("deploy the app")
    await waitFor(() => expect(findStatus()).toBe("1 of 1 · Deploy"))
    runBy(commands, "openFromUrl")
    const url = await screen.findByRole<HTMLInputElement>("textbox", { name: "Runbook URL" })
    await waitFor(() => expect(globalThis.document.activeElement).toBe(url))
    // Past Find's recount of a page that changed.
    await settled(200)
    await user.keyboard("github.com/org/repo")
    expect(url.value).toBe("github.com/org/repo")
    expect(screen.queryByDisplayValue("deploy the app")).not.toBeNull()
    expect(globalThis.document.activeElement === url).toBe(true)
    expect(globalThis.document.querySelectorAll("article :is(p, h2)[tabindex]")).toHaveLength(0)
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

describe("a command's old name, typed whole", () => {
  it("finds the command by its new name", async () => {
    const user = userEvent.setup()
    const engine = engineOf(welcomeMain())
    const commands = await windowOver(
      welcomeMain(),
      pageSources({
        customCa: makeDialogOpener(),
        agentAccess: agentAccessOf(engine),
        version: "0.31.0",
      }),
    )
    const sessionId = Schema.decodeUnknownSync(SessionSummary.fields.session)(
      "00000000-0000-7000-8000-000000000001",
    )
    const live = makeLiveStore()
    live.set({
      blocks: new Map(),
      trust: Schema.decodeUnknownSync(TrustState)({
        trusted: true,
        remembered: true,
        hash: `sha256:${"0".repeat(64)}`,
      }),
    })
    const files = (shown: boolean) => ({
      shown,
      press: () => {},
      badge: undefined,
      revealRunbook: () => {},
    })
    act(() => {
      commands.publish("navigation", {
        pages: {
          noun: "chapter",
          names: ["One", "Two"],
          current: 0,
          shown: 0,
          indices: [0, 1],
          goTo: () => {},
        },
        showHidden: () => false,
      })
      commands.publish("allRows", () => [sectionRow(0, "Deploy")])
      commands.publish("logs", { live, store: makeRunLogStore(engine, sessionId, live) })
      commands.publish("files", files(false))
      commands.publish("trust", { live, forget: () => Effect.void })
    })
    await user.keyboard("{Control>}k{/Control}")
    await focused()
    const finds = async (typed: string, name: string) => {
      await user.clear(screen.getByRole("combobox"))
      await user.type(screen.getByRole("combobox"), typed)
      expect(
        options().some((option) => option?.startsWith(name)),
        `${typed}: ${options().join(", ")}`,
      ).toBe(true)
    }
    for (const [typed, name] of [
      ["go to chapter", "Go to Chapter…"],
      ["jump to section", "Jump to Section or Step…"],
      ["download logs (raw)", "Download All Logs (Text)"],
      ["raw", "Download All Logs (Text)"],
      ["download logs (json)", "Download All Logs (JSON)"],
      ["forget trust in this runbook and its saved sessions", "Stop Trusting This Runbook"],
      ["forget", "Stop Trusting This Runbook"],
      ["runbooks v0.31.0", "Copy Version (v0.31.0)"],
      ["open documentation", "Documentation"],
      ["learn more", "Documentation"],
      ["learn", "Documentation"],
      ["report an issue", "Report an Issue"],
      ["report issue", "Report an Issue"],
      ["rename session", "Rename Session"],
      ["reset session", "Start New Session"],
      ["reset", "Start New Session"],
      ["show generated files", "Show Files"],
      ["generated", "Show Files"],
      ["find in page", "Find in Runbook…"],
    ] as const)
      await finds(typed, name)
    act(() => commands.publish("files", files(true)))
    await finds("hide generated files", "Hide Files")
  })
})

describe("the palette's commands with no runbook open", () => {
  it("are Open Runbook…, Open from URL…, Switch Session…, the theme, instruction mode, auto-accept, the choice for a file the person changed, the runbooks command and help, by group, and none that needs a runbook", async () => {
    const user = userEvent.setup()
    await windowOver(welcomeMain())
    await user.keyboard("{Control>}k{/Control}")
    expect(groups()).toEqual(["Runbook", "Preferences", "Command line", "Help"])
    expect(options()).toEqual([
      "Open Runbook…Ctrl+O",
      "Open from URL…Ctrl+Shift+O",
      "Switch Session…",
      "Theme: Light",
      "Theme: Dark",
      "Theme: System",
      "Turn on Instruction mode",
      "Turn on Auto-accept",
      "For a file you changed: Always use the template's",
      "For a file you changed: Always use mine",
      "For a file you changed: Ask me",
      "Zoom InCtrl++",
      "Zoom OutCtrl+-",
      "Actual SizeCtrl+0",
      "Install 'runbooks' Command in PATH",
      "Uninstall 'runbooks' Command from PATH…",
      "Documentation",
      "Report an Issue",
    ])
    expect(
      within(screen.getByRole("dialog", { name: "Command Palette" }))
        .queryAllByRole("option")
        .filter((option) => option.getAttribute("aria-disabled") === "true")
        .map((option) => option.textContent),
    ).toEqual([
      "Turn on Instruction mode",
      "Turn on Auto-accept",
      "For a file you changed: Always use the template's",
      "For a file you changed: Always use mine",
      "For a file you changed: Ask me",
    ])
    expect(screen.getByRole("combobox").getAttribute("placeholder")).toBe("Type a command")

    await user.keyboard("qqqq")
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
    await act(() => Bun.sleep(100))
    await waitFor(() =>
      expect(changes(main)).toEqual([
        { changes: { theme: "light" } },
        { changes: { instructionMode: false } },
      ]),
    )
  })

  it("turn auto-accept off and on, and pick the choice for a file the person changed, through the engine, marking the choice in force", async () => {
    const user = userEvent.setup()
    const main = welcomeMain()
    await windowOver(main)
    await streamSettings(main)
    await user.keyboard("{Control>}k{/Control}")
    expect(options()).toContain("Turn off Auto-accept")
    expect(rowsOf("Preferences").filter((row) => row?.startsWith("For a file"))).toEqual([
      "For a file you changed: Always use the template'scurrent",
      "For a file you changed: Always use mine",
      "For a file you changed: Ask me",
    ])

    await user.keyboard("auto-accept{Enter}")
    await waitFor(() => expect(changes(main)).toEqual([{ changes: { autoAccept: false } }]))

    await user.keyboard("{Control>}k{/Control}")
    await user.keyboard("ask me{Enter}")
    await act(() => Bun.sleep(100))
    await waitFor(() =>
      expect(changes(main)).toEqual([
        { changes: { autoAccept: false } },
        { changes: { editedFiles: "ask" } },
      ]),
    )

    await streamSettings(main, { autoAccept: false, editedFiles: "mine" })
    await user.keyboard("{Control>}k{/Control}")
    expect(options()).toContain("Turn on Auto-accept")
    expect(options()).toContain("For a file you changed: Always use minecurrent")
  })

  it("log why a settings change failed", async () => {
    const user = userEvent.setup()
    const main = fakeMain((tag) => {
      if (tag === "ListSessions") return []
      if (tag === "ListSavedSessions") return { sessions: [], more: false }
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
        after: "in runbook",
        run: (text) => found.push(text),
      },
    ]
    await windowOver(welcomeMain(), [...COMMAND_SOURCES, find])
    await user.keyboard("{Control>}k{/Control}")
    expect(options()).not.toContain('Find "" in runbook')

    await user.keyboard("  theme ")
    expect(options().at(-1)).toBe('Find "theme" in runbook')
    expect(options()[0]).toMatch(/^Theme: /)
    await user.keyboard("zzzz")
    expect(options()).toEqual(['Find "theme zzzz" in runbook'])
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
      pages: {
        noun: "part",
        names: ["One", "Two"],
        current: 0,
        shown: 0,
        indices: [0, 1],
        goTo: () => {},
      },
      showHidden: () => false,
    }
    const places = placesNamed("Intro")
    const ids = commands
      .commands({ ...commands.now(), navigation, places })
      .map((command) => command.id)
    expect(ids).toContain("commandPalette")
    expect(ids).toContain("goToPage")
    expect(ids).toContain("jumpToSection")
    expect(new Set(ids).size).toBe(ids.length)
  })

  it("write each character a reader doesn't see in a page's or a section's name as its code point, and tell sections that read alike once marked apart, each choice by a key of its own", () => {
    const commands = makeWindowCommands(engineOf(welcomeMain()))
    const navigation: Navigation = {
      pages: {
        noun: "chapter",
        names: ["One\u2066", "Two\u200B\u200B"],
        current: 0,
        shown: 0,
        indices: [0, 1],
        goTo: () => {},
      },
      showHidden: () => false,
    }
    const places = placesNamed("In\u202Etro", "Intro", "Setup\u200B", "Setup\u200B", "Setup\u200C")
    const listed = commands.commands({ ...commands.now(), navigation, places })
    const labels = (id: string) => {
      const found = listed.find((command) => command.id === id)
      if (found?._tag !== "Choices") throw new Error(`${id} isn't listed`)
      return found.choices.map((choice) => choice.label)
    }
    const lists = listed.filter(
      (command) => command.id === "goToPage" || command.id === "jumpToSection",
    )
    expect(lists).toHaveLength(2)
    for (const list of lists) {
      const choiceKeys = list._tag === "Choices" ? list.choices.map((choice) => choice.key) : []
      expect(choiceKeys.length).toBeGreaterThan(1)
      expect(new Set(choiceKeys).size).toBe(choiceKeys.length)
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

  it("go to a page and jump to a section once they bring the runbook into view", () => {
    const commands = makeWindowCommands(engineOf(welcomeMain()))
    const calls: string[] = []
    const navigation: Navigation = {
      pages: {
        noun: "chapter",
        names: ["One", "Two"],
        current: 0,
        shown: 0,
        indices: [0, 1],
        goTo: (page) => calls.push(`go to ${page}`),
      },
      showHidden: (target) => {
        calls.push(`show ${typeof target === "string" ? target : ""}`)
        return false
      },
    }
    const files: GeneratedFilesShown = {
      shown: true,
      press: () => calls.push("press"),
      badge: undefined,
      revealRunbook: () => calls.push("reveal"),
    }
    const runChoices = (published: Partial<Pick<CommandWindow, "files">>) => {
      const places = placesNamed("Intro")
      const listed = commands.commands({ ...commands.now(), navigation, places, ...published })
      const choices = (id: string) => {
        const found = listed.find((command) => command.id === id)
        if (found?._tag !== "Choices") throw new Error(`${id} isn't listed`)
        return found.choices
      }
      choices("goToPage")[1]?.run()
      choices("jumpToSection")[0]?.run()
    }
    runChoices({ files })
    expect(calls).toEqual(["reveal", "go to 1", "reveal", "show runbook-section-0"])
    calls.length = 0
    runChoices({})
    expect(calls).toEqual(["go to 1", "show runbook-section-0"])
  })
})

describe("the window commands main sends", () => {
  it("have an action for each id the protocol lists, once a runbook is open and the page has added its dialog's", () => {
    const commands = makeWindowCommands(engineOf(welcomeMain()), [
      ...COMMAND_SOURCES,
      customCaCommands(makeDialogOpener()),
    ])
    commands.publish("navigation", {
      pages: undefined,
      showHidden: () => false,
    })
    // The app asks for the launch notice on this one, which is no command of the palette's.
    expect(WINDOW_COMMANDS.filter((id) => id !== "launchNotice" && !commands.run(id))).toEqual([])
  })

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

  it("open no find bar on Edit > Find…, Find Next or Find Previous with no runbook open", async () => {
    const main = welcomeMain()
    await windowOver(main)
    for (const command of ["find", "findNext", "findPrevious"] as const) await send(main, command)
    await send(main, "commandPalette")
    await waitFor(() =>
      expect(screen.getByRole("dialog", { name: "Command Palette" })).toBeDefined(),
    )
    expect(globalThis.document.querySelector('[role="search"]')).toBeNull()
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

  it("changes the theme, instruction mode, auto-accept and the choice for a file the person changed through the engine, marking the ones in force once the settings are read, with auto-accept and Always use the template's the defaults", async () => {
    const user = userEvent.setup()
    const main = welcomeMain()
    await windowOver(main)
    await user.click(screen.getByRole("button", { name: "Menu" }))
    const checked = () =>
      [...screen.getAllByRole("menuitemradio"), ...screen.getAllByRole("menuitemcheckbox")].map(
        (item) => [
          item.textContent,
          item.getAttribute("aria-checked"),
          item.getAttribute("aria-disabled") === "true",
        ],
      )
    expect(checked()).toEqual([
      ["Always use the template'sdefault", "false", true],
      ["Always use mine", "false", true],
      ["Ask me", "false", true],
      ["Light", "false", false],
      ["Dark", "false", false],
      ["System", "false", false],
      ["Auto-accept", "false", true],
      ["Instruction mode", "false", true],
    ])
    await user.keyboard("{Escape}")

    await streamSettings(main)
    await user.click(screen.getByRole("button", { name: "Menu" }))
    expect(checked()).toEqual([
      ["Always use the template'sdefault", "true", false],
      ["Always use mine", "false", false],
      ["Ask me", "false", false],
      ["Light", "false", false],
      ["Dark", "false", false],
      ["System", "true", false],
      ["Auto-accept", "true", false],
      ["Instruction mode", "false", false],
    ])
    await user.click(screen.getByRole("menuitemradio", { name: "Dark" }))
    await user.click(screen.getByRole("button", { name: "Menu" }))
    await user.click(screen.getByRole("menuitemcheckbox", { name: "Instruction mode" }))
    await user.click(screen.getByRole("button", { name: "Menu" }))
    await user.click(screen.getByRole("menuitemcheckbox", { name: "Auto-accept" }))
    await user.click(screen.getByRole("button", { name: "Menu" }))
    await user.click(screen.getByRole("menuitemradio", { name: "Ask me" }))
    await waitFor(() =>
      expect(changes(main)).toEqual([
        { changes: { theme: "dark" } },
        { changes: { instructionMode: true } },
        { changes: { autoAccept: false } },
        { changes: { editedFiles: "ask" } },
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
    const fake: CommandSource = () => [
      action("switchSession", "Runbook", "Session"),
      action("customCa", "Runbook", "Preferences"),
      action("downloadLogsRaw", "Help", "Logs"),
      action("openFromUrl", "Runbook", undefined),
    ]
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
      "separator",
      "switchSession…",
      "separator",
      "separator",
      "customCa…",
      "separator",
      "downloadLogsRaw…",
    ])
    await user.click(screen.getByRole("menuitem", { name: "switchSession…" }))
    await waitFor(() => expect(ran).toEqual(["switchSession with the menu closed"]))
  })
})

type TreeNode = DocumentView["tree"]
const settled = (millis = 30) =>
  act(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, millis)
      }),
  )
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

function runbookIn(commands: WindowCommands, document: DocumentView = DOCUMENT) {
  const live = makeLiveStore()
  live.set({ blocks: new Map(), document })
  const following = fakeFollowing({ live })
  const session = Schema.decodeUnknownSync(SessionSummary)({
    session: "00000000-0000-7000-8000-000000000001",
    name: "demo",
    path: "/work/demo/runbook.mdx",
    blocks: 2,
    openedBy: "person",
  })
  const rendered = render(
    <WindowCommandsContext value={commands}>
      <FollowingContext value={following}>
        <ViewsContext value={{ Part: PartView, Note: PartView }}>
          <Runbook session={session} document={document} />
        </ViewsContext>
      </FollowingContext>
      <CommandPalette commands={commands} />
    </WindowCommandsContext>,
  )
  return { ...rendered, live }
}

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

/** jsdom has no checkVisibility and no layout: this answers as Chromium does for <details> and hidden. */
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

const noteAt = (index: number) => ({
  _tag: "Configured",
  index,
  tag: "Note",
  block: "Note",
  class: "display",
  span: SPAN,
  step: false,
  effects: [],
  props: {},
})
const PARTED = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"2".repeat(64)}`,
  tree: {
    type: "root",
    children: [
      heading(2, "Before"),
      { type: "block", index: 0, children: [heading(2, "In the note")] },
    ],
  },
  blocks: [noteAt(0)],
  warnings: [],
})

const STEPPED = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"5".repeat(64)}`,
  tree: {
    type: "root",
    children: [
      { type: "block", index: 0, children: [heading(2, "Name it")] },
      { type: "block", index: 1, children: [{ type: "block", index: 2, children: [] }] },
    ],
  },
  blocks: [
    part(0, "One"),
    part(1, "Two"),
    { ...noteAt(2), id: "smoke", class: "task", step: true, title: "Run the smoke test" },
  ],
  warnings: [],
})

const shownPages = () =>
  [...globalThis.document.querySelectorAll("[data-runbook-page]")].map(
    (each) => !each.hasAttribute("hidden"),
  )

const dialogContent = () => globalThis.document.querySelector('[data-slot="dialog-content"]')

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

/** jsdom never starts the close animation Radix's Presence waits on: this fakes the computed animation. */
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

const chapter = (index: number, title: string) => ({
  ...part(index, title),
  page: { noun: "chapter" },
})
const chaptersTitled = (title: string) => ({
  hash: `sha256:${"2".repeat(64)}`,
  tree: {
    type: "root",
    children: [
      heading(1, title),
      { type: "block", index: 0, children: [heading(2, "Name the app")] },
      { type: "block", index: 1, children: [heading(2, "Deploy the app")] },
      { type: "block", index: 2, children: [heading(2, "Check the deployment")] },
    ],
  },
  blocks: [chapter(0, "Set up"), chapter(1, "Deploy"), chapter(2, "Verify")],
  warnings: [],
})

const chaptersWindow = async (title?: string) => (await chaptersCommanded(title)).main

async function chaptersCommanded(title = "Chapters") {
  const session = {
    session: "00000000-0000-7000-8000-000000000001",
    name: "chapters",
    path: "/work/chapters/runbook.mdx",
    blocks: 3,
    openedBy: "person",
  }
  const main = fakeMain((tag) => {
    if (tag === "ListSessions") return [session]
    if (tag === "GetDocument") return chaptersTitled(title)
    if (tag === "GetSettings") return VIEW
    return undefined
  })
  const engine = engineOf(main)
  const commands = makeWindowCommands(engine)
  render(
    <ViewsContext value={{ Part: PartView }}>
      <App engine={engine} commands={commands} version="0.31.0" />
    </ViewsContext>,
  )
  await screen.findByRole("heading", { name: "Name the app" })
  return { main, commands }
}

const findBox = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Find in runbook" })
const findStatus = () => screen.getByTestId("find-status").textContent

describe("the palette in the window, over a runbook in chapters", () => {
  it("starts afresh when opened again while it is closing, Go to Chapter… among its commands", async () => {
    const user = userEvent.setup()
    await chaptersWindow()
    await closingAnimated(async () => {
      await user.keyboard("{Control>}k{/Control}")
      await focused()
      expect(rowsOf("Navigate").slice(0, 2)).toEqual([
        "Go to Chapter…3 chapters",
        "Jump to Section or Step…3 sections",
      ])
      await user.keyboard("jump{Enter}")
      expect(options()).toEqual([
        "Name the appSet up",
        "Deploy the appDeploy",
        "Check the deploymentVerify",
      ])

      await user.keyboard("{Escape}")
      expect(dialogContent()?.getAttribute("data-state")).toBe("closed")
      await user.keyboard("{Control>}k{/Control}")
      await focused()
      expect(dialogContent()?.getAttribute("data-state")).toBe("open")
      expect(screen.getByRole("combobox").getAttribute("placeholder")).not.toBe(
        "Jump to Section or Step…",
      )
      expect(rowsOf("Navigate").slice(0, 2)).toEqual([
        "Go to Chapter…3 chapters",
        "Jump to Section or Step…3 sections",
      ])
    })
  })
  it("opens find in runbook's bar with the focus on Find in Runbook…, and finds the typed text on the last row", async () => {
    const user = userEvent.setup()
    await chaptersWindow()
    screen.getByRole("button", { name: "Menu" }).focus()
    await closingAnimated(async () => {
      await user.keyboard("{Control>}k{/Control}")
      await focused()
      expect(options()).toContain("Find in Runbook…Ctrl+F")
      await user.keyboard("find")
      expect(highlighted()).toEqual(["Find in Runbook…Ctrl+F"])
      await user.keyboard("{Enter}")
      await fadeOut()
      await waitFor(() => expect(globalThis.document.activeElement).toBe(findBox()))
      await user.keyboard("name the app")
      expect(findBox().value).toBe("name the app")
      await waitFor(() => expect(findStatus()).toBe("1 of 1 · Set up"))

      await user.keyboard("{Control>}k{/Control}")
      await focused()
      await user.keyboard("chapters")
      expect(options().at(-1)).toBe('Find "chapters" in runbook')
      await user.keyboard("{End}{Enter}")
      await fadeOut()
      await waitFor(() => expect(globalThis.document.activeElement).toBe(findBox()))
      expect(findBox().value).toBe("chapters")
      await waitFor(() => expect(findStatus()).toBe("1 of 1"))

      expect(shownPages()).toEqual([true, false, false])
      await user.keyboard("{Control>}k{/Control}")
      await focused()
      await user.keyboard("check the deployment{End}{Enter}")
      await fadeOut()
      await waitFor(() => expect(shownPages()).toEqual([false, false, true]))
      await waitFor(() => expect(findStatus()).toBe("1 of 1 · Verify"))
    })
  })

  it("leaves its rows, title and description out of find in page", async () => {
    const user = userEvent.setup()
    await chaptersWindow()
    await user.keyboard("{Control>}k{/Control}")
    await focused()
    expect(options()).toContain("Jump to Section or Step…3 sections")
    expect(findTextRanges(globalThis.document.body, "Jump to Section")).toEqual([])
    expect(findTextRanges(globalThis.document.body, "Find in Runbook")).toEqual([])
    expect(palette()?.getAttribute("aria-describedby")).not.toBeNull()
    expect(findTextRanges(globalThis.document.body, "Command Palette").length).toBe(0)
    expect(findTextRanges(globalThis.document.body, "Search for a command").length).toBe(0)
  })
})

describe("the palette's runbook and session commands", () => {
  const appCommands = (main: FakeMain) =>
    main.asked.filter(({ tag }) => tag === "SendAppCommand").map(({ payload }) => payload)

  it("has no Find on the start screen: not in the palette, not for the text typed, and Ctrl+F and Ctrl+G do nothing", async () => {
    const user = userEvent.setup()
    await windowOver(welcomeMain())
    await user.keyboard("{Control>}f{/Control}{Control>}g{/Control}")
    expect(globalThis.document.querySelector('[role="search"]')).toBeNull()
    await user.keyboard("{Control>}k{/Control}")
    await focused()
    await user.keyboard("find")
    expect(options().filter((option) => option?.startsWith("Find "))).toEqual([])
  })

  it("lists, over a runbook, Reload, the session's commands and Close Runbook, and only those about the session for session", async () => {
    const user = userEvent.setup()
    await chaptersWindow()
    await user.keyboard("{Control>}k{/Control}")
    await focused()
    expect(rowsOf("Runbook")).toEqual([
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
    await user.keyboard("session")
    expect([...rowsOf("Runbook")].sort()).toEqual([
      "Copy Session Folder Path",
      "Copy Session Name",
      "Open Session Folder",
      "Rename Session",
      "Start New Session",
      "Switch Session…",
    ])
    await user.clear(screen.getByRole("combobox"))
    await user.keyboard("reset")
    expect(rowsOf("Runbook")).toEqual(["Start New Session"])
  })

  it.each(["reload", "refresh"])(
    "asks main to reload once for %s and Enter, though Enter is held",
    async (typed) => {
      const user = userEvent.setup()
      const main = await chaptersWindow()
      await user.keyboard("{Control>}k{/Control}")
      await focused()
      await user.keyboard(`${typed}{Enter>}`)
      await waitFor(() => expect(appCommands(main)).toEqual([{ command: "reloadRunbook" }]))
      expect(
        fireEvent.keyDown(globalThis.document.activeElement!, { key: "Enter", repeat: true }),
      ).toBe(false)
      expect(appCommands(main)).toEqual([{ command: "reloadRunbook" }])
    },
  )

  it("leaves the keyboard in the session's name field on Rename Session, where the held Enter does nothing", async () => {
    const user = userEvent.setup()
    await chaptersWindow()
    await closingAnimated(async () => {
      await user.keyboard("{Control>}k{/Control}")
      await focused()
      await user.keyboard("rename{Enter>}")
      expect(screen.queryByRole("textbox", { name: "Session name" })).toBeNull()
      await fadeOut()
      const field = await screen.findByRole("textbox", { name: "Session name" })
      expect(globalThis.document.activeElement === field).toBe(true)
      expect(fireEvent.keyDown(field, { key: "Enter", repeat: true })).toBe(false)
    })
  })
})

describe("the palette opened over what closes", () => {
  const over = async (user: ReturnType<typeof userEvent.setup>, gone: () => Element | null) => {
    await user.keyboard("{Control>}k{/Control}")
    await focused()
    await waitFor(() => expect(gone()).toBeNull())
    await user.keyboard("{Escape}")
    await waitFor(() => expect(palette()).toBeNull())
  }
  const menu = () => screen.queryByRole("menu")
  const sessionButton = () => screen.getByRole("button", { name: "Session chapters" })

  const panel = () => screen.queryByRole("navigation", { name: "Contents" })

  it.each([
    ["the session menu", () => sessionButton(), menu],
    ["the Menu", () => screen.getByRole("button", { name: "Menu" }), menu],
    ["Contents", () => screen.getByRole("button", { name: "Contents" }), panel],
  ])("gives the focus back to the button of %s", async (_, button, opened) => {
    // Under 1250 px the contents panel lies over the page.
    Reflect.set(window, "matchMedia", () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }))
    onTestFinished(() => void Reflect.deleteProperty(window, "matchMedia"))
    const user = userEvent.setup()
    await chaptersWindow()
    await user.click(button())
    await waitFor(() => expect(opened()?.contains(globalThis.document.activeElement)).toBe(true))
    await over(user, opened)
    await waitFor(() => expect(globalThis.document.activeElement).toBe(button()))
  })

  it("gives the focus back to the session's button from the field that renames the session", async () => {
    const user = userEvent.setup()
    await chaptersWindow()
    await user.click(sessionButton())
    await user.click(await screen.findByRole("menuitem", { name: "Rename Session" }))
    const field = () => screen.queryByRole("textbox", { name: "Session name" })
    await waitFor(() => expect(globalThis.document.activeElement).toBe(field()))
    await over(user, field)
    await waitFor(() => expect(globalThis.document.activeElement).toBe(sessionButton()))
  })

  it("gives the session's button the focus from the Sessions dialog too, chosen in the menu bar", async () => {
    const user = userEvent.setup()
    const { commands } = await chaptersCommanded()
    await user.click(sessionButton())
    await waitFor(() => expect(menu()?.contains(globalThis.document.activeElement)).toBe(true))
    act(() => commands.sessions.switchSession())
    const dialog = () => screen.queryByRole("dialog", { name: "Sessions" })
    await waitFor(() => expect(dialog()?.contains(globalThis.document.activeElement)).toBe(true))
    await waitFor(() => expect(menu()).toBeNull())
    await user.keyboard("{Escape}")
    await waitFor(() => expect(dialog()).toBeNull())
    await waitFor(() => expect(globalThis.document.activeElement).toBe(sessionButton()))
  })
})

describe("what takes the focus from the open palette", () => {
  it("keeps it in Find, which then gives it back to what had it before the palette", async () => {
    const user = userEvent.setup()
    await chaptersWindow()
    const button = screen.getByRole("button", { name: "Session chapters" })
    act(() => button.focus())
    await user.keyboard("{Control>}k{/Control}")
    await focused()
    await user.keyboard("{Control>}f{/Control}")
    await waitFor(() => expect(palette()).toBeNull())
    await settled()
    await user.keyboard("nowhere")
    expect(findBox().value).toBe("nowhere")
    await user.keyboard("{Escape}")
    expect(screen.queryByRole("search")).toBeNull()
    expect(globalThis.document.activeElement).toBe(button)
  })

  it.each([
    [
      "Rename Session",
      (commands: WindowCommands) => commands.sessions.renameSession(),
      () => screen.queryByRole("textbox", { name: "Session name" }),
    ],
    [
      "Preferences…",
      (commands: WindowCommands) => commands.run("preferences"),
      () => screen.queryByRole("menu", { name: "Menu" }),
    ],
  ] as const)("keeps it in what %s in the menu bar opens", async (_, run, opens) => {
    const user = userEvent.setup()
    const { commands } = await chaptersCommanded()
    await user.keyboard("{Control>}k{/Control}")
    await focused()
    act(() => {
      run(commands)
    })
    await waitFor(() => expect(palette()).toBeNull())
    await settled()
    expect(opens()?.contains(globalThis.document.activeElement)).toBe(true)
  })
})

describe("the palette's places in a runbook", () => {
  it("lists the parts, and every part's sections, and jumps to the one chosen", async () => {
    const user = userEvent.setup()
    const commands = makeWindowCommands(engineOf(welcomeMain()))
    runbookIn(commands)
    await openBy(commands)
    expect(groups()).toEqual(["Runbook", "Navigate", "Preferences", "Command line", "Help"])
    expect(rowsOf("Navigate").slice(0, 2)).toEqual([
      "Go to Part…2 parts",
      "Jump to Section or Step…4 sections",
    ])

    await user.keyboard("jump{Enter}")
    expect(screen.getByRole("combobox").getAttribute("placeholder")).toBe(
      "Jump to Section or Step…",
    )
    expect(groups()).toEqual(["Sections and steps"])
    expect(options()).toEqual(["DeployOne", "Deploy(2)One", "VerifyTwo", "End"])
    expect(
      screen.getAllByRole("option").map((option) => option.getAttribute("aria-label")),
    ).toEqual(["Deploy, One", "Deploy (2), One", "Verify, Two", "End"])
    expect(keys()).toBe("↑↓Navigate↵Jump⌫BackEscClose")

    const ids = await scrolled(async () => {
      await user.keyboard("deploy{ArrowDown}{Enter}")
      await waitFor(() => expect(palette()).toBeNull())
    })
    expect(ids).toEqual(["runbook-section-2"])
    expect(globalThis.document.getElementById("runbook-section-2")?.textContent).toBe("Deploy")
  })

  it("lists a section and a chapter among the commands once something is typed, and goes back from a list on Backspace", async () => {
    const user = userEvent.setup()
    const commands = makeWindowCommands(engineOf(welcomeMain()))
    runbookIn(commands)
    await openBy(commands)
    expect(options()).not.toContain("End")

    await user.keyboard("end")
    expect(options()[0]).toBe("End")
    expect(groups()).toContain("In this runbook")
    await user.clear(screen.getByRole("combobox"))
    await user.keyboard("part")
    expect(rowsOf("In this runbook")).toEqual(["OnePart 1", "TwoPart 2"])

    await user.clear(screen.getByRole("combobox"))
    await user.keyboard("jump{Enter}x")
    expect(screen.getByText("No matching sections or steps.")).toBeDefined()
    await user.keyboard("{Backspace}")
    expect(screen.getByRole("combobox").getAttribute("placeholder")).toBe(
      "Jump to Section or Step…",
    )
    await user.keyboard("{Backspace}")
    expect(screen.getByRole("combobox").getAttribute("placeholder")).toBe(
      "Type a command, chapter, section or step",
    )
    const ids = await scrolled(async () => {
      await user.keyboard("end{Enter}")
      await waitFor(() => expect(palette()).toBeNull())
    })
    expect(ids).toEqual(["runbook-section-4"])
  })

  it("highlights the first command back from a list on Backspace, which the field names and Enter runs", async () => {
    const user = userEvent.setup()
    const main = await chaptersWindow()
    await user.keyboard("{Control>}k{/Control}")
    await focused()
    await user.keyboard("go to chapter{Enter}")
    const field = screen.getByRole("combobox")
    expect(field.getAttribute("placeholder")).toBe("Go to Chapter…")
    await user.keyboard("{Backspace}")
    expect(field.getAttribute("placeholder")).toBe("Type a command, chapter, section or step")
    await waitFor(() => expect(highlighted()).toEqual(["Open Runbook…Ctrl+O"]))
    expect(fieldNames()).toBe("Open Runbook…Ctrl+O")
    await user.keyboard("{Enter}")
    await waitFor(() => expect(palette()).toBeNull())
    expect(
      main.asked.filter(({ tag }) => tag === "SendAppCommand").map(({ payload }) => payload),
    ).toEqual([{ command: "openRunbook" }])
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("goes to the part chosen, marking the one shown, and keeps every part's sections listed", async () => {
    const user = userEvent.setup()
    const commands = makeWindowCommands(engineOf(welcomeMain()))
    runbookIn(commands)
    expect(shownPages()).toEqual([true, false])
    await openBy(commands)
    await user.keyboard("go to part{Enter}")
    expect(screen.getByRole("combobox").getAttribute("placeholder")).toBe("Go to Part…")
    expect(options()).toEqual(["1. Onecurrent", "2. Two"])
    await user.keyboard("two{Enter}")
    await waitFor(() => expect(shownPages()).toEqual([false, true]))

    await openBy(commands)
    await user.keyboard("jump{Enter}")
    expect(options()).toEqual(["DeployOne", "Deploy(2)One", "VerifyTwo", "End"])
    const ids = await scrolled(async () => {
      await user.keyboard("verify{Enter}")
      await waitFor(() => expect(palette()).toBeNull())
    })
    expect(ids).toEqual(["runbook-section-3"])
  })

  it("lists a heading in a closed <details>, opens it, and gives the heading the focus though Enter is held", async () => {
    const user = userEvent.setup()
    const commands = makeWindowCommands(engineOf(welcomeMain()))
    runbookIn(commands, FOLDED)
    await drawnAsChromium(async () => {
      await openBy(commands)
      expect(rowsOf("Navigate")[0]).toBe("Jump to Section or Step…2 sections")
      await user.keyboard("jump{Enter}")
      expect(options()).toEqual(["Hidden step", "Shown step"])
      await user.keyboard("hidden{Enter>}")
      await waitFor(() => expect(palette()).toBeNull())
      const landed = screen.getByRole("heading", { name: "Hidden step" })
      await waitFor(() => expect(globalThis.document.activeElement).toBe(landed))
      expect(globalThis.document.querySelector("details")?.open).toBe(true)
      expect(fireEvent.keyDown(landed, { key: "Enter", repeat: true })).toBe(false)
      await user.keyboard("{/Enter}")
    })
  })

  it.each([
    ["a step in another part", "smoke", "Run the smoke test", [false, true]],
    ["a heading of the part shown", "name it", "Name it", [true, false]],
  ])(
    "goes from the Menu button's place to %s, which keeps the focus",
    async (_, typed, name, pages) => {
      const user = userEvent.setup()
      const commands = makeWindowCommands(engineOf(welcomeMain()))
      runbookIn(commands, STEPPED)
      const menu = globalThis.document.body.appendChild(globalThis.document.createElement("button"))
      onTestFinished(() => menu.remove())
      const target = () =>
        typed === "smoke"
          ? globalThis.document.getElementById("runbook-block-smoke")
          : screen.getByRole("heading", { name: "Name it" })
      await drawnAsChromium(() =>
        closingAnimated(async () => {
          menu.focus()
          await openBy(commands)
          await user.keyboard(typed)
          expect(highlighted()[0]).toStartWith(name)
          expect(options().filter((option) => option?.startsWith(name))).toHaveLength(1)
          await user.keyboard("{Enter}")
          await fadeOut()
          await waitFor(() => expect(globalThis.document.activeElement).toBe(target()))
          await settled()
          expect(globalThis.document.activeElement === target()).toBe(true)
          expect(shownPages()).toEqual(pages)
        }),
      )
    },
  )

  it("lists a heading of a part only while the part shows, or in instruction mode", async () => {
    const user = userEvent.setup()
    const commands = makeWindowCommands(engineOf(welcomeMain()))
    const { live } = runbookIn(commands, PARTED)
    const listed = async () => {
      await openBy(commands)
      await user.keyboard("jump{Enter}")
      const rows = options()
      await user.keyboard("{Escape}")
      await waitFor(() => expect(palette()).toBeNull())
      return rows
    }
    const show = (next: Partial<Live>) => act(() => live.set({ ...live.get(), ...next }))
    const hidden = new Map([[0, { index: 0, hidden: true as const }]])

    show({ shown: hidden })
    expect(await listed()).toEqual(["Before"])
    show({ shown: new Map() })
    expect(await listed()).toEqual(["Before", "In the note"])
    show({ shown: hidden, instructionMode: true })
    expect(await listed()).toEqual(["Before", "In the note"])
  })

  it("leaves the runbook's places when it closes", () => {
    const commands = makeWindowCommands(engineOf(welcomeMain()))
    const { unmount } = runbookIn(commands)
    expect(commands.published.get().allRows?.()).toHaveLength(6)
    unmount()
    expect(commands.published.get().navigation).toBeUndefined()
    expect(commands.published.get().allRows).toBeUndefined()
  })
})

type AllRows = ReadonlyArray<ContentsRow>

const sectionRow = (at: number, words: string): ContentsRow => {
  const id = `runbook-section-${at}`
  return {
    kind: "section",
    key: id,
    section: { id, level: 2, text: words },
    deep: false,
    outside: false,
  }
}
const chapterRow = (page: number, name: string): ContentsRow => ({
  kind: "chapter",
  key: `chapter-${page}`,
  page,
  noun: "chapter",
  name,
  done: 0,
  total: 0,
  failed: 0,
  cantRun: 0,
  current: page === 0,
})
const stepRow = (index: number, name: string, sign: Sign = "notDone"): ContentsRow => ({
  kind: "step",
  key: `step-${index}`,
  index,
  name,
  sign,
  why: undefined,
  next: false,
  outside: false,
  heading: undefined,
})
const PLACED: Navigation = { pages: undefined, showHidden: () => false }

/** The window with these rows published as an open runbook's. */
async function windowListing(rows: AllRows) {
  const commands = await windowOver(welcomeMain())
  const asked = { times: 0 }
  const publish = (next: AllRows) =>
    act(() => {
      commands.publish("navigation", PLACED)
      commands.publish("allRows", () => {
        asked.times += 1
        return next
      })
    })
  publish(rows)
  return { commands, publish, asked }
}

const inRunbook = () => rowsOf("In this runbook")
const jumpCommand = () => screen.queryByRole("option", { name: /^Jump to Section or Step…/ })
const optionNamed = (label: string) => screen.getByRole("option", { name: label })

describe("the runbook's rows for what is typed", () => {
  it("stand after the commands that match as well, over the find row under Search", async () => {
    const user = userEvent.setup()
    const { commands } = await windowListing([sectionRow(0, "Switch Session…")])
    await openBy(commands)
    await user.keyboard("switch session")
    expect(groups()).toEqual(["Runbook", "In this runbook", "Search"])
    expect(rowsOf("Search")).toEqual(['Find "switch session" in runbook'])
  })

  it("stand after a command of the same name that has search words", async () => {
    const user = userEvent.setup()
    const { commands } = await windowListing([sectionRow(0, "Documentation")])
    await openBy(commands)
    for (const typed of ["documentation", "doc"]) {
      await user.clear(screen.getByRole("combobox"))
      await user.keyboard(typed)
      expect(groups().slice(0, 2)).toEqual(["Help", "In this runbook"])
      expect(highlighted()).toEqual(["Documentation"])
    }
  })

  it("are at most 50, while the list of them has every one", async () => {
    const user = userEvent.setup()
    const rows = Array.from({ length: 60 }, (_, at) => sectionRow(at, `Part ${at + 1}`))
    const { commands } = await windowListing(rows)
    await openBy(commands)
    expect(jumpCommand()?.textContent).toBe("Jump to Section or Step…60 sections")
    await user.keyboard("part")
    expect(inRunbook()).toHaveLength(50)
    await user.clear(screen.getByRole("combobox"))
    await user.keyboard("jump{Enter}")
    expect(options()).toHaveLength(60)
  })

  it.each([
    [[sectionRow(0, "A")], "1 section"],
    [[stepRow(0, "A")], "1 step"],
    [[stepRow(0, "A"), stepRow(1, "B")], "2 steps"],
    [[chapterRow(0, "C"), stepRow(0, "A"), sectionRow(1, "B")], "2 sections and steps"],
  ])("are counted at the command, without the chapters: %#", async (rows, count) => {
    const { commands } = await windowListing(rows)
    await openBy(commands)
    expect(jumpCommand()?.textContent).toBe(`Jump to Section or Step…${count}`)
  })

  it("have no list where there is no section or step", async () => {
    const { commands } = await windowListing([chapterRow(0, "One"), chapterRow(1, "Two")])
    await openBy(commands)
    expect(jumpCommand()).toBeNull()
  })

  it("find a chapter by its number, and nothing by the chapter's title at the right", async () => {
    const user = userEvent.setup()
    const { commands } = await windowListing([
      chapterRow(0, "Set up"),
      chapterRow(1, "Production"),
      stepRow(0, "Run it"),
    ])
    await openBy(commands)
    await user.keyboard("chapter 2")
    expect(inRunbook()).toEqual(["ProductionChapter 2"])
    await user.clear(screen.getByRole("combobox"))
    await user.keyboard("production")
    expect(inRunbook()).toEqual(["ProductionChapter 2"])
  })

  it("keep the highlight on a step whose state changes, and give it to the first row once it goes", async () => {
    const user = userEvent.setup()
    const first = sectionRow(0, "Deploy")
    const { commands, publish } = await windowListing([first, stepRow(0, "Deploy every service")])
    await openBy(commands)
    await user.keyboard("deploy{ArrowDown}")
    const before = highlighted()
    expect(optionNamed("Deploy every service, not done").getAttribute("aria-selected")).toBe("true")
    publish([first, stepRow(0, "Deploy every service", "done")])
    expect(optionNamed("Deploy every service, done").getAttribute("aria-selected")).toBe("true")
    expect(highlighted()).toEqual(before)
    publish([first])
    await waitFor(() => expect(highlighted()).toEqual(["Deploy"]))
    expect(fieldNames()).toBe("Deploy")
  })

  it("have both texts as a tooltip while one is cut", async () => {
    const user = userEvent.setup()
    const { commands } = await windowListing([chapterRow(0, "Set up"), stepRow(0, "Run it")])
    await openBy(commands)
    await user.keyboard("run it")
    const row = optionNamed("Run it, not done, Set up")
    fireEvent.pointerEnter(row)
    expect(row.title).toBe("")
    Object.defineProperty(within(row).getByTestId("palette-place-where"), "scrollWidth", {
      value: 90,
    })
    fireEvent.pointerEnter(row)
    expect(row.title).toBe("Run it\nSet up")
  })

  it("are not asked for while the palette is closed", async () => {
    const { commands, publish, asked } = await windowListing([sectionRow(0, "A")])
    publish([sectionRow(0, "B")])
    expect(asked.times).toBe(0)
    await openBy(commands)
    expect(asked.times).toBeGreaterThan(0)
  })
})

const highlighted = () =>
  screen.queryAllByRole("option", { selected: true }).map((option) => option.textContent)
const fieldNames = () => {
  const row = screen.getByRole("combobox").getAttribute("aria-activedescendant")
  return row === null ? undefined : globalThis.document.getElementById(row)?.textContent
}
const HEADINGS = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"3".repeat(64)}`,
  tree: {
    type: "root",
    children: [
      heading(1, "Runbook"),
      heading(2, "Uninstall the app for every shell"),
      heading(2, "Rollback plan"),
    ],
  },
  blocks: [],
  warnings: [],
})

describe("the rows the palette lists for what is typed", () => {
  it("leave out a row that only has the letters scattered through it, and end with the find row", async () => {
    const user = userEvent.setup()
    await chaptersWindow()
    await user.keyboard("{Control>}k{/Control}")
    await focused()
    await user.keyboard("roll")
    expect(options()).toEqual(['Find "roll" in runbook'])
    expect(highlighted()).toEqual(['Find "roll" in runbook'])
  })

  it("start with a heading that has the typed word", async () => {
    const user = userEvent.setup()
    const commands = makeWindowCommands(engineOf(welcomeMain()))
    runbookIn(commands, HEADINGS)
    await openBy(commands)
    await user.keyboard("roll")
    expect(options()).toEqual(["Rollback plan", 'Find "roll" in runbook'])
    expect(highlighted()).toEqual(["Rollback plan"])
  })

  it.each([
    ["repotr", "Report an Issue"],
    ["opne", "Open Runbook…Ctrl+O"],
    ["chpater", "Go to Chapter…3 chapters"],
  ])("start with the command meant when two letters are swapped: %s", async (typed, first) => {
    const user = userEvent.setup()
    await chaptersWindow("Release the app")
    await user.keyboard("{Control>}k{/Control}")
    await focused()
    await user.keyboard(typed)
    expect(options()[0]).toBe(first)
    expect(highlighted()).toEqual([first])
  })

  it("follow the same rule inside a list, which says so when none match, and Enter then does nothing", async () => {
    const user = userEvent.setup()
    const commands = makeWindowCommands(engineOf(welcomeMain()))
    runbookIn(commands, HEADINGS)
    await openBy(commands)
    await user.keyboard("jump{Enter}")
    expect(options()).toEqual(["Uninstall the app for every shell", "Rollback plan"])
    expect(highlighted()).toEqual(["Uninstall the app for every shell"])
    expect(fieldNames()).toBe("Uninstall the app for every shell")
    await user.keyboard("roll")
    expect(options()).toEqual(["Rollback plan"])
    expect(highlighted()).toEqual(["Rollback plan"])
    await user.clear(screen.getByRole("combobox"))
    await user.keyboard("uftl")
    expect(options()).toEqual([])
    expect(screen.getByText("No matching sections or steps.")).toBeDefined()
    await user.keyboard("{Enter}")
    expect(palette()).not.toBeNull()
    expect(screen.getByText("No matching sections or steps.")).toBeDefined()
  })

  it("are none when nothing matches and no runbook is open, and Enter does nothing", async () => {
    const user = userEvent.setup()
    const main = welcomeMain()
    await windowOver(main)
    await user.keyboard("{Control>}k{/Control}")
    await focused()
    await user.keyboard("roll")
    expect(options()).toEqual([])
    expect(screen.getByText("No matching commands.")).toBeDefined()
    const asked = main.asked.length
    await user.keyboard("{Enter}")
    expect(palette()).not.toBeNull()
    expect(main.asked.slice(asked)).toEqual([])
  })
})

const PUNCTUATED = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"4".repeat(64)}`,
  tree: { type: "root", children: [heading(2, "Intro"), heading(2, "Build, test, deploy")] },
  blocks: [],
  warnings: [],
})
const INSTALL = "Install 'runbooks' Command in PATH"
const UNINSTALL = "Uninstall 'runbooks' Command from PATH…"

describe("a row that has every typed word, however low it scores", () => {
  it.each([
    ["uninstall runbooks command", [UNINSTALL]],
    ["install runbooks command", [INSTALL, UNINSTALL]],
    ["Runbooks  COMMAND", [INSTALL, UNINSTALL]],
    ["runbooks command", [INSTALL, UNINSTALL]],
  ])("is listed: %s", async (typed, rows) => {
    const user = userEvent.setup()
    await windowOver(welcomeMain())
    await user.keyboard("{Control>}k{/Control}")
    await focused()
    await user.keyboard(typed)
    expect(options()).toEqual(rows)
  })

  it("is listed among the commands and inside an open list, past the punctuation between the words", async () => {
    const user = userEvent.setup()
    const commands = makeWindowCommands(engineOf(welcomeMain()))
    runbookIn(commands, PUNCTUATED)
    await openBy(commands)
    await user.keyboard("build test deploy")
    expect(options()).toEqual(["Build, test, deploy", 'Find "build test deploy" in runbook'])
    await user.clear(screen.getByRole("combobox"))
    await user.keyboard("jump{Enter}build test deploy")
    expect(options()).toEqual(["Build, test, deploy"])
  })
})

describe("an Enter held down from the start on a row in view", () => {
  it("runs the row, and its repeats run the first row of the list that opens", async () => {
    const user = userEvent.setup()
    const commands = makeWindowCommands(engineOf(welcomeMain()))
    runbookIn(commands, PUNCTUATED)
    await openBy(commands)
    await user.keyboard("jump")
    const field = screen.getByRole("combobox")
    fireEvent.keyDown(field, { key: "Enter" })
    expect(options()).toEqual(["Intro", "Build, test, deploy"])
    fireEvent.keyDown(field, { key: "Enter", repeat: true })
    await waitFor(() => expect(palette()).toBeNull())
  })
})

describe("Enter on a highlighted row that is out of view", () => {
  it.each([
    ["held with the row above the list, and not by its repeats", "{Enter>4}", 320],
    ["pressed once with the row below the list", "{Enter}", 0],
  ])("brings the row into view when %s, and runs it on a new press", async (_, press, from) => {
    const user = userEvent.setup()
    const commands = makeWindowCommands(engineOf(welcomeMain()))
    runbookIn(commands, PUNCTUATED)
    await openBy(commands)
    await user.keyboard("{Alt>}{ArrowDown}{/Alt}")
    await nextFrame()
    expect(highlighted()).toEqual([rowsOf("Navigate")[0]!])
    const list = screen.getByRole("listbox")
    const row = screen.getByRole("option", { selected: true })
    Object.defineProperty(list, "scrollTop", { writable: true, value: from })
    list.getBoundingClientRect = () => DOMRect.fromRect({ y: 0, height: 100 })
    row.getBoundingClientRect = () => DOMRect.fromRect({ y: 200 - list.scrollTop, height: 20 })
    row.scrollIntoView = () => {
      list.scrollTop = 120
    }
    const placeholder = () => screen.getByRole("combobox").getAttribute("placeholder")

    await user.keyboard(press)
    expect(list.scrollTop).toBe(120)
    expect(placeholder()).toBe("Type a command, chapter, section or step")
    expect(screen.getByRole("option", { selected: true })).toBe(row)

    await user.keyboard("{/Enter}")
    await user.keyboard("{Enter}")
    expect(placeholder()).toBe("Jump to Section or Step…")
  })
})

const nextFrame = () =>
  act(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve())
      }),
  )

describe("the palette's highlighted row, when rows change and the text doesn't", () => {
  it("stays on the same command, or goes to the first row once that command is gone", async () => {
    const user = userEvent.setup()
    const main = welcomeMain()
    const commands = await windowOver(main)
    const navigation: Navigation = {
      pages: {
        noun: "part",
        names: ["One", "Two"],
        current: 0,
        shown: 0,
        indices: [0, 1],
        goTo: () => {},
      },
      showHidden: () => false,
    }
    await openBy(commands)
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}{ArrowDown}")
    expect(highlighted()).toEqual(["Theme: Dark"])

    act(() => commands.publish("navigation", navigation))
    expect(options()).toContain("Go to Part…2 parts")
    expect(highlighted()).toEqual(["Theme: Dark"])
    await streamSettings(main, { theme: "dark" })
    expect(highlighted()).toEqual(["Theme: Darkcurrent"])

    await user.keyboard("{ArrowUp}{ArrowUp}{ArrowUp}")
    const [place] = highlighted()
    expect(rowsOf("Navigate")).toContain(place ?? "")
    act(() => commands.publish("navigation", undefined))
    expect(options()).not.toContain(place)
    expect(highlighted()).toEqual(["Open Runbook…Ctrl+O"])
    expect(fieldNames()).toBe("Open Runbook…Ctrl+O")
  })
})

describe("the field of the palette", () => {
  const named = () => expect(fieldNames()).toBe(highlighted()[0])

  it("has its list at the top and names the first row when it opens, after each letter typed or deleted, and in a list and back", async () => {
    const user = userEvent.setup()
    const commands = makeWindowCommands(engineOf(welcomeMain()))
    runbookIn(commands, HEADINGS)
    await openBy(commands)
    const list = screen.getByRole("listbox")
    Object.defineProperty(list, "scrollTop", { writable: true, value: 0 })
    const atTheTop = async (change: () => Promise<void>) => {
      list.scrollTop = 500
      await change()
      await nextFrame()
      expect(list.scrollTop).toBe(0)
      const first = screen
        .getAllByRole("option")
        .find((option) => option.getAttribute("aria-disabled") !== "true")!
      expect(highlighted()).toEqual([first.textContent])
      named()
    }

    named()
    for (const key of ["r", "o", "l", "l", "{Backspace}", "{Backspace}"])
      await atTheTop(() => user.keyboard(key))
    const field = screen.getByRole<HTMLInputElement>("combobox")
    const typed = field.value
    await user.keyboard("abcdefghijklmnopqrstuvwxyz")
    expect(field.value).toBe(`${typed}abcdefghijklmnopqrstuvwxyz`)
    await atTheTop(() => user.clear(field))
    await atTheTop(() =>
      user.click(screen.getByRole("option", { name: /^Jump to Section or Step…/ })),
    )
    expect(groups()).toEqual(["Sections and steps"])
    await user.keyboard("{End}")
    await atTheTop(() => user.keyboard("l"))
    await atTheTop(() => user.keyboard("{Backspace}"))
    await atTheTop(() => user.keyboard("{Backspace}"))
  })

  it("names the row every other key, the pointer and text put in at once move the highlight to", async () => {
    const user = userEvent.setup()
    const commands = makeWindowCommands(engineOf(welcomeMain()))
    runbookIn(commands, HEADINGS)
    await openBy(commands)
    const enabled = () =>
      screen
        .getAllByRole("option")
        .filter((option) => option.getAttribute("aria-disabled") !== "true")
    const place = () => enabled().indexOf(screen.getByRole("option", { selected: true }))
    const rows = enabled().length
    const last = rows - 1
    const nextGroup = enabled().findIndex((row) => row.textContent === rowsOf("Navigate")[0])
    expect(nextGroup).toBeGreaterThan(1)
    for (const [sent, at] of [
      ["{ArrowUp}", 0],
      ["{ArrowDown}", 1],
      ["{ArrowUp}", 0],
      ["{Control>}n{/Control}", 1],
      ["{Control>}j{/Control}", 2],
      ["{Control>}p{/Control}", 1],
      ["{End}", last],
      ["{ArrowDown}", last],
      ["{Home}", 0],
      ["{Meta>}{ArrowDown}{/Meta}", last],
      ["{Meta>}{ArrowUp}{/Meta}", 0],
      ["{Alt>}{ArrowDown}{/Alt}", nextGroup],
      ["{PageDown}", nextGroup],
      ["{PageUp}", nextGroup],
      ["{Tab}", nextGroup],
      ["{Shift>}{Tab}{/Shift}", nextGroup],
      ["{ArrowLeft}", nextGroup],
    ] as const) {
      await user.keyboard(sent)
      expect(place(), sent).toBe(at)
      named()
    }
    expect(enabled()).toHaveLength(rows)

    const move = new window.PointerEvent("pointermove", { bubbles: true })
    Object.defineProperties(move, { movementX: { value: 1 }, movementY: { value: 0 } })
    fireEvent(enabled()[1]!, move)
    await waitFor(() => expect(place()).toBe(1))
    named()
    await user.keyboard("{Home}")
    expect(place()).toBe(0)

    const field = screen.getByRole<HTMLInputElement>("combobox")
    for (const [put, first] of [
      ["Rollback plan", "Rollback plan"],
      ["ほ", 'Find "ほ" in runbook'],
    ] as const) {
      field.select()
      await user.paste(put)
      expect(field.value).toBe(put)
      await waitFor(() => expect(highlighted()).toEqual([first]))
      named()
    }
  })

  it("names a row that is drawn highlighted after the rows changed under an open list", async () => {
    const user = userEvent.setup()
    const commands = await windowOver(welcomeMain())
    const navigation: Navigation = {
      pages: {
        noun: "part",
        names: ["One", "Two"],
        current: 0,
        shown: 0,
        indices: [0, 1],
        goTo: () => {},
      },
      showHidden: () => false,
    }
    const publish = (published: Navigation | undefined) =>
      act(() => commands.publish("navigation", published))
    publish(navigation)
    await openBy(commands)
    await user.click(screen.getByRole("option", { name: /Go to Part…/ }))
    await user.keyboard("l")
    for (const each of [undefined, navigation, undefined]) publish(each)
    await waitFor(named)
    expect(highlighted()).toHaveLength(1)
  })

  it("names the highlighted row again once another id is written over it", async () => {
    await openBy(await windowOver(welcomeMain()))
    screen.getByRole("combobox").setAttribute("aria-activedescendant", "another-row")
    await waitFor(named)
    expect(highlighted()).toHaveLength(1)
  })

  it("names no row when nothing matches and no runbook is open", async () => {
    const user = userEvent.setup()
    await windowOver(welcomeMain())
    await user.keyboard("{Control>}k{/Control}")
    await focused()
    await user.keyboard("zzqx")
    expect(screen.getByText("No matching commands.")).toBeDefined()
    expect(screen.getByRole("combobox").getAttribute("aria-activedescendant")).toBeNull()
  })

  it("names no row while the list is empty, and the right one once it fills again", async () => {
    const user = userEvent.setup()
    const commands = await windowOver(welcomeMain())
    const navigation: Navigation = {
      pages: {
        noun: "part",
        names: ["One", "Two"],
        current: 0,
        shown: 0,
        indices: [0, 1],
        goTo: () => {},
      },
      showHidden: () => false,
    }
    const publish = (published: Navigation | undefined) =>
      act(() => commands.publish("navigation", published))
    const namesNone = () => {
      expect(options()).toEqual([])
      expect(screen.getByRole("combobox").hasAttribute("aria-activedescendant")).toBe(false)
    }
    publish(navigation)
    await openBy(commands)
    await user.click(screen.getByRole("option", { name: /Go to Part…/ }))
    await user.keyboard("two")
    expect(fieldNames()).toBe("2. Two")
    for (let times = 0; times < 2; times++) {
      publish(undefined)
      await waitFor(namesNone)
      publish(navigation)
      await waitFor(() => expect(fieldNames()).toBe("2. Two"))
      await user.keyboard("q")
      namesNone()
      expect(screen.getByText("No matching parts.")).toBeDefined()
      await user.keyboard("{Backspace}")
      expect(fieldNames()).toBe("2. Two")
    }
  })

  it("is left alone once the palette has closed", async () => {
    const commands = await windowOver(welcomeMain())
    await openBy(commands)
    const field = screen.getByRole("combobox")
    act(() => commands.setPalette(false))
    await waitFor(() => expect(field.isConnected).toBe(false))
    field.setAttribute("aria-activedescendant", "another-row")
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })
    expect(field.getAttribute("aria-activedescendant")).toBe("another-row")
  })

  it("runs nothing on any other press in it, and leaves the field the focus", async () => {
    const user = userEvent.setup()
    const main = welcomeMain()
    await openBy(await windowOver(main))
    const field = screen.getByRole<HTMLInputElement>("combobox")
    const row = () => screen.getByRole("option", { name: /^Open Runbook…/ })
    const dragged = (to: Element) =>
      user.pointer([
        { keys: "[MouseLeft>]", target: row() },
        { target: to },
        { keys: "[/MouseLeft]" },
      ])
    const asked = main.asked.length
    for (const [what, press] of [
      ["a right click", () => user.pointer({ keys: "[MouseRight]", target: row() })],
      ["a middle click", () => user.pointer({ keys: "[MouseMiddle]", target: row() })],
      ["let go on the field", () => dragged(field)],
      ["let go on the backdrop", () => dragged(screen.getByTestId("palette-backdrop"))],
      ["beside the rows", () => user.click(screen.getByRole("listbox"))],
      ["a heading", () => user.click(globalThis.document.querySelector("[cmdk-group-heading]")!)],
      ["the keys", () => user.click(within(palette()!).getByText("Navigate"))],
      ["the field's icon", () => user.click(field.previousElementSibling!)],
    ] as const) {
      await press()
      expect(palette(), what).not.toBeNull()
      expect(globalThis.document.activeElement === field, what).toBe(true)
      await user.keyboard("j")
      expect(field.value, what).toBe("j")
      await user.keyboard("{Backspace}")
      expect(main.asked.slice(asked), what).toEqual([])
    }
    await user.click(row())
    await waitFor(() =>
      expect(main.asked.slice(asked).map(({ tag }) => tag)).toEqual(["SendAppCommand"]),
    )
  })

  it("keeps the focus on a press anywhere else in the palette, and leaves a press on itself alone", async () => {
    const commands = makeWindowCommands(engineOf(welcomeMain()))
    runbookIn(commands, HEADINGS)
    await openBy(commands)
    const prevented = (target: Element | null | undefined) => {
      if (!target) throw new Error("nothing to press")
      return !fireEvent.mouseDown(target)
    }
    expect(prevented(screen.getAllByRole("option")[0])).toBe(true)
    expect(prevented(globalThis.document.querySelector("[cmdk-group-heading]"))).toBe(true)
    expect(prevented(screen.getByTestId("palette-keys").querySelector("kbd"))).toBe(true)
    expect(prevented(screen.getByRole("combobox"))).toBe(false)
    const field = screen.getByRole("combobox")
    fireEvent.change(field, { target: { value: "jump" } })
    expect(fireEvent.keyDown(field, { key: "ArrowRight" })).toBe(true)
  })
})
