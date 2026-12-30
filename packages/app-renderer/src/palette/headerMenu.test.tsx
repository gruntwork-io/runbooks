import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import type { WindowCommand } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { type FakeMain, fakeMain, SETTINGS_VIEW } from "../fakeMain.ts"
import { installDom } from "../testDom.ts"
import { quickTimers } from "../test-utils/quickTimers.ts"
import { secondClickArrives } from "../test-utils/secondClick.ts"

const uninstall = installDom()
afterAll(uninstall)
const { App } = await import("../app.tsx")
const { agentAccessOf } = await import("../agentAccess/control.ts")
const { pageSources } = await import("../pageSources.ts")
const { makeWindowCommands } = await import("./windowCommands.ts")
const { useAfterClose } = await import("./headerMenu.tsx")
const { CustomCaDialog, makeDialogOpener } = await import("../system/customCaDialog.tsx")
const { AgentAccess } = await import("../agentAccess/agentAccess.tsx")
const { act, cleanup, fireEvent, render, renderHook, screen, waitFor } =
  await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
quickTimers()

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
  await settle()
})

const settle = () =>
  act(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, 20)
      }),
  )

const HASH = `sha256:${"3".repeat(64)}`
const SUMMARY = {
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
  trust: { trusted: true, hash: HASH },
  blocks: [],
  shown: [],
  warnings: [],
}
const DOCUMENT = {
  hash: HASH,
  tree: {
    type: "root",
    children: [{ type: "heading", depth: 1, children: [{ type: "text", value: "Deploy" }] }],
  },
  blocks: [],
  warnings: [],
}

async function app({
  runbook = false,
  trusted = true,
}: { readonly runbook?: boolean; readonly trusted?: boolean } = {}) {
  const main = fakeMain(
    (tag) => {
      if (tag === "ListSessions") return runbook ? [SUMMARY] : []
      if (tag === "ListSavedSessions") return { sessions: [], more: false }
      if (tag === "GetDocument") return DOCUMENT
      if (tag === "GetSession") return { ...SESSION, trust: { trusted, hash: HASH } }
      if (tag === "GetSettings") return SETTINGS_VIEW
      if (tag === "SendAppCommand") return null
      return undefined
    },
    new Set(["Events", "WatchSettings", "WatchAgentListener", "WatchWindowCommands"]),
  )
  const scope = await Effect.runPromise(Scope.make())
  scopes.push(scope)
  const engine = await Effect.runPromise(Scope.provide(makeEngineClient(main.bridge), scope))
  const customCa = makeDialogOpener()
  const agentAccess = agentAccessOf(engine)
  const commands = makeWindowCommands(
    engine,
    pageSources({ customCa, agentAccess, version: "0.31.0" }),
  )
  render(
    <>
      <App engine={engine} commands={commands} version="0.31.0" />
      <CustomCaDialog engine={engine} opener={customCa} />
      <AgentAccess control={agentAccess} />
    </>,
  )
  await screen.findByRole("heading", {
    name: runbook ? "Deploy" : "Open a runbook to get started.",
  })
  return main
}

const sent = (main: FakeMain) =>
  main.asked.flatMap(({ tag, payload }) =>
    tag === "SendAppCommand" ? [(payload as { readonly command: string }).command] : [],
  )

async function windowCommand(main: FakeMain, command: WindowCommand) {
  await waitFor(() =>
    expect(main.asked.some(({ tag }) => tag === "WatchWindowCommands")).toBe(true),
  )
  await act(async () => {
    main.stream("WatchWindowCommands", [{ command }])
    await new Promise((resolve) => {
      setTimeout(resolve, 60)
    })
  })
}

async function streamSettings(main: FakeMain, theme: string, others: object = {}) {
  await waitFor(() => expect(main.asked.some(({ tag }) => tag === "WatchSettings")).toBe(true))
  await act(async () => {
    main.stream("WatchSettings", [
      { ...SETTINGS_VIEW, settings: { ...SETTINGS_VIEW.settings, ...others, theme } },
    ])
    await new Promise((resolve) => {
      setTimeout(resolve, 10)
    })
  })
}

const items = () =>
  [...screen.getByRole("menu").querySelectorAll("[role]")]
    .filter((each) => each.getAttribute("role") !== "group")
    .map((each) =>
      each.getAttribute("role") === "separator"
        ? "separator"
        : `${each.textContent}${each.getAttribute("aria-disabled") === "true" ? " (disabled)" : ""}`,
    )

const focusedText = () => globalThis.document.activeElement?.textContent

async function chooseWithHeldEnter(item: string, role = "menuitem") {
  const user = userEvent.setup()
  await user.click(screen.getByRole("button", { name: "Menu" }))
  act(() => screen.getByRole(role, { name: item }).focus())
  await user.keyboard("{Enter>}")
  await settle()
  return user
}

