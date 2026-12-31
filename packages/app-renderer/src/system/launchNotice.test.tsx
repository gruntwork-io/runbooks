import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { StrictMode } from "react"
import { INVISIBLE_CHARACTER, type LaunchNotice } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fails, fakeMain } from "../fakeMain.ts"
import { installClipboard, installDom } from "../testDom.ts"
import { quickTimers } from "../test-utils/quickTimers.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { App } = await import("../app.tsx")
const { agentAccessOf } = await import("../agentAccess/control.ts")
const { pageSources } = await import("../pageSources.ts")
const { makeWindowCommands } = await import("../palette/windowCommands.ts")
const { makeDialogOpener } = await import("./customCaDialog.tsx")
quickTimers()

type NotOpened = Extract<LaunchNotice, { _tag: "NotOpened" }>

const notOpened = (over: Partial<NotOpened> = {}): NotOpened => ({
  _tag: "NotOpened",
  name: "new-service",
  from: "/work/new-service/runbook.mdx",
  reason: { _tag: "Missing" },
  retry: "offered",
  ...over,
})

const error = (line: number, message: string, file = "/work/new-service/runbook.mdx") => ({
  _tag: "ConfigError" as const,
  code: "badProp" as const,
  message,
  location: { file, span: { start: { line, column: 1 }, end: { line, column: 2 } } },
})

const invalid = (errors: ReturnType<typeof error>[], count = errors.length, over = {}) =>
  notOpened({
    runbook: "/work/new-service/runbook.mdx",
    reason: { _tag: "Invalid", errors: errors as never, count },
    ...over,
  })

let scope: Scope.Closeable | undefined
afterEach(async () => {
  cleanup()
  if (scope !== undefined) await Effect.runPromise(Scope.close(scope, Exit.void))
  scope = undefined
})

async function launched(first: LaunchNotice | null, sendFails = false) {
  let held: LaunchNotice | null = first
  const main = fakeMain(
    (tag) => {
      if (tag === "ListSessions") return []
      if (tag === "ListSavedSessions") return { sessions: [], more: false }
      if (tag === "GetLaunchNotice") return held
      if (tag === "SendAppCommand")
        return sendFails
          ? fails({
              _tag: "Forbidden",
              command: "SendAppCommand",
              origin: "person",
              reason: "personOnly",
            })
          : null
      return undefined
    },
    new Set(["Events", "WatchSettings", "WatchAgentListener", "WatchWindowCommands"]),
  )
  const opened = Effect.runSync(Scope.make())
  scope = opened
  const engine = Effect.runSync(Scope.provide(makeEngineClient(main.bridge), opened))
  const commands = makeWindowCommands(
    engine,
    pageSources({
      customCa: makeDialogOpener(),
      agentAccess: agentAccessOf(engine),
      version: "0.31.0",
    }),
  )
  render(
    <StrictMode>
      <App engine={engine} commands={commands} version="0.31.0" />
    </StrictMode>,
  )
  await screen.findByRole("heading", { name: "Open a runbook to get started." })
  const change = async (notice: LaunchNotice | null) => {
    held = notice
    await act(async () => {
      main.stream("WatchWindowCommands", [{ command: "launchNotice" }])
      await new Promise<void>((done) => {
        setTimeout(done, 20)
      })
    })
  }
  const sent = () =>
    main.asked
      .filter(({ tag }) => tag === "SendAppCommand")
      .map(({ payload }) => (payload as { command: string }).command)
  return { main, commands, change, sent }
}

const dialog = () => screen.findByRole("dialog", { name: /open/i })
const button = (within_: HTMLElement, name: string | RegExp) =>
  within(within_).getByRole("button", { name })
const focused = () => document.activeElement?.textContent
const longerThanAnnounced = () =>
  act(
    () =>
      new Promise<void>((done) => {
        setTimeout(done, 150)
      }),
  )

