import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { makeEngineClient } from "../engine.ts"
import { fakeMain } from "../fakeMain.ts"
import { installDom } from "../testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { App } = await import("../app.tsx")
const { agentAccessOf } = await import("../agentAccess/control.ts")
const { pageSources } = await import("../pageSources.ts")
const { makeWindowCommands } = await import("./windowCommands.ts")
const { CustomCaDialog, makeDialogOpener } = await import("../system/customCaDialog.tsx")
const { AgentAccess } = await import("../agentAccess/agentAccess.tsx")
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
})

const settle = () =>
  act(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, 20)
      }),
  )

const app = async () => {
  const main = fakeMain(
    (tag) => (tag === "ListSessions" ? [] : undefined),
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
  await screen.findByRole("heading", { name: "Open a runbook to get started." })
}

describe("a dialog opened from the Header menu", () => {
  it.each([
    ["Command Palette…Ctrl+K", "Command Palette"],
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
    expect(document.activeElement).toBe(menu)
  })

  it("is not acted in by the key that chose it, held down, though the palette sends itself a key", async () => {
    const user = userEvent.setup()
    await app()
    await user.click(screen.getByRole("button", { name: "Menu" }))
    act(() => screen.getByRole("menuitem", { name: "Command Palette…Ctrl+K" }).focus())
    await user.keyboard("{Enter}")
    await screen.findByRole("dialog", { name: "Command Palette" })
    await settle()
    expect(fireEvent.keyDown(document.activeElement!, { key: "Enter", repeat: true })).toBe(false)
    expect(screen.queryByRole("dialog", { name: "Command Palette" })).not.toBeNull()
  })
})

describe("the Header menu", () => {
  it("with no runbook open, lists each item in order, those for a runbook disabled", async () => {
    const user = userEvent.setup()
    const main = fakeMain(
      (tag) => (tag === "ListSessions" ? [] : undefined),
      new Set(["Events", "WatchSettings", "WatchAgentListener", "WatchWindowCommands"]),
    )
    const scope = await Effect.runPromise(Scope.make())
    scopes.push(scope)
    const engine = await Effect.runPromise(Scope.provide(makeEngineClient(main.bridge), scope))
    const commands = makeWindowCommands(
      engine,
      pageSources({
        customCa: makeDialogOpener(),
        agentAccess: agentAccessOf(engine),
        version: "0.31.0",
      }),
    )
    render(<App engine={engine} commands={commands} version="0.31.0" />)
    await screen.findByRole("heading", { name: "Open a runbook to get started." })
    await user.click(screen.getByRole("button", { name: "Menu" }))
    const items = [...screen.getByRole("menu").querySelectorAll("[role]")]
      .filter((each) => each.getAttribute("role") !== "group")
      .map((each) =>
        each.getAttribute("role") === "separator"
          ? "separator"
          : `${each.textContent}${each.getAttribute("aria-disabled") === "true" ? " (disabled)" : ""}`,
      )
    expect(items).toEqual([
      "Command Palette…Ctrl+K",
      "separator",
      "Download logs (Raw) (disabled)",
      "Download logs (JSON) (disabled)",
      "separator",
      "Switch Session…",
      "Rename Session (disabled)",
      "Reset Session (disabled)",
      "Close Runbook (disabled)",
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
})
