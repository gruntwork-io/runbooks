import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Schema, Scope } from "effect"
import { AGENT_ACTIONS, AgentAction } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fails, type FakeMain, fakeMain } from "../fakeMain.ts"
import { installClipboard, installDom } from "../testDom.ts"
import { SETTINGS } from "../test-utils/settings.ts"
import { agentAccessOf } from "./control.ts"
import type { Action } from "../palette/commands.ts"
import { quickTimers } from "../test-utils/quickTimers.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { actionWords, AgentAccess } = await import("./agentAccess.tsx")
const { App } = await import("../app.tsx")
const { pageSources } = await import("../pageSources.ts")
const { makeWindowCommands } = await import("../palette/windowCommands.ts")
const { makeDialogOpener } = await import("../system/customCaDialog.tsx")
const { findTextRanges } = await import("../find/matches.ts")
const { systemCommands } = await import("../system/commands.ts")
quickTimers()

type Access = Partial<Pick<typeof SETTINGS, "agentAccess" | "confirmAgentRuns">>

const settingsView = (access: Access) => ({
  settings: { ...SETTINGS, ...access },
  file: "/data/settings.json",
  problems: [],
})

const saved = (payload: unknown, before: Access = {}) => ({
  _tag: "Changed",
  settings: settingsView({ ...before, ...(payload as { readonly changes: Access }).changes }),
})

const quiet = (listener: unknown) => ({ listener, agent: null })

const URL = "http://127.0.0.1:47821/mcp"
const HEADERS_FILE = "/data/it's here/agent-mcp-headers.json"

let scope: Scope.Closeable | undefined
afterEach(async () => {
  cleanup()
  if (scope !== undefined) await Effect.runPromise(Scope.close(scope, Exit.void))
  scope = undefined
})

async function shown(answer: (payload: unknown) => unknown = saved) {
  const main = fakeMain(
    (tag, payload) => (tag === "ChangeSettings" ? answer(payload) : undefined),
    new Set(["WatchSettings", "WatchAgentListener"]),
  )
  const opened = Effect.runSync(Scope.make())
  scope = opened
  const engine = Effect.runSync(Scope.provide(makeEngineClient(main.bridge), opened))
  const control = agentAccessOf(engine)
  render(<AgentAccess control={control} />)
  await waitFor(() =>
    expect(main.asked.map(({ tag }) => tag)).toEqual(["WatchSettings", "WatchAgentListener"]),
  )
  return { main, control }
}

const streamed = (main: FakeMain, tag: string, ...values: ReadonlyArray<unknown>) =>
  act(async () => {
    main.stream(tag, values)
    await Bun.sleep(10)
  })

const changesAsked = (main: FakeMain) =>
  main.asked.flatMap(({ tag, payload }) => (tag === "ChangeSettings" ? [payload] : []))

const dialog = () => screen.getByRole("dialog", { name: "AI Agent Access" })
const enabled = () => within(dialog()).getByTestId("agent-access-enabled") as HTMLInputElement
const confirming = () => within(dialog()).getByTestId("agent-access-confirm") as HTMLInputElement
const indicator = () => screen.queryByTestId("agent-indicator")

