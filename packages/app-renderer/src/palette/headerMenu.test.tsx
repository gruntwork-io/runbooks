import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import type { WindowCommand } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { type FakeMain, fakeMain, SETTINGS_VIEW } from "../fakeMain.ts"
import { installDom } from "../testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { App } = await import("../app.tsx")
const { agentAccessOf } = await import("../agentAccess/control.ts")
const { pageSources } = await import("../pageSources.ts")
const { makeWindowCommands } = await import("./windowCommands.ts")
const { CustomCaDialog, makeDialogOpener } = await import("../system/customCaDialog.tsx")
const { AgentAccess } = await import("../agentAccess/agentAccess.tsx")
const { act, cleanup, fireEvent, render, screen, waitFor } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")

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

async function app({ runbook = false }: { readonly runbook?: boolean } = {}) {
  const main = fakeMain(
    (tag) => {
      if (tag === "ListSessions") return runbook ? [SUMMARY] : []
      if (tag === "ListSavedSessions") return { sessions: [], more: false }
      if (tag === "GetDocument") return DOCUMENT
      if (tag === "GetSession") return SESSION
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

async function streamSettings(main: FakeMain, theme: string) {
  await waitFor(() => expect(main.asked.some(({ tag }) => tag === "WatchSettings")).toBe(true))
  await act(async () => {
    main.stream("WatchSettings", [
      { ...SETTINGS_VIEW, settings: { ...SETTINGS_VIEW.settings, theme } },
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

async function chooseWithHeldEnter(item: string) {
  const user = userEvent.setup()
  await user.click(screen.getByRole("button", { name: "Menu" }))
  act(() => screen.getByRole("menuitem", { name: item }).focus())
  await user.keyboard("{Enter>}")
  await settle()
  return user
}

const repeatEnter = () =>
  fireEvent.keyDown(globalThis.document.activeElement!, { key: "Enter", repeat: true })

describe("a dialog opened from the Header menu", () => {
  it.each([
    ["Command Palette…Ctrl+K", "Command Palette"],
    ["Open from URL…Ctrl+Shift+O", "Open from URL"],
    ["Switch Session…", "Sessions"],
    ["Custom CA Certificate…", "Custom CA Certificate"],
    ["AI Agent Access…", "AI Agent Access"],
  ])("from %s, gives the focus back to the Menu button when it closes", async (item, dialog) => {
    const user = userEvent.setup()
    await app()
    const menu = screen.getByRole("button", { name: "Menu" })
    await user.click(menu)
    await user.click(screen.getByRole("menuitem", { name: item }))
    await screen.findByRole("dialog", { name: dialog })
    await settle()
    await user.keyboard("{Escape}")
    await settle()
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(globalThis.document.activeElement === menu).toBe(true)
  })

  it("is not acted in by the key that chose it, held down, though the palette sends itself a key", async () => {
    await app()
    await chooseWithHeldEnter("Command Palette…Ctrl+K")
    await screen.findByRole("dialog", { name: "Command Palette" })
    expect(repeatEnter()).toBe(false)
    expect(screen.queryByRole("dialog", { name: "Command Palette" })).not.toBeNull()
  })
})

describe("the Header menu", () => {
  it("with no runbook open, lists each item in order with its shortcut, those for a runbook disabled, and Find in page… not", async () => {
    const user = userEvent.setup()
    await app()
    await user.click(screen.getByRole("button", { name: "Menu" }))
    expect(items()).toEqual([
      "Command Palette…Ctrl+K",
      "separator",
      "Open Runbook…Ctrl+O",
      "Open from URL…Ctrl+Shift+O",
      "Find in page…Ctrl+F",
      "ReloadCtrl+R (disabled)",
      "Close RunbookCtrl+Shift+W (disabled)",
      "separator",
      "Download logs (Raw) (disabled)",
      "Download logs (JSON) (disabled)",
      "separator",
      "Switch Session…",
      "Rename Session (disabled)",
      "Reset Session (disabled)",
      "separator",
      "Custom CA Certificate…",
      "AI Agent Access…",
      "separator",
      "Light",
      "Dark",
      "System",
      "separator",
      "Instruction mode (disabled)",
      "separator",
      "Auto-accept (disabled)",
      "Always use the template'sdefault (disabled)",
      "Always use mine (disabled)",
      "Ask me (disabled)",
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
      "Find in page…Ctrl+F",
      "ReloadCtrl+R",
      "Close RunbookCtrl+Shift+W",
      "separator",
    ])
    expect(items().slice(11, 14)).toEqual(["Switch Session…", "Rename Session", "Reset Session"])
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

  it.each([{ runbook: false }, { runbook: true }])(
    "from Find in page…, leaves the keyboard in the find bar, where the held Enter does nothing (%j)",
    async (shown) => {
      await app(shown)
      const user = await chooseWithHeldEnter("Find in page…Ctrl+F")
      const field = screen.getByRole("textbox", { name: "Find in page" })
      expect(globalThis.document.activeElement === field).toBe(true)
      expect(repeatEnter()).toBe(false)
      await user.keyboard("{/Enter}")
      await user.keyboard("a")
      expect((field as HTMLInputElement).value).toBe("a")
    },
  )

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
