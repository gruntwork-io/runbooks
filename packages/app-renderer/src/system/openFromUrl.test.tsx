import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { makeEngineClient } from "../engine.ts"
import { type FakeMain, dies, fails, fakeMain } from "../fakeMain.ts"
import { installDom } from "../testDom.ts"
import { quickTimers } from "../test-utils/quickTimers.ts"

const uninstall = installDom()
afterAll(uninstall)
const { App } = await import("../app.tsx")
const { makeWindowCommands } = await import("../palette/windowCommands.ts")
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
quickTimers()

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
  await new Promise((resolve) => {
    setTimeout(resolve, 10)
  })
})

const STREAMS = new Set(["Events", "WatchSettings", "WatchWindowCommands"])
const WELCOME = "Open a runbook to get started."

const mainOpening = (opening: (source: string) => unknown = () => null) =>
  fakeMain((tag, payload) => {
    if (tag === "ListSessions") return []
    if (tag === "ListSavedSessions") return { sessions: [], more: false }
    if (tag === "OpenFromUrl") return opening((payload as { readonly source: string }).source)
    return undefined
  }, STREAMS)

async function windowOver(main: FakeMain) {
  const user = userEvent.setup()
  const scope = await Effect.runPromise(Scope.make())
  scopes.push(scope)
  const engine = await Effect.runPromise(Scope.provide(makeEngineClient(main.bridge), scope))
  render(<App engine={engine} commands={makeWindowCommands(engine)} version="0.31.0" />)
  await screen.findByRole("heading", { name: WELCOME })
  return user
}

async function sendWindow(main: FakeMain, command: string) {
  await waitFor(() =>
    expect(main.asked.some(({ tag }) => tag === "WatchWindowCommands")).toBe(true),
  )
  await act(async () => {
    main.stream("WatchWindowCommands", [{ command }])
    await new Promise((resolve) => {
      setTimeout(resolve, 10)
    })
  })
}

const dialog = () => screen.queryByRole("dialog", { name: "Open from URL" })
const field = () => screen.getByRole("textbox", { name: "Runbook URL" })
const openButton = () => screen.getByRole("button", { name: /^(Open|Downloading…)$/ })

const sources = (main: FakeMain) =>
  main.asked.flatMap(({ tag, payload }) =>
    tag === "OpenFromUrl" ? [(payload as { readonly source: string }).source] : [],
  )

async function opened(main: FakeMain) {
  const user = await windowOver(main)
  await sendWindow(main, "openFromUrl")
  await waitFor(() => expect(dialog()).not.toBeNull())
  return user
}