describe("the AI Agent Access dialog", () => {
  it("turns agent access on as the person, showing it on once the engine has saved it, with the switches off meanwhile", async () => {
    let answer: (value: unknown) => void = () => {}
    const { main, control } = await shown(
      (payload) =>
        new Promise((resolve) => {
          answer = () => resolve(saved(payload))
        }),
    )
    await streamed(main, "WatchSettings", settingsView({}))
    act(() => control.open())
    expect(enabled().checked).toBe(false)
    expect(confirming().checked).toBe(true)
    expect(indicator()).toBeNull()

    act(() => enabled().focus())
    await userEvent.setup().keyboard(" ")
    await act(() => Bun.sleep(100))
    expect(changesAsked(main)).toEqual([{ changes: { agentAccess: true } }])
    await waitFor(() => expect(enabled().disabled).toBe(true))
    expect(confirming().disabled).toBe(true)
    expect(enabled().checked).toBe(false)

    await act(async () => {
      answer(undefined)
      await Bun.sleep(10)
    })
    expect(enabled().checked).toBe(true)
    expect(enabled().disabled).toBe(false)
    expect(indicator()?.textContent).toContain("AI agent access is on")
  })

  it("turns asking before an agent's runs off, naming that setting alone", async () => {
    const { main, control } = await shown((payload) => saved(payload, { agentAccess: true }))
    await streamed(main, "WatchSettings", settingsView({ agentAccess: true }))
    act(() => control.open())
    await userEvent.setup().click(confirming())
    await act(() => Bun.sleep(100))
    expect(changesAsked(main)).toEqual([{ changes: { confirmAgentRuns: false } }])
    await waitFor(() => expect(confirming().checked).toBe(false))
    expect(enabled().checked).toBe(true)
  })

  it("says an agent's runs wait for the person's approval only while asking before them is on", async () => {
    const { main, control } = await shown()
    const description = () => dialog().querySelector("p")?.textContent ?? ""
    act(() => control.open())
    expect(description()).not.toContain("approve")
    expect(description()).not.toContain("without asking")
    await streamed(main, "WatchSettings", settingsView({ agentAccess: true }))
    expect(description()).toContain(
      "What it asks to run waits for you to approve it in its block, and so does stopping or resetting what you started.",
    )
    expect(description()).not.toContain("without asking")
    await streamed(
      main,
      "WatchSettings",
      settingsView({ agentAccess: true, confirmAgentRuns: false }),
    )
    expect(description()).toContain("It runs blocks and uses your logins without asking you first.")
    expect(description()).not.toContain("approve")
  })

  it("keeps both switches off until the engine has said the settings", async () => {
    const { control } = await shown()
    act(() => control.open())
    expect([enabled().disabled, confirming().disabled]).toEqual([true, true])
  })

  it("says where agents reach the app while access is on, with what connects Claude Code, and never the token", async () => {
    const { main, control } = await shown()
    await streamed(main, "WatchSettings", settingsView({ agentAccess: true }))
    act(() => control.open())
    await streamed(main, "WatchAgentListener", quiet({ _tag: "NotListening" }))
    expect(dialog().textContent).toContain("Getting ready for agents to connect…")

    await streamed(
      main,
      "WatchAgentListener",
      quiet({
        _tag: "Listening",
        url: URL,
        headersFile: HEADERS_FILE,
      }),
    )
    expect(dialog().querySelector("code")?.textContent).toBe(URL)
    expect(dialog().textContent).toContain("claude mcp add runbooks -- runbooks mcp --app")
    const configuration = JSON.parse(dialog().querySelector("pre")?.textContent ?? "")
    expect(configuration).toEqual({
      mcpServers: {
        runbooks: {
          type: "http",
          url: URL,
          headersHelper: "cat '/data/it'\\''s here/agent-mcp-headers.json'",
        },
      },
    })
    expect(dialog().textContent).not.toContain("Bearer")
    expect(dialog().querySelectorAll(".block-frame")).toHaveLength(0)
  })

  it("says between the heading and the command that the command has to be installed, naming the palette's own entry", async () => {
    const { main, control } = await shown()
    await streamed(main, "WatchSettings", settingsView({ agentAccess: true }))
    act(() => control.open())
    await streamed(
      main,
      "WatchAgentListener",
      quiet({ _tag: "Listening", url: URL, headersFile: HEADERS_FILE }),
    )
    const installs = systemCommands({} as Parameters<typeof systemCommands>[0]).find(
      (command) => command._tag === "Action" && command.id === "installCli",
    ) as Action

    const needs = within(dialog()).getByText("Connect Claude Code").nextElementSibling
    expect(needs?.textContent).toBe(
      `This needs the runbooks command. If you haven't installed it yet, or did so with an earlier version of Runbooks, first choose ${installs.label} in the command palette.`,
    )
    expect(needs?.querySelector("code")?.textContent).toBe("runbooks")
    expect(needs?.querySelector("strong")?.textContent).toBe(installs.label)
    expect(needs?.nextElementSibling?.querySelector("code")?.textContent).toBe(
      "claude mcp add runbooks -- runbooks mcp --app",
    )
  })

  describe("its copy icons", () => {
    async function listening() {
      const clipboard = { written: [] as string[], refuse: false }
      clipboard.written = installClipboard(() =>
        clipboard.refuse ? Promise.reject(new Error("denied")) : Promise.resolve(),
      )
      const { main, control } = await shown()
      await streamed(main, "WatchSettings", settingsView({ agentAccess: true }))
      act(() => control.open())
      await streamed(
        main,
        "WatchAgentListener",
        quiet({ _tag: "Listening", url: URL, headersFile: HEADERS_FILE }),
      )
      return clipboard
    }
    const icon = (name: string) => within(dialog()).getByRole("button", { name })
    const boxOf = (name: string) => icon(name).parentElement?.firstElementChild

    it("copies the command and the configuration, each as its box shows it, from an icon that says which", async () => {
      const clipboard = await listening()
      const command = boxOf("Copy Claude Code command")
      const configuration = boxOf("Copy HTTP configuration")
      expect(command?.tagName).toBe("CODE")
      expect(configuration?.tagName).toBe("PRE")

      await userEvent.click(icon("Copy Claude Code command"))
      expect(clipboard.written).toEqual(["claude mcp add runbooks -- runbooks mcp --app"])
      expect(clipboard.written[0]).toBe(command?.textContent ?? "")
      expect((await within(dialog()).findByRole("status")).textContent).toBe("Copied")

      await userEvent.click(icon("Copy HTTP configuration"))
      expect(clipboard.written).toHaveLength(2)
      expect(clipboard.written[1]).toBe(configuration?.textContent ?? "")
      expect(JSON.parse(clipboard.written[1] ?? "")).toEqual({
        mcpServers: {
          runbooks: {
            type: "http",
            url: URL,
            headersHelper: "cat '/data/it'\\''s here/agent-mcp-headers.json'",
          },
        },
      })
      expect(clipboard.written.join("\n")).not.toContain("Bearer")
    })

    it("says why the clipboard refused a copy, beside the box it came from", async () => {
      const clipboard = await listening()
      clipboard.refuse = true
      await userEvent.click(icon("Copy Claude Code command"))
      const reason = await within(dialog()).findByText("Not copied: denied")
      expect(icon("Copy Claude Code command").parentElement?.contains(reason)).toBe(true)
      expect(icon("Copy HTTP configuration").parentElement?.contains(reason)).toBe(false)
    })

    it("draws no copy icon where no agent can reach the app", async () => {
      const { main, control } = await shown()
      await streamed(main, "WatchSettings", settingsView({ agentAccess: true }))
      act(() => control.open())
      await streamed(main, "WatchAgentListener", quiet({ _tag: "CannotListen", reason: "busy" }))
      expect(within(dialog()).queryAllByRole("button", { name: /^Copy / })).toEqual([])
    })
  })

  it("says nothing of where agents reach the app while access is off", async () => {
    const { main, control } = await shown()
    await streamed(main, "WatchSettings", settingsView({}))
    await streamed(main, "WatchAgentListener", quiet({ _tag: "NotListening" }))
    act(() => control.open())
    expect(dialog().textContent).not.toContain("listen")
    expect(dialog().querySelector("code")).toBeNull()
  })

  it("says why no agent can reach the app, in the dialog and the indicator", async () => {
    const { main, control } = await shown()
    await streamed(main, "WatchSettings", settingsView({ agentAccess: true }))
    const reason = "listen EADDRINUSE: address already in use 127.0.0.1:47821"
    await streamed(main, "WatchAgentListener", quiet({ _tag: "CannotListen", reason }))
    expect(indicator()?.textContent).toContain(
      "AI agent access is on, but no agent can reach the app",
    )
    act(() => control.open())
    expect(dialog().textContent).toContain(`No agent can reach the app: ${reason}`)
    expect(dialog().querySelector("code")).toBeNull()
  })

  it("leaves a switch as it was when the engine does not make the change, and says why until the next change", async () => {
    const answers: unknown[] = [
      { _tag: "ReadOnly", problem: { _tag: "Newer", version: 2 } },
      { _tag: "ReadOnly", problem: { _tag: "Unreadable", reason: "EACCES: permission denied" } },
      fails({
        _tag: "SettingsNotSaved",
        file: "/data/settings.json",
        message: "ENOSPC: no space left",
      }),
      fails({
        _tag: "Forbidden",
        command: "ChangeSettings",
        origin: "person",
        reason: "personOnly",
      }),
    ]
    let answer: () => void = () => {}
    const { main, control } = await shown(
      (payload) =>
        answers.shift() ??
        new Promise((resolve) => {
          answer = () => resolve(saved(payload))
        }),
    )
    await streamed(main, "WatchSettings", settingsView({}))
    act(() => control.open())
    const said: string[] = []
    const user = userEvent.setup()
    for (let i = 0; i < 4; i++) {
      await user.click(enabled())
      await act(() => Bun.sleep(100))
      await waitFor(() => expect(enabled().disabled).toBe(false))
      expect(enabled().checked).toBe(false)
      said.push(within(dialog()).getByText(/as it was|doesn't change it/).textContent ?? "")
    }
    expect(said).toEqual([
      "A newer Runbooks wrote the settings file (settings version 2), so this one doesn't change it.",
      "The settings file can't be read, so Runbooks doesn't change it: EACCES: permission denied",
      "The setting could not be saved, so it is as it was: ENOSPC: no space left",
      "Runbooks can't do that from this window, so the setting is as it was. This is a fault in Runbooks: please report it. Details: ChangeSettings",
    ])
    await user.click(enabled())
    await waitFor(() => expect(enabled().disabled).toBe(true))
    expect(within(dialog()).queryByText(/as it was|doesn't change it/)).toBeNull()
    await act(async () => {
      answer()
      await Bun.sleep(10)
    })
    expect(enabled().checked).toBe(true)
    expect(within(dialog()).queryByText(/as it was|doesn't change it/)).toBeNull()
  })

  it("adds no <style> as it opens, which the CSP would refuse, says it is modal, and closes on a click on its backdrop", async () => {
    const { main, control } = await shown()
    await streamed(main, "WatchSettings", settingsView({}))
    const styles = document.querySelectorAll("style").length
    act(() => control.open())
    expect(dialog().getAttribute("aria-modal")).toBe("true")
    await Bun.sleep(10)
    expect(document.querySelectorAll("style").length).toBe(styles)
    await userEvent.setup().click(screen.getByTestId("agent-access-backdrop"))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(screen.queryByTestId("agent-access-backdrop")).toBeNull()

    const behind = document.body.appendChild(document.createElement("button"))
    try {
      act(() => control.open())
      expect(dialog()).toBeDefined()
      await act(async () => {
        behind.focus()
        await Bun.sleep(10)
      })
      expect(screen.queryByRole("dialog")).toBeNull()
    } finally {
      behind.remove()
    }
  })
})

describe("the dialog's Done", () => {
  it("is below what scrolls, and only closes it", async () => {
    const { main, control } = await shown()
    await streamed(main, "WatchSettings", settingsView({ agentAccess: true }))
    act(() => control.open())
    const done = within(dialog()).getByRole("button", { name: "Done" })
    expect(dialog().querySelector('[data-slot="dialog-body"]')?.contains(done)).toBe(false)
    await userEvent.setup().click(done)
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(changesAsked(main)).toEqual([])
    expect(indicator()).not.toBeNull()
  })

  it("held with Enter presses nothing where the focus goes back to", async () => {
    const { main, control } = await shown()
    await streamed(main, "WatchSettings", settingsView({ agentAccess: true }))
    const opener = screen.getByRole("button", { name: "AI agent access is on" })
    const user = userEvent.setup()
    await user.click(opener)
    const done = within(dialog()).getByRole("button", { name: "Done" })
    act(() => done.focus())
    fireEvent.keyDown(done, { key: "Enter" })
    act(() => control.close())
    await waitFor(() => expect(document.activeElement).toBe(opener))
    expect(fireEvent.keyDown(opener, { key: "Enter", repeat: true })).toBe(false)
    fireEvent.keyUp(opener, { key: "Enter" })
  })
})

describe("the agent access indicator", () => {
  it("shows while access is on, opens the dialog, and its X turns access off", async () => {
    const { main } = await shown()
    expect(indicator()).toBeNull()
    await streamed(main, "WatchSettings", settingsView({ agentAccess: true }))
    expect(indicator()?.getAttribute("role")).toBe("status")
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: "AI agent access is on" }))
    expect(dialog()).toBeDefined()
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())

    await user.click(screen.getByRole("button", { name: "Turn off AI agent access" }))
    expect(changesAsked(main)).toEqual([{ changes: { agentAccess: false } }])
    await waitFor(() => expect(indicator()).toBeNull())
  })

  it("says an agent is connected while the engine says one is acting, with what it last did", async () => {
    const { main } = await shown()
    await streamed(main, "WatchSettings", settingsView({ agentAccess: true }))
    const listening = { _tag: "Listening", url: URL, headersFile: HEADERS_FILE }
    const line = () => indicator()?.querySelector("button")?.textContent
    await streamed(main, "WatchAgentListener", quiet(listening))
    expect(line()).toBe("AI agent access is on")
    await streamed(main, "WatchAgentListener", { listener: listening, agent: { lastAction: null } })
    expect(line()).toBe("AI agent connected")
    await streamed(main, "WatchAgentListener", {
      listener: listening,
      agent: { lastAction: { command: "SetValues", block: "config" } },
    })
    expect(line()).toBe("AI agent connected · Asked to fill in config")
    await streamed(main, "WatchAgentListener", quiet(listening))
    expect(line()).toBe("AI agent access is on")
  })

  it("names each command an agent may last have done, by its block", () => {
    const ofGreet = Schema.decodeSync(AgentAction)
    expect(
      AGENT_ACTIONS.map((command) => actionWords(ofGreet({ command, block: "greet" }))),
    ).toEqual([
      "Opened a runbook",
      "Closed a runbook",
      "Asked to fill in greet",
      "Asked to confirm greet",
      "Asked to run greet",
      "Asked to stop greet",
      "Asked to reset greet",
      "Acted on greet",
    ])
    expect(actionWords(ofGreet({ command: "RunBlock", block: null }))).toBe("Asked to run a step")
  })

  it("is not page text to find in page, nor is the dialog it opens", async () => {
    const { main } = await shown()
    await streamed(main, "WatchSettings", settingsView({ agentAccess: true }))
    await streamed(main, "WatchAgentListener", {
      listener: { _tag: "Listening", url: URL, headersFile: HEADERS_FILE },
      agent: { lastAction: { command: "SetValues", block: "config" } },
    })
    expect(indicator()?.textContent).toContain("AI agent connected")
    expect(findTextRanges(document.body, "agent")).toEqual([])
    await userEvent.setup().click(screen.getByRole("button", { name: /AI agent connected/ }))
    expect(within(dialog()).getAllByText(/agent/i).length).toBeGreaterThan(0)
    expect(findTextRanges(document.body, "agent")).toEqual([])
  })

  it("goes when the settings say access is off, whoever turned it off", async () => {
    const { main } = await shown()
    await streamed(main, "WatchSettings", settingsView({ agentAccess: true }))
    expect(indicator()).not.toBeNull()
    await streamed(main, "WatchSettings", settingsView({ agentAccess: false }))
    expect(indicator()).toBeNull()
  })

  it("says why its X did not turn access off", async () => {
    const { main } = await shown(() =>
      fails({ _tag: "SettingsNotSaved", file: "/data/settings.json", message: "EROFS: read-only" }),
    )
    await streamed(main, "WatchSettings", settingsView({ agentAccess: true }))
    await userEvent.setup().click(screen.getByRole("button", { name: "Turn off AI agent access" }))
    await waitFor(() =>
      expect(indicator()?.textContent).toContain(
        "The setting could not be saved, so it is as it was: EROFS: read-only",
      ),
    )
  })
})

describe("the Header menu's AI Agent Access… item", () => {
  it("opens the dialog, after Custom CA Certificate… in the menu's last section, and from the palette on agent", async () => {
    const user = userEvent.setup()
    const main = fakeMain(
      (tag) => {
        if (tag === "ListSessions") return []
        return tag === "ListSavedSessions" ? { sessions: [], more: false } : undefined
      },
      new Set(["Events", "WatchSettings", "WatchAgentListener", "WatchWindowCommands"]),
    )
    const opened = Effect.runSync(Scope.make())
    scope = opened
    const engine = Effect.runSync(Scope.provide(makeEngineClient(main.bridge), opened))
    const control = agentAccessOf(engine)
    const commands = makeWindowCommands(
      engine,
      pageSources({ customCa: makeDialogOpener(), agentAccess: control, version: "0.31.0" }),
    )
    render(
      <>
        <App engine={engine} commands={commands} version="0.31.0" />
        <AgentAccess control={control} />
      </>,
    )
    await screen.findByRole("heading", { name: "Open a runbook to get started." })
    await user.click(screen.getByRole("button", { name: "Menu" }))
    const items = [
      ...screen.getByRole("menu").querySelectorAll("[role=menuitem], [role=separator]"),
    ].map((each) => each.textContent || "separator")
    const at = items.indexOf("AI Agent Access…")
    expect(items.slice(at - 2, at + 2)).toEqual([
      "separator",
      "Custom CA Certificate…",
      "AI Agent Access…",
      "separator",
    ])
    await user.click(screen.getByRole("menuitem", { name: "AI Agent Access…" }))
    await waitFor(() => expect(dialog()).toBeDefined())
    await user.keyboard("{Escape}")
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "AI Agent Access" })).toBeNull(),
    )

    await user.keyboard("{Control>}k{/Control}")
    await user.keyboard("agent")
    expect(
      within(screen.getByRole("dialog", { name: "Command Palette" }))
        .queryAllByRole("option")
        .map((option) => option.textContent)[0],
    ).toBe("AI Agent Access…")
    await user.keyboard("{Enter}")
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "AI Agent Access" }) !== null).toBe(true),
    )
    await user.keyboard("{Escape}")
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "AI Agent Access" }) === null).toBe(true),
    )
  })
})