describe("the dialog for a runbook that can't be opened", () => {
  it("shows none when the launch's runbook opened, or the launch named none", async () => {
    const { main } = await launched(null)
    await waitFor(() => expect(main.asked.some(({ tag }) => tag === "GetLaunchNotice")).toBe(true))
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("says the title, the reason and the path, with Try again focused, and tells main once it is closed", async () => {
    const { sent } = await launched(notOpened())
    const shown = await dialog()
    expect(within(shown).getByRole("heading").textContent).toBe("Can't open new-service")
    expect(shown.textContent).toContain(
      "Nothing is at /work/new-service/runbook.mdx. It may have been moved, renamed or deleted.",
    )
    await waitFor(() => expect(focused()).toBe("Try again"))
    await userEvent.setup().click(button(shown, "Close"))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(sent()).toEqual(["closeLaunchNotice"])
    // Back at the start screen's first button.
    expect(document.activeElement).toBe(document.querySelector("main button"))
  })

  it.each([
    [{ _tag: "NoRunbookInFolder" }, "This folder has no runbook.mdx. Open a folder that has one"],
    [{ _tag: "NotARunbook" }, "This isn't a runbook. A runbook is a .mdx or .md file"],
    [{ _tag: "Unreadable", message: "EACCES" }, "Runbooks can't read /work/x: EACCES"],
    [{ _tag: "UnknownFolder" }, "Runbooks can't tell which folder /work/x is in."],
    [{ _tag: "AgentHasIt" }, "An AI agent has this session open, so it can't be opened here."],
    [{ _tag: "Busy" }, "It is still opening or closing. Try again in a moment."],
    [
      { _tag: "SessionsUnreadable", message: "disk" },
      "Runbooks can't read your saved sessions: disk",
    ],
    [{ _tag: "Remote", message: "The repository wasn't found." }, "The repository wasn't found."],
    [
      { _tag: "Failed", message: "boom" },
      "Something in Runbooks failed. Try again; if it happens again, report an issue. Details: boom",
    ],
  ] as const)("says why for %j", async (reason, text) => {
    await launched(notOpened({ from: "/work/x", reason }))
    expect((await dialog()).textContent).toContain(text)
  })

  it("says a session that is no longer saved, with Close alone, which has the focus", async () => {
    const { change } = await launched(null)
    await change({ _tag: "NotOpened", reason: { _tag: "NotSaved" }, retry: "none" })
    const shown = await dialog()
    expect(within(shown).getByRole("heading").textContent).toBe("Can't open this session")
    expect(shown.textContent).toContain("It is no longer saved.")
    expect(within(shown).getAllByRole("button")).toHaveLength(1)
    await waitFor(() => expect(focused()).toBe("Close"))
  })

  it("calls a web address it can't name a runbook, not a session", async () => {
    await launched({
      _tag: "NotOpened",
      remote: true,
      reason: { _tag: "Remote", message: "It has a later @." },
      retry: "offered",
    })
    const shown = await dialog()
    expect(within(shown).getByRole("heading").textContent).toBe("Can't open this runbook")
    expect(shown.textContent).toContain("It has a later @.")
  })

  it("lists each error at its line, naming another file, and counts those it doesn't list", async () => {
    await launched(
      invalid(
        [
          error(11, "one"),
          error(3, "two", "/work/new-service/part.mdx"),
          { ...error(1, "there are more"), rest: 20 } as never,
        ],
        120,
      ),
    )
    const shown = await dialog()
    expect(shown.textContent).toContain(
      "This runbook has 120 errors. Fix them and save, then try again.",
    )
    const rows = within(within(shown).getByRole("list", { name: "Errors" })).getAllByRole(
      "listitem",
    )
    expect(rows.map((row) => row.textContent)).toEqual([
      "runbook.mdx, line 11one",
      "part.mdx, line 3two",
    ])
    expect(shown.textContent).toContain("And 20 more.")
  })

  it("says the runbook has an error, and lists it under the boilerplate.yml it is in", async () => {
    await launched(invalid([error(2, "too long", "/work/new-service/vars/boilerplate.yml")]))
    const shown = await dialog()
    expect(shown.textContent).toContain(
      "This runbook has 1 error. Fix it and save the file, then try again.",
    )
    const errors = within(shown).getByRole("list", { name: "Errors" })
    expect(errors.textContent).toBe("vars/boilerplate.yml, line 2too long")
  })

  it("tells two files of one name apart, names the runbook's own row, and copies the whole paths", async () => {
    await launched(
      invalid([
        error(5, "one"),
        error(2, "two", "/work/new-service/templates/vpc/boilerplate.yml"),
        error(2, "two", "/work/new-service/templates/db/boilerplate.yml"),
      ]),
    )
    const shown = await dialog()
    expect(shown.textContent).toContain("This runbook has 3 errors.")
    const rows = within(within(shown).getByRole("list", { name: "Errors" })).getAllByRole(
      "listitem",
    )
    expect(rows.map((row) => row.textContent)).toEqual([
      "runbook.mdx, line 5one",
      "templates/vpc/boilerplate.yml, line 2two",
      "templates/db/boilerplate.yml, line 2two",
    ])
    const copied = installClipboard()
    await userEvent.setup({ writeToClipboard: false }).click(button(shown, "Copy errors"))
    await waitFor(() =>
      expect(copied).toEqual([
        [
          "/work/new-service/runbook.mdx",
          "/work/new-service/runbook.mdx:5:1: one",
          "/work/new-service/templates/vpc/boilerplate.yml:2:1: two",
          "/work/new-service/templates/db/boilerplate.yml:2:1: two",
        ].join("\n"),
      ]),
    )
  })

  it("asks for the URL to be fixed where it is, not for a file to be saved", async () => {
    await launched(invalid([error(1, "one")], 1, { remote: true, from: "https://example.com/r" }))
    const shown = await dialog()
    expect(shown.textContent).toContain(
      "The runbook at this URL has 1 error. Once it is fixed there, try again.",
    )
    expect(shown.textContent).not.toContain("save the file")
  })

  it("copies the path and each error on a line of its own", async () => {
    await launched(invalid([error(11, "one"), error(12, "two")]))
    const copied = installClipboard()
    await userEvent.setup({ writeToClipboard: false }).click(button(await dialog(), "Copy errors"))
    await waitFor(() =>
      expect(copied).toEqual([
        "/work/new-service/runbook.mdx\n/work/new-service/runbook.mdx:11:1: one\n/work/new-service/runbook.mdx:12:1: two",
      ]),
    )
    expect(button(await dialog(), "Copied")).toBeDefined()
  })

  const NAMED = { name: "n\u202Eame", from: "/w/p\u202Eath" }
  const MESSAGE = "a\u202Eb"
  const because = (reason: NotOpened["reason"]) => notOpened({ ...NAMED, reason })

  it.each<[string, LaunchNotice, ReadonlyArray<string>]>([
    [
      "errors",
      invalid([error(1, MESSAGE, "/w/f\u202Eile")], 1, NAMED),
      ["Can't open n[U+202E]ame", "/w/f[U+202E]ile, line 1a[U+202E]b", "/w/p[U+202E]ath"],
    ],
    ["nothing there", because({ _tag: "Missing" }), ["Nothing is at /w/p[U+202E]ath."]],
    [
      "a file it can't read",
      because({ _tag: "Unreadable", message: MESSAGE }),
      ["Runbooks can't read /w/p[U+202E]ath: a[U+202E]b"],
    ],
    [
      "a folder it can't tell",
      because({ _tag: "UnknownFolder" }),
      ["Runbooks can't tell which folder /w/p[U+202E]ath is in."],
    ],
    [
      "saved sessions it can't read",
      because({ _tag: "SessionsUnreadable", message: MESSAGE }),
      ["Runbooks can't read your saved sessions: a[U+202E]b"],
    ],
    ["a URL", because({ _tag: "Remote", message: MESSAGE }), ["a[U+202E]b"]],
    ["a failure", because({ _tag: "Failed", message: MESSAGE }), ["Details: a[U+202E]b"]],
    [
      "the first of several opened",
      { _tag: "OpenedFirst", files: 2, runbook: NAMED.from },
      ["It opened /w/p[U+202E]ath."],
    ],
  ])("marks each character a reader doesn't see: %s", async (_, notice, said) => {
    await launched(notice)
    const shown = await dialog()
    for (const each of said) expect(shown.textContent).toContain(each)
    expect(document.body.innerHTML).not.toMatch(INVISIBLE_CHARACTER)
  })

  it("has only Try again off while it tries, and tries once for a held Enter", async () => {
    const { sent, change } = await launched(notOpened())
    const shown = await dialog()
    await waitFor(() => expect(focused()).toBe("Try again"))
    const again = button(shown, "Try again")
    const user = userEvent.setup()
    await user.keyboard("{Enter}")
    fireEvent.keyDown(again, { key: "Enter", repeat: true })
    fireEvent.click(again)
    expect(sent()).toEqual(["retryLaunch"])
    expect(again.getAttribute("aria-disabled")).toBe("true")
    expect(button(shown, "Close").hasAttribute("disabled")).toBe(false)
    await change(notOpened({ reason: { _tag: "Busy" } }))
    expect(again.getAttribute("aria-disabled")).toBe("false")
    expect(document.activeElement).toBe(again)
    await change(null)
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  })

  it("still has Try again off, and the focus on it, on a page loaded while it tries", async () => {
    const { sent } = await launched(notOpened({ retry: "running" }))
    const again = button(await dialog(), "Try again")
    await waitFor(() => expect(document.activeElement).toBe(again))
    expect(again.getAttribute("aria-disabled")).toBe("true")
    fireEvent.click(again)
    expect(sent()).toEqual([])
  })

  it("says each try that fails once, even in the same words, and neither the try nor the first text", async () => {
    const { change } = await launched(notOpened())
    const shown = await dialog()
    const region = within(shown).getByRole("status")
    const heard: string[] = []
    new MutationObserver(() => {
      if (region.textContent) heard.push(region.textContent)
    }).observe(region, { childList: true, characterData: true, subtree: true })
    await longerThanAnnounced()
    expect(shown.querySelector('[aria-live="polite"]')).toBeNull()
    const text =
      "Nothing is at /work/new-service/runbook.mdx. It may have been moved, renamed or deleted."
    for (const times of [1, 2]) {
      await change(notOpened({ retry: "running" }))
      await longerThanAnnounced()
      expect(heard).toHaveLength(times - 1)
      await change(notOpened())
      await longerThanAnnounced()
      expect(heard).toEqual(Array.from({ length: times }, () => text))
    }
    await change(notOpened({ reason: { _tag: "Busy" } }))
    await longerThanAnnounced()
    expect(heard).toEqual([text, text, "It is still opening or closing. Try again in a moment."])
  })

  it("says a change to the errors with the first one's place, once, when their count is the same", async () => {
    const { change } = await launched(invalid([error(11, "one")]))
    const region = within(await dialog()).getAllByRole("status")[0] as HTMLElement
    const heard: string[] = []
    new MutationObserver(() => {
      if (region.textContent) heard.push(region.textContent)
    }).observe(region, { childList: true, characterData: true, subtree: true })
    for (const message of ["one", "a\u202Eb", "a\u202Eb"]) {
      await change(invalid([error(11, message)]))
      await longerThanAnnounced()
    }
    expect(heard).toEqual([
      "This runbook has 1 error. Fix it and save the file, then try again. runbook.mdx, line 11: a[U+202E]b",
    ])
  })

  it("says Copied, and not the button's own words again", async () => {
    await launched(invalid([error(11, "one")]))
    installClipboard()
    const shown = await dialog()
    const said = () =>
      within(shown)
        .getAllByRole("status")
        .map((region) => region.textContent)
    expect(said()).toEqual(["", ""])
    expect(shown.querySelector("[aria-live]")).toBeNull()
    await userEvent.setup({ writeToClipboard: false }).click(button(shown, "Copy error"))
    await waitFor(() => expect(said()).toContain("Copied"))
    await waitFor(() => expect(button(shown, "Copy error")).toBeDefined(), { timeout: 5000 })
    expect(said()).toEqual(["", ""])
  })

  it("says it failed, with Try again, when the engine refuses the retry", async () => {
    await launched(notOpened(), true)
    const shown = await dialog()
    await userEvent.setup().click(button(shown, "Try again"))
    await waitFor(() => expect(shown.textContent).toContain("Something in Runbooks failed."))
    expect(button(shown, "Try again").getAttribute("aria-disabled")).toBe("false")
  })

  it("stays through a click beside it and focus sent elsewhere, and closes on Escape", async () => {
    const { sent } = await launched(notOpened())
    await dialog()
    const user = userEvent.setup()
    await user.click(screen.getByTestId("cannot-open-backdrop"))
    act(() => screen.getByRole("main", { hidden: true }).querySelector("button")?.focus())
    expect(screen.getByRole("dialog")).toBeDefined()
    expect(sent()).toEqual([])
    await waitFor(() =>
      expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true),
    )
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(sent()).toEqual(["closeLaunchNotice"])
  })

  it("closes the palette as it opens, and no window command runs over it", async () => {
    const { commands, change } = await launched(null)
    act(() => void commands.run("commandPalette"))
    expect(commands.palette.get()).toBe(true)
    await change(notOpened())
    await dialog()
    expect(commands.palette.get()).toBe(false)
    expect(commands.run("commandPalette")).toBe(false)
    expect(commands.run("openFromUrl")).toBe(false)
  })

  it("comes up over Open from URL, which keeps its text and has the focus after", async () => {
    const { commands, change } = await launched(null)
    const user = userEvent.setup()
    act(() => void commands.run("openFromUrl"))
    const url = await screen.findByRole<HTMLInputElement>("textbox", { name: "Runbook URL" })
    await user.type(url, "https://github.com/acme/runbooks")
    await change(notOpened())
    const shown = await screen.findByRole("dialog", { name: /Can't open/ })
    await waitFor(() => expect(focused()).toBe("Try again"))
    await user.click(button(shown, "Close"))
    await waitFor(() => expect(document.activeElement).toBe(url))
    expect(screen.queryByRole("dialog", { name: /Can't open/ })).toBeNull()
    expect(url.value).toBe("https://github.com/acme/runbooks")
  })

  it("closes the header's menu as it opens", async () => {
    const { commands, change } = await launched(null)
    act(() => commands.setMenu(true))
    await change(notOpened())
    await dialog()
    expect(commands.menu.get()).toBe(false)
  })

  it("then says how many more couldn't be opened, or that it opened the first of several", async () => {
    const { change } = await launched({ _tag: "OthersNotOpened", count: 2 })
    let shown = await dialog()
    expect(within(shown).getByRole("heading").textContent).toBe(
      "2 more runbooks couldn't be opened",
    )
    expect(shown.textContent).toContain("Open them one at a time to see why.")
    await change({ _tag: "OpenedFirst", files: 3, runbook: "/work/one.mdx" })
    shown = await dialog()
    expect(within(shown).getByRole("heading").textContent).toBe("Opened the first of 3 files")
    expect(shown.textContent).toContain(
      "Runbooks opens one runbook at a time. It opened /work/one.mdx.",
    )
    expect(within(shown).getAllByRole("button")).toHaveLength(1)
  })

  it("says one more couldn't be opened in the singular, with Close alone", async () => {
    await launched({ _tag: "OthersNotOpened", count: 1 })
    const shown = await dialog()
    expect(within(shown).getByRole("heading").textContent).toBe("1 more runbook couldn't be opened")
    expect(shown.textContent).toContain("Open it again to see why.")
    expect(within(shown).getAllByRole("button")).toHaveLength(1)
    expect(within(shown).getByRole("button", { name: "Close" })).toBeDefined()
  })

  it("says only the first of the dropped files was tried", async () => {
    await launched(notOpened({ dropped: 3 }))
    expect((await dialog()).textContent).toContain(
      "You dropped 3 files. Runbooks opens one at a time, so it tried only the first.",
    )
  })
})