const repeatEnter = () =>
  fireEvent.keyDown(globalThis.document.activeElement!, { key: "Enter", repeat: true })

describe("a dialog opened from the Header menu", () => {
  const DIALOGS = [
    ["Command Palette…Ctrl+K", "Command Palette"],
    ["Open from URL…Ctrl+Shift+O", "Open from URL"],
    ["Switch Session…", "Sessions"],
    ["Custom CA Certificate…", "Custom CA Certificate"],
    ["AI Agent Access…", "AI Agent Access"],
  ] as const

  it.each(DIALOGS)(
    "from %s, gives the focus back to the Menu button when it closes, on Escape and on its Close button",
    async (item, dialog) => {
      const user = userEvent.setup()
      await app()
      const menu = screen.getByRole("button", { name: "Menu" })
      // The palette has no Close button.
      for (const way of dialog === "Command Palette" ? ["Escape"] : ["Escape", "Close"]) {
        await user.click(menu)
        await user.click(screen.getByRole("menuitem", { name: item }))
        await screen.findByRole("dialog", { name: dialog })
        await settle()
        if (way === "Escape") await user.keyboard("{Escape}")
        else await user.click(screen.getByRole("button", { name: way }))
        await settle()
        expect(screen.queryByRole("dialog"), way).toBeNull()
        expect(globalThis.document.activeElement === menu, way).toBe(true)
      }
    },
  )

  // Open from URL's empty field cancels Enter and opens nothing, so its row could not fail.
  it.each(DIALOGS.filter(([, dialog]) => dialog !== "Open from URL"))(
    "from %s, is not acted in by the key that chose it, held down",
    async (item, dialog) => {
      await app()
      await chooseWithHeldEnter(item)
      await screen.findByRole("dialog", { name: dialog })
      expect(repeatEnter()).toBe(false)
      expect(screen.queryByRole("dialog", { name: dialog })).not.toBeNull()
    },
  )
})