describe("the Open from URL dialog", () => {
  it("opens on File > Open from URL…, saying what to paste, its field focused and empty, and Escape closes it", async () => {
    const main = mainOpening()
    const user = await opened(main)
    const shown = within(dialog() as HTMLElement)
    const source = shown.getByText("github.com/org/repo//path?ref=main")
    expect(source.parentElement?.textContent).toBe(
      "Paste a link to a runbook on GitHub or GitLab: its folder, or its runbook.mdx file.A go-getter source works too, such as github.com/org/repo//path?ref=main.",
    )
    await waitFor(() => expect(document.activeElement).toBe(field()))
    expect(field()).toHaveProperty("value", "")
    expect(field().getAttribute("placeholder")).toBe(
      "https://github.com/org/repo/tree/main/path/to/runbook",
    )
    expect(openButton()).toHaveProperty("disabled", true)
    await user.keyboard("{Escape}")
    await waitFor(() => expect(dialog()).toBeNull())
    expect(sources(main)).toEqual([])
  })

  it("keeps what is typed, and starts nothing, on the Escape or the Enter of an unfinished composition", async () => {
    const main = mainOpening()
    const user = await opened(main)
    await waitFor(() => expect(document.activeElement).toBe(field()))
    await user.keyboard("gitlab.acme.dev/x")
    for (const key of ["Escape", "Enter"]) fireEvent.keyDown(field(), { key, isComposing: true })
    expect(field()).toHaveProperty("value", "gitlab.acme.dev/x")
    expect(sources(main)).toEqual([])
    await user.keyboard("{Enter}")
    expect(sources(main)).toEqual(["gitlab.acme.dev/x"])
  })

  it("closes on the plain Escape that follows the Escape of an unfinished composition", async () => {
    const user = await opened(mainOpening())
    await waitFor(() => expect(document.activeElement).toBe(field()))
    fireEvent.keyDown(field(), { key: "Escape", isComposing: true })
    expect(screen.queryByRole("dialog")).not.toBeNull()
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  })

  it("opens from the welcome screen's Open from URL", async () => {
    const user = await windowOver(mainOpening())
    await user.click(screen.getByRole("button", { name: /^Open from URL/ }))
    await waitFor(() => expect(dialog()).not.toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(field()))
  })

  it("opens from the palette's Open from URL…, listed under Runbook after Open Runbook… with File > Open from URL…'s shortcut", async () => {
    const user = await windowOver(mainOpening())
    await user.keyboard("{Control>}k{/Control}")
    const palette = screen.getByRole("dialog", { name: "Command Palette" })
    const rows = within(palette)
      .getAllByRole("option")
      .map((option) => option.textContent)
    const at = rows.indexOf("Open Runbook…Ctrl+O")
    expect(rows[at + 1]).toBe("Open from URL…Ctrl+Shift+O")
    await user.keyboard("gitlab{Enter}")
    await waitFor(() => expect(dialog()).not.toBeNull())
    expect(screen.queryByRole("dialog", { name: "Command Palette" })).toBeNull()
  })

  it("sends main the link without its spaces, on Open or Enter, says Downloading… until main answers, then closes", async () => {
    let answer: (value: unknown) => void = () => {}
    const main = mainOpening(
      () =>
        new Promise((resolve) => {
          answer = resolve
        }),
    )
    const user = await opened(main)
    await user.type(field(), "   ")
    expect(openButton()).toHaveProperty("disabled", true)
    await user.keyboard("{Enter}")
    await user.type(field(), "github.com/org/repo//runbooks/vpc ")
    await user.click(openButton())
    await waitFor(() => expect(sources(main)).toEqual(["github.com/org/repo//runbooks/vpc"]))
    expect(openButton().textContent).toBe("Downloading…")
    expect(openButton()).toHaveProperty("disabled", true)
    expect(field()).toHaveProperty("disabled", true)
    answer(null)
    await waitFor(() => expect(dialog()).toBeNull())

    await sendWindow(main, "openFromUrl")
    await waitFor(() => expect(dialog()).not.toBeNull())
    expect(field()).toHaveProperty("value", "")
    await user.type(field(), "github.com/org/other{Enter}")
    await waitFor(() =>
      expect(sources(main)).toEqual(["github.com/org/repo//runbooks/vpc", "github.com/org/other"]),
    )
  })

  it("shows main's words for a source it can't open under the field until the field changes, and Open sends it again", async () => {
    const main = mainOpening((source) =>
      fails({
        _tag: "RemoteSourceError",
        url: source,
        message:
          "unsupported URL format: use a GitHub or GitLab link to a runbook directory or runbook.mdx",
      }),
    )
    const user = await opened(main)
    await user.type(field(), "not a url{Enter}")
    const alert = await screen.findByRole("alert")
    expect(alert.textContent).toBe(
      "unsupported URL format: use a GitHub or GitLab link to a runbook directory or runbook.mdx",
    )
    expect(dialog()).not.toBeNull()
    expect(openButton().textContent).toBe("Open")
    expect(field()).toHaveProperty("disabled", false)
    await user.type(field(), "!")
    expect(screen.queryByRole("alert")).toBeNull()
    await user.click(openButton())
    await screen.findByRole("alert")
    await act(() => Bun.sleep(100))
    expect(sources(main)).toEqual(["not a url", "not a url!"])
  })

  it("says a link over 4096 characters is too long and sends main nothing, and sends one of 4096", async () => {
    const main = mainOpening()
    const user = await opened(main)
    const longest = `github.com/org/repo//${"a".repeat(4096 - "github.com/org/repo//".length)}`
    await user.click(field())
    await user.paste(`${longest}b`)
    await user.keyboard("{Enter}")
    expect((await screen.findByRole("alert")).textContent).toBe(
      "A link is at most 4096 characters; this one has 4097.",
    )
    expect(sources(main)).toEqual([])
    expect(field()).toHaveProperty("disabled", false)
    await user.keyboard("{Backspace}")
    expect(screen.queryByRole("alert")).toBeNull()
    await user.keyboard("{Enter}")
    await waitFor(() => expect(sources(main)).toEqual([longest]))
  })

  it("counts a link's length without the spaces around it, and sends a 4096-character one with them", async () => {
    const main = mainOpening()
    const user = await opened(main)
    const longest = `github.com/org/repo//${"a".repeat(4096 - "github.com/org/repo//".length)}`
    await user.click(field())
    await user.paste(`  ${longest}  `)
    await user.keyboard("{Enter}")
    await waitFor(() => expect(sources(main)).toEqual([longest]))
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("says so when the engine refuses or fails, rather than main's words", async () => {
    let answers = [
      fails({ _tag: "Forbidden", command: "OpenFromUrl", origin: "agent", reason: "personOnly" }),
      dies({ name: "Error", message: "boom" }),
    ]
    const main = mainOpening(() => {
      const [next, ...rest] = answers
      answers = rest
      return next
    })
    const user = await opened(main)
    await user.type(field(), "github.com/org/repo{Enter}")
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Runbooks can't do that from this window, so nothing was opened. This is a fault in Runbooks: please report it. Details: OpenFromUrl",
    )
    await user.click(openButton())
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toStartWith(
        "Something in Runbooks failed, so nothing was opened. Quit and open it again;",
      ),
    )
  })

  it("stops the clone on Cancel: main hears the request interrupted, and its late answer shows nothing", async () => {
    let answer: (value: unknown) => void = () => {}
    const main = mainOpening(
      () =>
        new Promise((resolve) => {
          answer = resolve
        }),
    )
    const user = await opened(main)
    await user.type(field(), "github.com/org/slow{Enter}")
    await waitFor(() => expect(sources(main)).toEqual(["github.com/org/slow"]))
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(dialog()).toBeNull())
    await waitFor(() => expect(main.interrupted).toEqual(["OpenFromUrl"]))
    answer(fails({ _tag: "RemoteSourceError", url: "github.com/org/slow", message: "too late" }))

    await sendWindow(main, "openFromUrl")
    await waitFor(() => expect(dialog()).not.toBeNull())
    await act(() => Bun.sleep(20))
    expect(screen.queryByRole("alert")).toBeNull()
    expect(field()).toHaveProperty("value", "")
    expect(openButton().textContent).toBe("Open")
  })
})