describe("the Header menu", () => {
  it("with no runbook open, lists each item in order with its shortcut, those for a runbook disabled, Find among them", async () => {
    const user = userEvent.setup()
    await app()
    await user.click(screen.getByRole("button", { name: "Menu" }))
    expect(items()).toEqual([
      "Command Palette…Ctrl+K",
      "separator",
      "Open Runbook…Ctrl+O",
      "Open from URL…Ctrl+Shift+O",
      "Find in Runbook…Ctrl+F (disabled)",
      "ReloadCtrl+R (disabled)",
      "Close RunbookCtrl+Shift+W (disabled)",
      "separator",
      "Switch Session…",
      "Rename Session (disabled)",
      "Start New Session (disabled)",
      "separator",
      "Auto-accept (disabled)",
      "Always use the template'sdefault (disabled)",
      "Always use mine (disabled)",
      "Ask me (disabled)",
      "separator",
      "Light",
      "Dark",
      "System",
      "Instruction mode (disabled)",
      "Custom CA Certificate…",
      "AI Agent Access…",
      "separator",
      "Download All Logs (Text) (disabled)",
      "Download All Logs (JSON) (disabled)",
    ])
  })

  it("with a runbook open, lets each of its first two groups' items be chosen", async () => {
    const user = userEvent.setup()
    await app({ runbook: true })
    await user.click(screen.getByRole("button", { name: "Menu" }))
    expect(items().slice(0, 8)).toEqual([
      "Command Palette…Ctrl+K",
      "separator",
      "Open Runbook…Ctrl+O",
      "Open from URL…Ctrl+Shift+O",
      "Find in Runbook…Ctrl+F",
      "ReloadCtrl+R",
      "Close RunbookCtrl+Shift+W",
      "separator",
    ])
    expect(items().slice(8, 11)).toEqual(["Switch Session…", "Rename Session", "Start New Session"])
    await user.click(screen.getByRole("menuitem", { name: "Find in Runbook…Ctrl+F" }))
    expect(secondClickArrives()).toBe(false)
  })

  it("has the theme as a group named Theme, and says under Instruction mode, as its description only, what it does", async () => {
    const user = userEvent.setup()
    await app()
    await user.click(screen.getByRole("button", { name: "Menu" }))
    const theme = screen.getByRole("group", { name: "Theme" })
    expect(
      [...theme.querySelectorAll('[role="menuitemradio"]')].map((each) => each.textContent),
    ).toEqual(["Light", "Dark", "System"])
    const instruction = screen.getByRole("menuitemcheckbox", { name: "Instruction mode" })
    const line = globalThis.document.getElementById(instruction.getAttribute("aria-describedby")!)!
    expect(line.textContent).toBe("Show commands to run yourself. Runbooks runs nothing.")
    expect(line.getAttribute("aria-hidden")).toBe("true")
    expect(line.getAttribute("role")).toBeNull()
  })

  it("ticks Instruction mode while it is on", async () => {
    const user = userEvent.setup()
    const main = await app()
    await streamSettings(main, "light", { instructionMode: true })
    await user.click(screen.getByRole("button", { name: "Menu" }))
    const instruction = screen.getByRole("menuitemcheckbox", { name: "Instruction mode" })
    expect(instruction.getAttribute("aria-checked")).toBe("true")
  })

  it("goes down through the themes like rows, past the line, and Left and Right stop at Light and System", async () => {
    const user = userEvent.setup()
    const main = await app()
    await streamSettings(main, "light")
    await user.click(screen.getByRole("button", { name: "Menu" }))
    act(() => screen.getByRole("menuitemradio", { name: "Light" }).focus())
    const after = async (keys: string) => {
      await user.keyboard(keys)
      await settle()
      return focusedText()
    }
    expect(await after("{ArrowLeft}")).toBe("Light")
    expect(await after("{ArrowRight}")).toBe("Dark")
    expect(await after("{ArrowRight}")).toBe("System")
    expect(await after("{ArrowRight}")).toBe("System")
    expect(await after("{ArrowLeft}")).toBe("Dark")
    expect(await after("{ArrowDown}")).toBe("System")
    expect(await after("{ArrowDown}")).toBe("Instruction mode")
    expect(await after("{ArrowDown}")).toBe("Custom CA Certificate…")
    expect(await after("{ArrowUp}{ArrowUp}{ArrowUp}")).toBe("Dark")
    fireEvent.keyDown(globalThis.document.activeElement!, { key: "ArrowRight", repeat: true })
    expect(focusedText()).toBe("System")
  })

  it.each([
    ["before trust", false],
    ["with trust", true],
  ])("offers every item of a runbook's %s", async (_, trusted) => {
    const user = userEvent.setup()
    await app({ runbook: true, trusted })
    await user.click(screen.getByRole("button", { name: "Menu" }))
    expect(items().filter((item) => item.endsWith("(disabled)"))).toEqual([
      "Auto-accept (disabled)",
      "Always use the template'sdefault (disabled)",
      "Always use mine (disabled)",
      "Ask me (disabled)",
      "Instruction mode (disabled)",
      "Download All Logs (Text) (disabled)",
      "Download All Logs (JSON) (disabled)",
    ])
  })

  it.each([
    ["Open Runbook…Ctrl+O", "openRunbook"],
    ["ReloadCtrl+R", "reloadRunbook"],
    ["Close RunbookCtrl+Shift+W", "closeRunbook"],
  ])(
    "from %s, asks main once though Enter is held, and leaves the focus on the Menu button",
    async (item, command) => {
      const main = await app({ runbook: true })
      await chooseWithHeldEnter(item)
      await waitFor(() => expect(sent(main)).toEqual([command]))
      expect(repeatEnter()).toBe(false)
      await settle()
      expect(sent(main)).toEqual([command])
      expect(screen.queryByRole("menu")).toBeNull()
      expect(
        globalThis.document.activeElement === screen.getByRole("button", { name: "Menu" }),
      ).toBe(true)
    },
  )

  it.each([
    ["menuitemradio", "Dark", { theme: "dark" }],
    ["menuitemcheckbox", "Instruction mode", { instructionMode: true }],
    ["menuitemradio", "Ask me", { editedFiles: "ask" }],
  ])(
    "from the %s %s, changes the setting once though Enter is held, and stays closed",
    async (role, name, changes) => {
      const main = await app()
      await streamSettings(main, "light")
      await chooseWithHeldEnter(name, role)
      expect(repeatEnter()).toBe(false)
      await settle()
      expect(
        main.asked.flatMap(({ tag, payload }) => (tag === "ChangeSettings" ? [payload] : [])),
      ).toEqual([{ changes }])
      expect(screen.queryByRole("menu")).toBeNull()
      expect(focusedText()).toBe("Menu")
    },
  )

  it("opened with Enter held, runs none of its rows", async () => {
    await app()
    act(() => screen.getByRole("button", { name: "Menu" }).focus())
    await userEvent.setup().keyboard("{Enter>}")
    await settle()
    expect(repeatEnter()).toBe(false)
    expect(screen.queryByRole("menu")).not.toBeNull()
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("from Find in Runbook…, leaves the keyboard in the find bar, where the held Enter does nothing", async () => {
    await app({ runbook: true })
    const user = await chooseWithHeldEnter("Find in Runbook…Ctrl+F")
    const field = screen.getByRole("textbox", { name: "Find in runbook" })
    expect(globalThis.document.activeElement === field).toBe(true)
    expect(repeatEnter()).toBe(false)
    await user.keyboard("{/Enter}")
    await user.keyboard("a")
    expect((field as HTMLInputElement).value).toBe("a")
  })

  it.each(["dark", "light", "system"])(
    "opened by Preferences…, has the focus on the theme in use (%s), and Down goes on to Instruction mode",
    async (theme) => {
      const user = userEvent.setup()
      const main = await app()
      await streamSettings(main, theme)
      await windowCommand(main, "preferences")
      const name = `${theme.charAt(0).toUpperCase()}${theme.slice(1)}`
      await waitFor(() => expect(focusedText()).toBe(name))
      expect(globalThis.document.activeElement?.getAttribute("aria-checked")).toBe("true")
      for (let step = 0; step < 4 && focusedText() !== "Instruction mode"; step++)
        await user.keyboard("{ArrowDown}")
      expect(focusedText()).toBe("Instruction mode")
    },
  )

  it("already open, goes to the theme in use on Preferences…, and opened again by its button doesn't", async () => {
    const user = userEvent.setup()
    const main = await app()
    await streamSettings(main, "dark")
    const button = screen.getByRole("button", { name: "Menu" })
    await user.click(button)
    await windowCommand(main, "preferences")
    await waitFor(() => expect(focusedText()).toBe("Dark"))
    await user.keyboard("{Escape}")
    await settle()
    await user.click(button)
    await settle()
    expect(focusedText()).not.toBe("Dark")
  })
})

describe("the zoom", () => {
  afterEach(() => {
    delete (globalThis.window as { pageZoom?: unknown }).pageZoom
  })

  const zoomedTo = (level: number) => {
    Object.assign(globalThis.window, { pageZoom: { level: () => level } })
    act(() => void globalThis.window.dispatchEvent(new globalThis.window.Event("resize")))
  }

  async function openMenu() {
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: "Menu" }))
    return user
  }

  it("has no row in the Menu at 100%, and after Command Palette… one that says the zoom at any other", async () => {
    await app()
    const user = await openMenu()
    expect(items().slice(0, 2)).toEqual(["Command Palette…Ctrl+K", "separator"])
    await user.keyboard("{Escape}")
    await settle()

    zoomedTo(2)
    await openMenu()
    expect(items().slice(0, 3)).toEqual([
      "Command Palette…Ctrl+K",
      "Actual Size (now 144%)Ctrl+0",
      "separator",
    ])

    zoomedTo(-3.5)
    await settle()
    expect(items()[1]).toBe("Actual Size (now 53%)Ctrl+0")
  })

  it("is set back by the Menu's row, once, with Enter held, and the Menu button has the focus", async () => {
    const main = await app()
    zoomedTo(2)
    const user = await chooseWithHeldEnter("Actual Size (now 144%)Ctrl+0")
    expect(repeatEnter()).toBe(false)
    await settle()
    await user.keyboard("{/Enter}")
    expect(sent(main)).toEqual(["actualSize"])
    expect(screen.queryByRole("menu")).toBeNull()
    expect(focusedText()).toBe("Menu")
  })

  it.each([
    ["zoom in", "zoomIn"],
    ["smaller", "zoomOut"],
    ["100%", "actualSize"],
  ])("is in the command palette, found by %s", async (query, command) => {
    const user = userEvent.setup()
    const main = await app()
    await user.click(screen.getByRole("button", { name: "Menu" }))
    await user.click(screen.getByRole("menuitem", { name: "Command Palette…Ctrl+K" }))
    await screen.findByRole("dialog", { name: "Command Palette" })
    await settle()
    await user.keyboard(`${query}{Enter}`)
    await waitFor(() => expect(sent(main)).toEqual([command]))
  })

  it("is said by the palette's Actual Size while the palette is open", async () => {
    await app()
    const user = await openMenu()
    await user.click(screen.getByRole("menuitem", { name: "Command Palette…Ctrl+K" }))
    await screen.findByRole("dialog", { name: "Command Palette" })
    const has = (text: string) =>
      screen.queryAllByRole("option").some((option) => option.textContent === text)
    expect(has("Actual SizeCtrl+0")).toBe(true)
    zoomedTo(1)
    expect(has("Actual Size (now 120%)Ctrl+0")).toBe(true)
  })
})

describe("a row that runs once its menu has closed", () => {
  it("runs once, and not after the menu opened again first", () => {
    const button = { current: null }
    const { result, rerender } = renderHook(({ open }) => useAfterClose(button, open), {
      initialProps: { open: true },
    })
    const ran: string[] = []
    const closed = () => act(() => result.current.onCloseAutoFocus(new Event("close")))
    act(() => result.current.later(() => ran.push("first")))
    rerender({ open: false })
    closed()
    closed()
    expect(ran).toEqual(["first"])

    rerender({ open: true })
    act(() => result.current.later(() => ran.push("second")))
    rerender({ open: false })
    rerender({ open: true })
    rerender({ open: false })
    closed()
    expect(ran).toEqual(["first"])
  })
})
