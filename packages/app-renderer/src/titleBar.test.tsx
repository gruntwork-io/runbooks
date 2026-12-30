import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { Effect, Exit, Schema, Scope } from "effect"
import {
  BlockView,
  DocumentView,
  type EngineClient,
  SessionId,
  SessionSummary,
  type ShownView,
} from "@runbooks/core/protocol"
import { PathCopyingContext } from "@runbooks/ui/copy-path"
import { makeEngineClient } from "./engine.ts"
import { fails, fakeMain, type FakeMain } from "./fakeMain.ts"
import { FollowingContext } from "./following.ts"
import { type Live, makeLiveStore } from "./live.ts"
import { makeSessionFolderStore } from "./sessionFolder.ts"
import { fakeFollowing } from "./test-utils/fakeFollowing.ts"
import { quickTimers } from "./test-utils/quickTimers.ts"
import { installClipboard, installDom } from "./testDom.ts"
import { withCanRun } from "./test-utils/canRun.ts"

const uninstall = installDom()
afterAll(uninstall)
const { RunbookTitle, TitleBar } = await import("./titleBar.tsx")
const { makeSessionRequests } = await import("./sessions/requests.ts")
const { agentAccessOf } = await import("./agentAccess/control.ts")
const { pageSources } = await import("./pageSources.ts")
const { makeWindowCommands, WindowCommandsContext } = await import("./palette/windowCommands.ts")
const { makeDialogOpener } = await import("./system/customCaDialog.tsx")
const { pathCopying } = await import("./system/pathCopying.ts")
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")

const SESSION = Schema.decodeSync(SessionId)("0199a5c2-7e3b-7c4d-9a1f-3b2c4d5e6f70")
const summary = Schema.decodeUnknownSync(SessionSummary)({
  session: SESSION,
  name: "brave-badger",
  path: "/work/deploy/runbook.mdx",
  blocks: 0,
  openedBy: "person",
})

const FOLDER = `/data/v1/sessions/${SESSION}`

quickTimers()
const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
})

/** Expects `done` to come true `millis` from now, on the page's clock: a look sees it a few milliseconds late. */
const comesAfter = async (millis: number, done: () => boolean) => {
  const from = Date.now()
  await waitFor(() => expect(done()).toBe(true), { timeout: 2 * millis + 1_000 })
  expect(Date.now() - from).toBeWithin(millis - 5, millis + 5)
}

const clientOf = async (main: FakeMain): Promise<EngineClient> => {
  const scope = await Effect.runPromise(Scope.make())
  scopes.push(scope)
  return Effect.runPromise(Scope.provide(makeEngineClient(main.bridge), scope))
}

const SPAN = { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } }

const documentOf = (
  blocks: ReadonlyArray<Record<string, unknown>> = [],
  children: ReadonlyArray<Record<string, unknown>> = blocks.map((block) => ({
    type: "block",
    index: block["index"],
    children: [],
  })),
) =>
  Schema.decodeUnknownSync(DocumentView)({
    hash: `sha256:${"0".repeat(64)}`,
    tree: { type: "root", children },
    blocks,
    warnings: [],
  })

const barOf = async (
  main: FakeMain,
  live: Partial<Live> = {},
  {
    path = summary.path,
    document = documentOf(),
    folder = FOLDER,
  }: { path?: string; document?: DocumentView; folder?: string | null } = {},
) => {
  const store = makeLiveStore()
  store.set({ blocks: new Map(), ...live })
  const sessionFolder = makeSessionFolderStore()
  if (folder !== null) sessionFolder.set(folder)
  const following = fakeFollowing({ live: store, sessionFolder })
  const engine = await clientOf(main)
  const commands = makeWindowCommands(
    engine,
    pageSources({
      customCa: makeDialogOpener(),
      agentAccess: agentAccessOf(engine),
      version: "0.31.0",
    }),
  )
  const requests = commands.sessions
  commands.publish("navigation", {
    pages: undefined,
    showHidden: () => false,
  })
  const shown = render(
    <WindowCommandsContext value={commands}>
      <PathCopyingContext value={pathCopying("linux")}>
        <FollowingContext value={following}>
          <RunbookTitle
            commands={commands}
            engine={engine}
            session={{ ...summary, path }}
            document={document}
            requests={requests}
          />
        </FollowingContext>
      </PathCopyingContext>
    </WindowCommandsContext>,
  )
  return { store, shown, requests, commands }
}

const renaming = (answer: (name: string) => unknown = (name) => ({ _tag: "Renamed", name })) =>
  fakeMain((tag, payload) =>
    tag === "RenameSession" ? answer((payload as { name: string }).name) : undefined,
  )

const renames = (main: FakeMain) =>
  main.asked.filter(({ tag }) => tag === "RenameSession").map(({ payload }) => payload)

const field = () => screen.getByRole("textbox", { name: "Session name" })
const nameButton = () => screen.getByTestId("session-name")
const sessionButton = () => screen.getByRole("button", { name: /^Session / })
/** The menu opens once its recent sessions are listed. */
const menuOpen = () => screen.findByRole("menuitem", { name: "Rename Session" })
const openMenu = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(sessionButton())
  await menuOpen()
}
const choose = async (user: ReturnType<typeof userEvent.setup>, item: string) => {
  await openMenu(user)
  await user.click(screen.getByRole("menuitem", { name: item }))
}
const rename = async (user: ReturnType<typeof userEvent.setup>) => {
  await choose(user, "Rename Session")
  await waitFor(() => expect(document.activeElement).toBe(field()))
}
const closed = () => waitFor(() => expect(screen.queryByRole("textbox")).toBeNull())

describe("the title bar", () => {
  const shown = () =>
    Array.from(
      screen
        .getByRole("banner")
        .querySelectorAll(
          "[role='img'], button, [data-testid='runbook-name'], span:not([aria-hidden], button *)",
        ),
      (each) => each.getAttribute("aria-label") ?? each.textContent,
    )

  it("shows, left to right, the logo, the runbook's name, the session's, and the Menu", async () => {
    await barOf(renaming(), { name: "brave-badger" })
    expect(shown()).toEqual(["Gruntwork Runbooks", "deploy", "Session brave-badger", "Menu"])
    expect(sessionButton().contains(nameButton())).toBe(true)
  })

  it("names the runbook by its folder, which a name cut short shows whole in its tooltip, on Windows too", async () => {
    await barOf(renaming(), {}, { path: "C:\\work\\deploy-the-vpc\\runbook.mdx" })
    const name = screen.getByTestId("runbook-name")
    expect(name.textContent).toBe("deploy-the-vpc")
    expect(name.getAttribute("title")).toBe("deploy-the-vpc")
  })

  it("marks each invisible character, line break and tab in the name, where it is and in its tooltip, and draws none", async () => {
    await barOf(
      renaming(),
      {},
      { path: "/work/a\u202Eb\u202C\u2066c\u200B\u200Bd\ne\tf/runbook.mdx" },
    )
    const name = screen.getByTestId("runbook-name")
    const marks = Array.from(name.querySelectorAll("mark"), (mark) => [
      mark.textContent,
      mark.getAttribute("title"),
    ])
    expect(marks).toEqual([
      ["U+202E", "An invisible character, U+202E, at column 2"],
      ["U+202C", "An invisible character, U+202C, at column 4"],
      ["U+2066", "An invisible character, U+2066, at column 5"],
      ["U+200B ×2", "2 invisible characters, each U+200B, from column 7"],
      ["U+000A", "An invisible character, U+000A, at column 10"],
      ["U+0009", "An invisible character, U+0009, at column 12"],
    ])
    expect(name.textContent).toBe("aU+202EbU+202CU+2066cU+200B ×2dU+000AeU+0009f")
    expect(name.getAttribute("title")).toBe(
      "a[U+202E]b[U+202C][U+2066]c[U+200B ×2]d[U+000A]e[U+0009]f",
    )
  })

  it("marks a run of one character once, with its count, in the tooltip and the window's title, as the name draws it", async () => {
    await barOf(
      renaming(),
      { name: "brave-badger" },
      { document: { ...documentOf(), title: "a\t\tb\u200B\u200B\u200Bc" } },
    )
    const name = screen.getByTestId("runbook-name")
    expect(Array.from(name.querySelectorAll("mark"), (mark) => mark.textContent)).toEqual([
      "U+0009 ×2",
      "U+200B ×3",
    ])
    expect(name.getAttribute("title")?.split("\n")[0]).toBe("a[U+0009 ×2]b[U+200B ×3]c")
    expect(document.title).toBe("a[U+0009 ×2]b[U+200B ×3]c (brave-badger) - Gruntwork Runbooks")
  })

  it("names the runbook by its front matter's title, with its folder and path in the tooltip, as the session's runbook changes", async () => {
    const titled = (title: string) => ({ ...documentOf(), title })
    const { store } = await barOf(renaming(), {}, { document: titled("Deploy the VPC") })
    const name = screen.getByTestId("runbook-name")
    expect(name.textContent).toBe("Deploy the VPC")
    expect(name.getAttribute("title")).toBe(
      "Deploy the VPC\nFolder: deploy\nPath: /work/deploy/runbook.mdx",
    )
    act(() => store.set({ blocks: new Map(), document: titled("Tear down the VPC") }))
    expect(name.textContent).toBe("Tear down the VPC")
    act(() => store.set({ blocks: new Map(), document: titled(" \t") }))
    expect(name.textContent).toBe("deploy")
    expect(name.getAttribute("title")).toBe("deploy")
    act(() => store.set({ blocks: new Map(), document: documentOf() }))
    expect(name.textContent).toBe("deploy")
  })

  it("marks each invisible character, line break and tab in a title, where it is and in its tooltip", async () => {
    await barOf(
      renaming(),
      {},
      {
        path: "/work/a\u200Bb/runbook.mdx",
        document: { ...documentOf(), title: "Up\u202Edown\nnext" },
      },
    )
    const name = screen.getByTestId("runbook-name")
    expect(Array.from(name.querySelectorAll("mark"), (mark) => mark.textContent)).toEqual([
      "U+202E",
      "U+000A",
    ])
    expect(name.textContent).toBe("UpU+202EdownU+000Anext")
    expect(name.getAttribute("title")).toBe(
      "Up[U+202E]down[U+000A]next\nFolder: a[U+200B]b\nPath: /work/a[U+200B]b/runbook.mdx",
    )
  })

  it("shows no runbook name for a runbook at the root with no title", async () => {
    await barOf(renaming(), { name: "brave-badger" }, { path: "/runbook.mdx" })
    expect(screen.queryByTestId("runbook-name")).toBeNull()
    expect(screen.getByTestId("session-name").textContent).toBe("brave-badger")
    cleanup()
    await barOf(renaming(), {}, { path: "C:\\runbook.mdx" })
    expect(screen.getByTestId("runbook-name").textContent).toBe("C:")
    cleanup()
    await barOf(
      renaming(),
      {},
      { path: "/runbook.mdx", document: { ...documentOf(), title: "Root" } },
    )
    expect(screen.getByTestId("runbook-name").textContent).toBe("Root")
    expect(screen.getByTestId("runbook-name").getAttribute("title")).toBe(
      "Root\nPath: /runbook.mdx",
    )
  })

  it("shows only the logo and the Menu with no runbook open", async () => {
    const engine = await clientOf(renaming())
    render(
      <TitleBar
        commands={makeWindowCommands(
          engine,
          pageSources({
            customCa: makeDialogOpener(),
            agentAccess: agentAccessOf(engine),
            version: "0.31.0",
          }),
        )}
      />,
    )
    const banner = screen.getByRole("banner")
    expect(within(banner).getByRole("img", { name: "Gruntwork Runbooks" })).toBeDefined()
    expect(
      within(banner)
        .getAllByRole("button")
        .map((each) => each.textContent),
    ).toEqual(["Menu"])
  })

  it("is dragged by its header, but not by its controls, the runbook's name, the session menu, the rename box or the Menu", async () => {
    const css = readFileSync(new URL("./app.css", import.meta.url), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    )
    const selectorFor = (region: string) =>
      new RegExp(`([^{};]+)\\{[^{}]*-webkit-app-region: ${region};`).exec(css)![1]!.trim()
    const noDrag = selectorFor("no-drag")
    await barOf(renaming(), { name: "brave-badger" })
    const user = userEvent.setup()
    const banner = screen.getByRole("banner")
    expect(banner.matches(selectorFor("drag"))).toBe(true)
    const controls = [...banner.querySelectorAll("button, input, [data-testid='runbook-name']")]
    expect(controls.length).toBeGreaterThan(2)
    expect(
      controls.filter((each) => !each.matches(noDrag)).map((each) => each.textContent),
    ).toEqual([])
    const floating = () =>
      Array.from(document.querySelectorAll("[data-radix-popper-content-wrapper]"), (each) =>
        each.matches(noDrag),
      )
    expect(floating()).toEqual([])
    await openMenu(user)
    expect(floating()).toEqual([true])
    await user.click(screen.getByRole("menuitem", { name: "Rename Session" }))
    await waitFor(() => expect(document.activeElement).toBe(field()))
    expect(floating()).toEqual([true])
    await user.keyboard("{Escape}")
    await waitFor(() => expect(floating()).toEqual([]))
    await user.click(screen.getByRole("button", { name: "Menu" }))
    await screen.findByRole("menu")
    expect(floating()).toEqual([true])
  })
})

describe("the session's name", () => {
  it("shows the name the window opened with, then the engine's, and titles the window with it and the runbook's", async () => {
    document.title = "Gruntwork Runbooks"
    const { store, shown } = await barOf(renaming())
    expect(nameButton().textContent).toBe("brave-badger")
    expect(sessionButton().getAttribute("aria-label")).toBe("Session brave-badger")
    expect(document.title).toBe("deploy (brave-badger) - Gruntwork Runbooks")
    act(() => store.set({ blocks: new Map(), name: "prod-deploy" }))
    expect(nameButton().textContent).toBe("prod-deploy")
    expect(document.title).toBe("deploy (prod-deploy) - Gruntwork Runbooks")
    act(() =>
      store.set({
        blocks: new Map(),
        name: "prod-deploy",
        document: { ...documentOf(), title: "Deploy the VPC" },
      }),
    )
    expect(document.title).toBe("Deploy the VPC (prod-deploy) - Gruntwork Runbooks")
    shown.unmount()
    expect(document.title).toBe("Gruntwork Runbooks")
  })

  it("titles the window with the runbook's name marked as its tooltip is, and with none for a runbook at the root with no title", async () => {
    await barOf(
      renaming(),
      { name: "brave-badger" },
      { document: { ...documentOf(), title: "Up\u202Edown\nnext" } },
    )
    expect(document.title).toBe("Up[U+202E]down[U+000A]next (brave-badger) - Gruntwork Runbooks")
    cleanup()
    await barOf(renaming(), { name: "brave-badger" }, { path: "/runbook.mdx" })
    expect(document.title).toBe("brave-badger - Gruntwork Runbooks")
  })

  it("says Session menu on hover, and the session's name once the header cuts or hides it", async () => {
    const user = userEvent.setup()
    await barOf(renaming(), { name: "brave-badger" })
    const hovered = async () => {
      await user.unhover(sessionButton())
      await user.hover(sessionButton())
      return sessionButton().getAttribute("title")
    }
    expect(await hovered()).toBe("Session menu")
    Object.defineProperty(nameButton(), "scrollWidth", { configurable: true, value: 200 })
    expect(await hovered()).toBe("Session brave-badger")
    Object.defineProperty(nameButton(), "scrollWidth", { configurable: true, value: 0 })
    nameButton().style.display = "none"
    expect(await hovered()).toBe("Session brave-badger")
  })

  it("is renamed in a field, which lowercases what is typed, and refuses a name it can check without asking", async () => {
    const user = userEvent.setup()
    const main = renaming()
    await barOf(main, { name: "brave-badger" })
    await rename(user)
    await user.keyboard("Prod Deploy")
    expect(field()).toHaveProperty("value", "prod deploy")
    await user.keyboard("{Enter}")
    expect(screen.getByRole("alert").textContent).toBe(
      "Use lowercase letters, digits and hyphens, with a letter or digit at each end and no two hyphens in a row.",
    )
    expect(field().getAttribute("aria-invalid")).toBe("true")
    expect(renames(main)).toEqual([])
    await user.keyboard("{Backspace}")
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("asks the engine to rename the session on Enter, and closes the field once it did", async () => {
    const user = userEvent.setup()
    const main = renaming()
    await barOf(main, { name: "brave-badger" })
    await rename(user)
    await user.keyboard("prod-deploy{Enter}")
    await closed()
    expect(document.activeElement).toBe(sessionButton())
    expect(renames(main)).toEqual([{ session: SESSION, name: "prod-deploy" }])
  })

  it("gives the session's button the focus back though the new name shows before the engine answers", async () => {
    const user = userEvent.setup()
    let answer: (value: unknown) => void = () => {}
    const { store } = await barOf(
      renaming(
        () =>
          new Promise((resolve) => {
            answer = resolve
          }),
      ),
      { name: "brave-badger" },
    )
    await rename(user)
    await user.keyboard("prod-deploy{Enter}")
    act(() => store.set({ blocks: new Map(), name: "prod-deploy" }))
    await act(async () => answer({ _tag: "Renamed", name: "prod-deploy" }))
    await closed()
    expect(document.activeElement).toBe(sessionButton())
  })

  it("leaves the name field as it is on an Escape that drops an unfinished composition", async () => {
    const user = userEvent.setup()
    const main = renaming()
    await barOf(main, { name: "brave-badger" })
    await rename(user)
    await user.keyboard("other")
    act(() => {
      fireEvent.keyDown(field(), { key: "Escape", isComposing: true })
    })
    expect(field()).toHaveProperty("value", "other")
    expect(document.activeElement).toBe(field())
    await user.keyboard("{Escape}")
    await closed()
    expect(renames(main)).toEqual([])
  })

  it("keeps the name on Escape, on a click elsewhere, and on Enter with the name unchanged, asking nothing", async () => {
    const user = userEvent.setup()
    const main = renaming()
    await barOf(main, { name: "brave-badger" })
    await rename(user)
    await user.keyboard("other{Escape}")
    await closed()
    expect(document.activeElement).toBe(sessionButton())
    await rename(user)
    await user.keyboard("other")
    await user.click(document.body)
    await closed()
    expect(document.activeElement).not.toBe(sessionButton())
    await rename(user)
    await user.keyboard("{Enter}")
    await closed()
    expect(document.activeElement).toBe(sessionButton())
    expect(nameButton().textContent).toBe("brave-badger")
    expect(renames(main)).toEqual([])
  })

  it("says why the engine refused a name, and keeps the field open with it", async () => {
    const user = userEvent.setup()
    const answers: Record<string, unknown> = {
      "prod-deploy": { _tag: "NameTaken" },
      "x-y": { _tag: "NameInvalid", problem: "The engine's own reason." },
      gone: fails({ _tag: "UnknownSession", session: SESSION }),
    }
    await barOf(
      renaming((name) => answers[name]),
      { name: "brave-badger" },
    )
    await rename(user)
    for (const [name, said] of [
      ["prod-deploy", "Another session is already named prod-deploy."],
      ["x-y", "The engine's own reason."],
      [
        "gone",
        "This session is closed, so the session keeps its name. Open it again with Switch Session.",
      ],
    ] as const) {
      await user.clear(field())
      await user.keyboard(`${name}{Enter}`)
      expect((await screen.findByRole("alert")).textContent).toBe(said)
      expect(document.activeElement).toBe(field())
    }
  })

  it("takes the focus back to say why the engine refused a name, after a click elsewhere while it asked", async () => {
    const user = userEvent.setup()
    let answer: (value: unknown) => void = () => {}
    await barOf(
      renaming(
        () =>
          new Promise((resolve) => {
            answer = resolve
          }),
      ),
      { name: "brave-badger" },
    )
    await rename(user)
    await user.keyboard("prod-deploy{Enter}")
    await user.click(document.body)
    expect(document.activeElement).not.toBe(field())
    await act(async () => answer({ _tag: "NameTaken" }))
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Another session is already named prod-deploy.",
    )
    expect(document.activeElement).toBe(field())
  })

  it("turns into a field, focused, when its window's menu asks, and only while a session is open", async () => {
    const { shown, requests } = await barOf(renaming(), { name: "brave-badger" })
    act(() => makeSessionRequests().renameSession())
    expect(screen.queryByRole("textbox")).toBeNull()
    act(() => requests.renameSession())
    expect(document.activeElement).toBe(field())
    expect(field()).toHaveProperty("value", "brave-badger")
    shown.unmount()
    act(() => requests.renameSession())
    expect(screen.queryByRole("textbox")).toBeNull()
  })

  it("opens its field under the Menu where the header hides the session's button, and gives the Menu the focus back", async () => {
    const user = userEvent.setup()
    const { requests } = await barOf(renaming(), { name: "brave-badger" })
    sessionButton().style.display = "none"
    act(() => requests.renameSession())
    expect(document.activeElement).toBe(field())
    await user.keyboard("{Escape}")
    await closed()
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Menu" }))
  })
})

describe("the session menu", () => {
  const items = () => screen.getAllByRole("menuitem")
  const item = (name: string) => screen.getByRole("menuitem", { name })

  it("says what a session is, then lists its commands in three groups", async () => {
    const user = userEvent.setup()
    await barOf(renaming(), { name: "brave-badger" })
    await openMenu(user)
    const menu = screen.getByRole("menu")
    expect(document.getElementById(menu.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
      "A session is one run through a runbook, saved as you go.",
    )
    expect(
      Array.from(menu.querySelectorAll("[role='menuitem'], [role='separator']"), (each) =>
        each.getAttribute("role") === "separator" ? "-" : each.textContent,
      ),
    ).toEqual([
      "Rename Session",
      "Start New Session",
      "-",
      "Switch Session…",
      "-",
      "Copy Session Name",
      "Open Session Folder",
      "Copy Session Folder Path",
      "Copy Runbook Path",
    ])
    expect(items().filter((each) => each.getAttribute("aria-disabled") === "true")).toEqual([])
  })

  it("greys the copy of the folder's path until the engine has said where the folder is", async () => {
    const user = userEvent.setup()
    await barOf(renaming(), { name: "brave-badger" }, { folder: null })
    await openMenu(user)
    const greyed = items().filter((each) => each.getAttribute("aria-disabled") === "true")
    expect(greyed.map((each) => each.textContent)).toEqual(["Copy Session Folder Path"])
  })

  it.each([
    ["Start New Session", "onResetSession"],
    ["Switch Session…", "onSwitchSession"],
  ] as const)("asks its window for %s", async (label, listen) => {
    const user = userEvent.setup()
    const { requests } = await barOf(renaming(), { name: "brave-badger" })
    let asked = 0
    requests[listen](() => asked++)
    await choose(user, label)
    await waitFor(() => expect(asked).toBe(1))
  })

  it("opens nothing more while the key that opened it, or that chose a row, is held", async () => {
    const user = userEvent.setup()
    const main = renaming()
    await barOf(main, { name: "brave-badger" })
    const repeat = () => fireEvent.keyDown(document.activeElement!, { key: "Enter", repeat: true })
    act(() => sessionButton().focus())
    await user.keyboard("{Enter>}")
    repeat()
    expect(screen.queryByRole("textbox")).toBeNull()
    await user.keyboard("{/Enter}")
    await waitFor(() => expect(document.activeElement).toBe(item("Rename Session")))
    await user.keyboard("{Enter>}")
    await waitFor(() => expect(document.activeElement).toBe(field()))
    expect(repeat()).toBe(false)
    await user.keyboard("{/Enter}")
    await user.keyboard("{Enter>}")
    await closed()
    expect(document.activeElement).toBe(sessionButton())
    expect(repeat()).toBe(false)
    await user.keyboard("{/Enter}")
    expect(screen.queryByRole("menu")).toBeNull()
  })
})

describe("what the session menu copies and opens", () => {
  const folderMain = (opened?: unknown) =>
    fakeMain((tag) => (tag === "OpenSessionFolder" ? opened : undefined))
  const box = () => screen.queryByRole("group")?.textContent
  const says = (text: string | RegExp) =>
    waitFor(() => expect(box()).toEqual(expect.stringMatching(text)))
  const opens = (main: FakeMain) => main.asked.filter(({ tag }) => tag === "OpenSessionFolder")

  it("copies the session's name, saying so under the button and to a screen reader, for a moment", async () => {
    const user = userEvent.setup()
    const written = installClipboard()
    await barOf(folderMain(), { name: "prod-deploy" })
    await choose(user, "Copy Session Name")
    await says(/^Copied$/u)
    expect(written).toEqual(["prod-deploy"])
    await waitFor(() =>
      expect(screen.getAllByRole("status").map((each) => each.textContent)).toContain("Copied"),
    )
    await waitFor(() => expect(box()).toBeUndefined(), { timeout: 3_000 })
  })

  it.each([
    ["that it copied the name", "Copy Session Name", undefined, 1_500],
    ["that it copied a path", "Copy Runbook Path", undefined, 2_000],
    [
      "why it copied nothing",
      "Copy Runbook Path",
      () => Promise.reject(new Error("Write permission denied.")),
      6_000,
    ],
  ] as const)("says %s for as long as that takes to read", async (_, label, clipboard, lasts) => {
    installClipboard(clipboard)
    await barOf(folderMain())
    await choose(userEvent.setup(), label)
    await waitFor(() => expect(box()).toBeDefined())
    await comesAfter(lasts, () => box() === undefined)
  })

  it.each([
    ["Copy Runbook Path", "/work/deploy/runbook.mdx", "/work/deploy/runbook.mdx"],
    ["Copy Runbook Path", "/work/my deploy/runbook.mdx", "'/work/my deploy/runbook.mdx'"],
    ["Copy Session Folder Path", FOLDER, FOLDER],
    ["Copy Session Folder Path", "/my data/sessions/one", "'/my data/sessions/one'"],
  ])("on %s of %s, copies it as a shell reads it", async (label, of, copied) => {
    const user = userEvent.setup()
    const written = installClipboard()
    const main = folderMain()
    await barOf(main, {}, label === "Copy Runbook Path" ? { path: of } : { folder: of })
    await choose(user, label)
    await says(/^Copied$/u)
    expect(written).toEqual([copied])
    expect(opens(main)).toEqual([])
  })

  it("says why it copied no path with a control character, and shows no raw one", async () => {
    const user = userEvent.setup()
    const written = installClipboard()
    await barOf(folderMain(), {}, { path: "/work/dep\u001Bloy/runbook.mdx" })
    await choose(user, "Copy Runbook Path")
    await says(/^Not copied: it holds U\+001B/u)
    expect(box()).not.toContain("\u001B")
    expect(written).toEqual([])
  })

  it("opens the session's folder in the file manager, saying nothing and writing no clipboard", async () => {
    const user = userEvent.setup()
    const written = installClipboard()
    const main = folderMain()
    await barOf(main)
    await choose(user, "Open Session Folder")
    await waitFor(() =>
      expect(opens(main)).toEqual([{ tag: "OpenSessionFolder", payload: { session: SESSION } }]),
    )
    expect(written).toEqual([])
    expect(box()).toBeUndefined()
  })

  it.each([
    [
      { _tag: "OpenFolderError", message: "Runbooks could not open /x: no\u202Eanswer" },
      "Runbooks could not open /x: noU+202Eanswer",
    ],
    [
      { _tag: "UnknownSession", session: SESSION },
      "This session is closed, so the folder was not opened. Open it again with Switch Session.",
    ],
  ])("says under the button why the folder was not opened: %o", async (error, said) => {
    const user = userEvent.setup()
    await barOf(folderMain(fails(error)))
    await choose(user, "Open Session Folder")
    await waitFor(() => expect(box()?.replaceAll(/[[\]]/g, "")).toBe(said))
    await user.keyboard("{Escape}")
    await waitFor(() => expect(box()).toBeUndefined())
  })

  it("says why the clipboard did not take what it copied", async () => {
    const user = userEvent.setup()
    installClipboard(() => Promise.reject(new Error("Write permission denied.")))
    await barOf(folderMain())
    await choose(user, "Copy Session Name")
    await says(/^Not copied: .*Write permission denied\.$/u)
  })
})

describe("both forms of a path, from the session menu", () => {
  const PATH = "/work/my deploy/runbook.mdx"
  const ROWS = [
    ["Copy Runbook Path", PATH, `'${PATH}'`],
    ["Copy Session Folder Path", FOLDER, FOLDER],
  ] as const
  type User = ReturnType<typeof userEvent.setup>
  const row = (name: string) => screen.getByRole("menuitem", { name })
  const rightClick = (user: User, name: string) =>
    user.pointer({ keys: "[MouseRight]", target: row(name) })
  const pressOn = async (user: User, name: string, keys: string) => {
    act(() => row(name).focus())
    await user.keyboard(keys)
  }
  const WAYS = {
    "a right-click": rightClick,
    "the menu key": (user: User, name: string) => pressOn(user, name, "{ContextMenu}"),
    "Shift+F10": (user: User, name: string) => pressOn(user, name, "{Shift>}{F10}{/Shift}"),
  }
  const offered = async () => {
    const menu = await screen.findByRole("menu", { name: "Copy path" })
    await waitFor(() => expect(document.activeElement).toBe(row("Copy path")))
    return menu
  }
  const gone = () => expect(screen.queryByRole("menu")).toBeNull()
  const box = () => screen.queryByRole("group")?.textContent
  const offer = async (user: User, name = "Copy Runbook Path") => {
    await openMenu(user)
    await rightClick(user, name)
    return offered()
  }

  it.each(
    ROWS.flatMap(([name]) =>
      (Object.keys(WAYS) as (keyof typeof WAYS)[]).map((way) => [name, way] as const),
    ),
  )("on %s, %s puts them in the menu's place, copying nothing yet", async (name, way) => {
    const user = userEvent.setup()
    const written = installClipboard()
    await barOf(renaming(), {}, { path: PATH })
    await openMenu(user)
    await WAYS[way](user, name)
    const menu = await offered()
    expect(screen.getByRole("menu")).toBe(menu)
    expect(screen.getAllByRole("menuitem").map((each) => each.textContent)).toEqual([
      "Copy path",
      "Copy path quoted for a shell",
    ])
    expect(screen.getByRole("banner").contains(menu)).toBe(false)
    expect(menu.closest("[data-find-ignore]")).not.toBeNull()
    expect([written, box()]).toEqual([[], undefined])
  })

  it.each(ROWS)(
    "on %s, copies either form, says Copied, and gives the focus back to the session's button",
    async (name, raw, quoted) => {
      const user = userEvent.setup()
      const written = installClipboard()
      await barOf(renaming(), {}, { path: PATH })
      for (const form of ["Copy path", "Copy path quoted for a shell"]) {
        await offer(user, name)
        await user.click(row(form))
        gone()
        await waitFor(() => expect(box()).toBe("Copied"))
        expect(document.activeElement).toBe(sessionButton())
      }
      expect(written).toEqual([raw, quoted])
      await waitFor(() =>
        expect(screen.getAllByRole("status").map((each) => each.textContent)).toContain("Copied"),
      )
    },
  )

  it("says what the clipboard did not take", async () => {
    const user = userEvent.setup()
    installClipboard(() => Promise.reject(new Error("Write permission denied.")))
    await barOf(renaming())
    await offer(user)
    await user.click(row("Copy path"))
    await waitFor(() => expect(box()).toBe("Not copied: Write permission denied."))
  })

  it("says why a path with a hidden character can't be quoted, showing no raw one, and copies it as written", async () => {
    const user = userEvent.setup()
    const written = installClipboard()
    const path = "/work/dep\u202Eloy/runbook.mdx"
    await barOf(renaming(), {}, { path })
    const why = /^Not copied: it holds U\+202E.*\. Right-click and choose Copy path\.$/u
    await choose(user, "Copy Runbook Path")
    await waitFor(() => expect(box()).toEqual(expect.stringMatching(why)))
    await offer(user)
    expect(box()).toBeUndefined()
    await user.click(row("Copy path quoted for a shell"))
    await waitFor(() => expect(box()).toEqual(expect.stringMatching(why)))
    expect(box()).not.toContain("\u202E")
    expect(written).toEqual([])
    await offer(user)
    await user.click(row("Copy path"))
    await waitFor(() => expect(box()).toBe("Copied"))
    expect(written).toEqual([path])
    expect(document.body.textContent).not.toContain("\u202E")
  })

  it("closes on Escape, giving the focus to the session's button, or to the Menu where that button is hidden", async () => {
    const user = userEvent.setup()
    await barOf(renaming())
    await offer(user)
    await user.keyboard("{Escape}")
    gone()
    expect(document.activeElement).toBe(sessionButton())
    await openMenu(user)
    const session = sessionButton()
    session.style.display = "none"
    await pressOn(user, "Copy Runbook Path", "{ContextMenu}")
    await offered()
    await user.keyboard("{Escape}")
    gone()
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Menu" }))
  })

  it("only closes on a press beside it, giving the focus to the session's button", async () => {
    const user = userEvent.setup()
    const written = installClipboard()
    await barOf(renaming())
    await offer(user)
    await user.click(document.querySelector('[data-slot="press-cover"]')!)
    gone()
    expect(document.activeElement).toBe(sessionButton())
    expect(written).toEqual([])
  })

  it("goes on from the session's button with Tab", async () => {
    const user = userEvent.setup()
    await barOf(renaming())
    await offer(user)
    await user.tab()
    gone()
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Menu" }))
  })

  it("does one thing for a held Shift+F10, and for a held Enter that chooses", async () => {
    const user = userEvent.setup()
    const written = installClipboard()
    await barOf(renaming())
    const repeat = (key: string, shiftKey = false) =>
      fireEvent.keyDown(document.activeElement!, { key, shiftKey, repeat: true })
    await openMenu(user)
    act(() => row("Copy Runbook Path").focus())
    await user.keyboard("{Shift>}{F10>}")
    expect(repeat("F10", true)).toBe(false)
    await offered()
    expect(repeat("F10", true)).toBe(false)
    await user.keyboard("{/F10}{/Shift}")
    await user.keyboard("{Enter>}")
    expect(document.activeElement).toBe(sessionButton())
    expect(repeat("Enter")).toBe(false)
    await user.keyboard("{/Enter}")
    gone()
    expect(written).toEqual(["/work/deploy/runbook.mdx"])
  })

  it("offers nothing on the grey row of a folder not yet known", async () => {
    const user = userEvent.setup()
    await barOf(renaming(), {}, { folder: null })
    await openMenu(user)
    const menu = screen.getByRole("menu")
    fireEvent.contextMenu(row("Copy Session Folder Path"))
    fireEvent.keyDown(row("Copy Session Folder Path"), { key: "ContextMenu" })
    await act(() => Effect.runPromise(Effect.sleep(20)))
    expect(screen.getByRole("menu")).toBe(menu)
    expect(screen.queryByRole("menuitem", { name: "Copy path" })).toBeNull()
  })
})

describe("a path that can't be quoted for a shell, copied by a command", () => {
  const HIDDEN = "/work/dep\u202Eloy"
  const box = () => screen.queryByRole("group")?.textContent ?? ""

  it.each([
    ["copyRunbook", "Copy Runbook Path"],
    ["copyFolder", "Copy Session Folder Path"],
  ] as const)("says where the row for %s is, and copies nothing", async (action, row) => {
    const written = installClipboard()
    const { requests } = await barOf(
      renaming(),
      {},
      { path: `${HIDDEN}/runbook.mdx`, folder: HIDDEN },
    )
    act(() => requests.actOnSession(action))
    await waitFor(() => expect(box()).not.toBe(""))
    expect(box()).toStartWith("Not copied: it holds U+202E")
    expect(box()).toEndWith(
      `or the window doesn't show. In the session menu, right-click ${row} and choose Copy path.`,
    )
    expect(written).toEqual([])
  })

  it("asks for a wider window where the session menu's button isn't drawn", async () => {
    installClipboard()
    const { requests } = await barOf(renaming(), {}, { path: `${HIDDEN}/runbook.mdx` })
    sessionButton().style.display = "none"
    act(() => requests.actOnSession("copyRunbook"))
    await waitFor(() => expect(box()).not.toBe(""))
    expect(box()).toEndWith(
      "or the window doesn't show. In a wider window, open the session menu, right-click Copy Runbook Path and choose Copy path.",
    )
  })

  it.each(["Copy Runbook Path", "Copy Session Folder Path"])(
    "keeps the short words on the menu's own %s row",
    async (row) => {
      const user = userEvent.setup()
      const written = installClipboard()
      await barOf(renaming(), {}, { path: `${HIDDEN}/runbook.mdx`, folder: HIDDEN })
      await choose(user, row)
      await waitFor(() => expect(box()).not.toBe(""))
      expect(box()).toEndWith("or the window doesn't show. Right-click and choose Copy path.")
      expect(written).toEqual([])
    },
  )
})

describe("the session menu's recent sessions", () => {
  const savedAs = (at: number, name: string, fields: Record<string, unknown> = {}) => ({
    session: `0199a5c2-7e3b-7c4d-9a1f-00000000000${at}`,
    name,
    path: `/work/${name}/runbook.mdx`,
    createdAt: "2026-01-01T00:00:00.000Z",
    usedAt: "2026-01-01T00:00:00.000Z",
    runbookFound: true,
    ...fields,
  })
  const SHOWN = { ...savedAs(9, "brave-badger", { openedBy: "person" }), session: SESSION }
  const SAVED = [
    SHOWN,
    savedAs(1, "calm-cedar", {
      path: "/work/launch/runbook.mdx",
      title: "Launch a new\u202E service",
      progress: { done: 2, total: 6, cantRun: 1, next: "Staging" },
    }),
    savedAs(2, "lucky-comet", { openedBy: "agent" }),
    savedAs(3, "swift-heron", { runbookFound: false }),
    savedAs(4, "quiet-otter", { openedBy: "person", progress: { done: 0, total: 1, cantRun: 0 } }),
    savedAs(5, "keen-kiwi"),
    savedAs(6, "spry-ant"),
  ]
  const listOf = (answer: (details: boolean) => unknown) =>
    fakeMain((tag, payload) =>
      tag === "ListSavedSessions"
        ? answer((payload as { details?: boolean }).details === true)
        : undefined,
    )
  const listed = () => listOf(() => ({ sessions: SAVED, more: false }))
  const texts = () =>
    screen
      .getAllByRole("menuitem")
      .map((each) => Array.from(each.querySelectorAll("span > span"), (line) => line.textContent))
      .filter((lines) => lines.length > 0)
  const listings = (main: FakeMain) => main.asked.filter(({ tag }) => tag === "ListSavedSessions")

  it("lists the three used last that can be chosen, under Recent and above Switch Session…", async () => {
    const user = userEvent.setup()
    const main = listed()
    await barOf(main, { name: "brave-badger" })
    expect(listings(main)).toEqual([])
    await openMenu(user)
    expect(texts()).toEqual([
      ["Launch a newU+202E service", "2 of 6 steps done · calm-cedar · launch"],
      ["quiet-otter", "0 of 1 step done · quiet-otter"],
      ["keen-kiwi", "keen-kiwi"],
    ])
    const group = screen.getByRole("group", { name: "Recent" })
    expect(within(group).getAllByRole("menuitem")).toHaveLength(3)
    expect(group.nextElementSibling?.textContent).toBe("Switch Session…")
    expect(within(group).getByTitle("Launch a new[U+202E] service")).toBeTruthy()
    expect(within(group).getByTitle("2 of 6 steps done · calm-cedar · launch")).toBeTruthy()
  })

  it.each([
    ["there is no other session", () => ({ sessions: [SHOWN], more: false })],
    ["the sessions can't be listed", () => fails({ _tag: "SessionsUnreadable", message: "No." })],
  ])("has no heading when %s", async (_, answer) => {
    const user = userEvent.setup()
    await barOf(listOf(answer))
    await openMenu(user)
    expect(screen.queryByText("Recent")).toBeNull()
    expect(screen.queryByRole("group")).toBeNull()
  })

  it("asks its window to open the one chosen", async () => {
    const user = userEvent.setup()
    const { requests } = await barOf(listed())
    const asked: string[] = []
    requests.onOpenSession(({ name }) => asked.push(name))
    await openMenu(user)
    await user.click(screen.getByRole("menuitem", { name: /quiet-otter/ }))
    await waitFor(() => expect(asked).toEqual(["quiet-otter"]))
  })

  it.each([
    ["the plain list", false],
    ["no list", true],
  ])("opens with %s when the rest is late, and a late answer changes nothing", async (_, all) => {
    const user = userEvent.setup()
    let answer = () => {}
    const main = listOf((details) =>
      details || all
        ? new Promise((resolve) => {
            answer = () => resolve({ sessions: [{ ...SAVED[1], title: "Too late" }], more: false })
          })
        : { sessions: SAVED, more: false },
    )
    await barOf(main)
    await openMenu(user)
    const shown = screen.getByRole("menu").textContent
    expect(screen.queryByRole("group", { name: "Recent" }) === null).toBe(all)
    await act(async () => {
      answer()
      await Effect.runPromise(Effect.sleep(20))
    })
    expect(screen.getByRole("menu").textContent).toBe(shown)
    expect(main.interrupted).toContain("ListSavedSessions")
  })

  it("opens 150 ms after the press where no session is listed by then", async () => {
    await barOf(listOf(() => new Promise(() => {})))
    act(() => sessionButton().focus())
    fireEvent.keyDown(sessionButton(), { key: "Enter" })
    await comesAfter(150, () => screen.queryByRole("menu") !== null)
  })

  it("waits once for a button pressed twice", async () => {
    const user = userEvent.setup()
    const main = listOf(() => new Promise(() => {}))
    await barOf(main)
    await user.click(sessionButton())
    await user.click(sessionButton())
    await menuOpen()
    expect(listings(main)).toHaveLength(1)
  })

  const stillClosed = async () => {
    await act(() => Effect.runPromise(Effect.sleep(250)))
    expect(screen.queryByRole("menu")).toBeNull()
  }

  it.each([
    ["Escape", (user: ReturnType<typeof userEvent.setup>) => user.keyboard("{Escape}")],
    ["Tab", (user: ReturnType<typeof userEvent.setup>) => user.tab()],
    [
      "a press elsewhere",
      (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByTestId("runbook-name")),
    ],
  ])("doesn't open after %s during the wait", async (_, leave) => {
    const user = userEvent.setup()
    await barOf(listOf(() => new Promise(() => {})))
    act(() => sessionButton().focus())
    await user.keyboard("{Enter}")
    await leave(user)
    await stillClosed()
  })

  it("doesn't open once it has gone from the window", async () => {
    const user = userEvent.setup()
    const main = listOf(() => new Promise(() => {}))
    const { shown } = await barOf(main)
    await user.click(sessionButton())
    shown.unmount()
    await stillClosed()
    expect(main.interrupted).toContain("ListSavedSessions")
  })

  it("chooses nothing for an Enter held through the wait, while the arrows go on", async () => {
    const user = userEvent.setup()
    const { requests } = await barOf(listed())
    let asked = 0
    requests.onOpenSession(() => asked++)
    const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key, repeat: true })
    act(() => sessionButton().focus())
    await user.keyboard("{Enter>}")
    expect(press("Enter")).toBe(false)
    await menuOpen()
    const first = screen.getByRole("menuitem", { name: "Rename Session" })
    await waitFor(() => expect(document.activeElement).toBe(first))
    expect(press("Enter")).toBe(false)
    expect(screen.queryByRole("textbox")).toBeNull()
    await user.keyboard("{/Enter}")
    await user.keyboard("{ArrowDown}")
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Start New Session"))
    press("ArrowDown")
    await waitFor(() => expect(document.activeElement?.textContent).toContain("calm-cedar"))
    expect(asked).toBe(0)
  })
})

describe("the step count and the progress bar", () => {
  const placed = (index: number, fields: Record<string, unknown>) => ({
    _tag: "Configured",
    index,
    tag: "Example",
    block: "Example",
    span: SPAN,
    effects: [],
    ...fields,
  })
  const DONE = { _tag: "Done", outcome: "success" }
  const WARNED = { _tag: "Done", outcome: "warning" }
  const EXPIRED = {
    _tag: "Failed",
    error: { _tag: "CredentialError", kind: "expired", message: "The credential has expired." },
  }

  const RUNBOOK = documentOf(
    [
      placed(0, { class: "task", id: "check", step: true }),
      placed(1, { class: "task", id: "finish", step: true, finishesSession: true }),
      placed(2, { class: "form", id: "inputs", step: true }),
      placed(3, { class: "task", id: "deploy", step: true }),
      placed(4, { class: "form", id: "opts", step: false, nestedIn: 3 }),
      placed(5, { class: "credential", id: "login", step: true }),
      {
        _tag: "Misconfigured",
        index: 6,
        tag: "Example",
        block: "Example",
        class: "task",
        id: "broken",
        span: SPAN,
        step: true,
        errors: [
          {
            _tag: "ConfigError",
            code: "badProp",
            message: "<Example> needs the `command` prop.",
            location: { file: summary.path, span: SPAN },
          },
        ],
      },
      placed(7, { class: "display", id: "note", step: false }),
      placed(8, { class: "task", id: "later", step: true }),
    ],
    [0, 1, 2, [3, 4], 5, 6, 7, 8].map((each) =>
      Array.isArray(each)
        ? {
            type: "block",
            index: each[0],
            children: [{ type: "block", index: each[1], children: [] }],
          }
        : { type: "block", index: each, children: [] },
    ),
  )

  const viewsOf = (statuses: Record<string, unknown> = {}): Live["blocks"] =>
    new Map(
      ["check", "finish", "inputs", "deploy", "opts", "login", "later"].map((block) => [
        block,
        Schema.decodeUnknownSync(BlockView)(
          withCanRun({
            block,
            tag: "Example",
            class: block === "login" ? "credential" : "task",
            status: statuses[block] ?? { _tag: "Idle" },
            actions: [],
            outputs: {},
          }),
        ),
      ]),
    )

  const count = () =>
    screen.queryByTestId("runbook-progress-count")?.querySelector(".sr-only")?.textContent
  const bar = () => {
    const shown = screen.queryByRole("progressbar", { name: "Runbook progress" })
    return shown === null
      ? undefined
      : {
          now: shown.getAttribute("aria-valuenow"),
          max: shown.getAttribute("aria-valuemax"),
          text: shown.getAttribute("aria-valuetext"),
          width: shown.querySelector("div")?.style.width,
        }
  }

  it("counts a task, a sign-in, a form with its own Submit and a misconfigured step, and no form a task holds, nor a note", async () => {
    await barOf(renaming(), { blocks: viewsOf() }, { document: RUNBOOK })
    expect(count()).toBe("0 of 7 steps done")
    expect(bar()).toEqual({
      now: "0",
      max: "7",
      text: "0 of 7 steps done, 1 can't run",
      width: "0%",
    })
  })

  const cantRun = () => screen.queryByRole("button", { name: /^\d+ can't run/ })

  it.each([
    [1, "1 can't run", "1 can't run. Go to that step.", "Go to that step"],
    [2, "2 can't run", "2 can't run. Go to the first one.", "Go to the first one"],
  ])(
    "says after the count how many steps can't run (%i), in a button of its own",
    async (broken, words, name, tip) => {
      const step = RUNBOOK.blocks[6]!
      const document = documentOf(
        Array.from({ length: broken }, (_, index) => ({ ...step, index })),
      )
      await barOf(renaming(), { blocks: viewsOf() }, { document })
      const button = cantRun()!
      expect([button.textContent, button.getAttribute("aria-label")]).toEqual([words, name])
      expect(button.previousElementSibling).toBe(screen.getByTestId("runbook-progress-count"))
      await userEvent.setup().hover(button)
      expect((await screen.findByRole("tooltip")).textContent).toBe(tip)
      await userEvent.setup().keyboard("{Escape}")
      await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull())
    },
  )

  it("says where a count's button goes once the pointer has rested on it for 400 ms", async () => {
    await barOf(renaming(), { blocks: viewsOf() }, { document: RUNBOOK })
    fireEvent.pointerMove(cantRun()!, { pointerType: "mouse" })
    await comesAfter(400, () => screen.queryByRole("tooltip") !== null)
  })

  it("says nothing of steps that can't run where none is broken, or there is no step", async () => {
    const one = documentOf([placed(0, { class: "task", id: "check", step: true })])
    const { store } = await barOf(renaming(), { blocks: viewsOf() }, { document: one })
    expect([cantRun(), bar()?.text]).toEqual([null, "0 of 1 step done"])
    act(() =>
      store.set({
        ...store.get(),
        document: documentOf([placed(0, { class: "display", id: "note", step: false })]),
      }),
    )
    expect([cantRun(), count()]).toEqual([null, undefined])
  })

  it("counts a check that warned as done, and a step that finishes the session only after a clean success", async () => {
    const { store } = await barOf(
      renaming(),
      { blocks: viewsOf({ check: WARNED, finish: WARNED }) },
      { document: RUNBOOK },
    )
    expect(count()).toBe("1 of 7 steps done")
    act(() => store.set({ ...store.get(), blocks: viewsOf({ check: WARNED, finish: DONE }) }))
    expect(count()).toBe("2 of 7 steps done")
  })

  it("counts a sign-in as done only while it is signed in, not once it is about to expire", async () => {
    const { store } = await barOf(
      renaming(),
      { blocks: viewsOf({ login: DONE }) },
      { document: RUNBOOK },
    )
    expect(count()).toBe("1 of 7 steps done")
    act(() => store.set({ ...store.get(), blocks: viewsOf({ login: EXPIRED }) }))
    expect(count()).toBe("0 of 7 steps done")
  })

  it("counts a form with its own Submit once it is submitted, and a task with a form of its own once it ran", async () => {
    await barOf(
      renaming(),
      { blocks: viewsOf({ inputs: DONE, deploy: DONE, opts: DONE }) },
      { document: RUNBOOK },
    )
    expect(count()).toBe("2 of 7 steps done")
  })

  it("counts a step the engine hides in neither done nor total, until it shows, and in instruction mode, where nothing hides", async () => {
    const hidden = new Map<number, ShownView>([[8, { index: 8, hidden: true }]])
    const { store } = await barOf(
      renaming(),
      { blocks: viewsOf({ later: DONE }), shown: hidden },
      { document: RUNBOOK },
    )
    expect(count()).toBe("0 of 6 steps done")
    act(() => store.set({ ...store.get(), instructionMode: true }))
    expect(count()).toBe("0 of 7 steps done")
    act(() => store.set({ ...store.get(), instructionMode: false, shown: new Map() }))
    expect(count()).toBe("1 of 7 steps done")
  })

  it("counts a step the person marked done in instruction mode, whatever its status, and no mark out of it, nor one on a block that is no step", async () => {
    const marked = new Map(
      [...viewsOf({ finish: WARNED, login: EXPIRED })].map(([id, shown]) => [
        id,
        ["finish", "inputs", "login", "opts"].includes(id)
          ? { ...shown, markedDone: true as const }
          : shown,
      ]),
    )
    const { store } = await barOf(renaming(), { blocks: marked }, { document: RUNBOOK })
    expect(count()).toBe("0 of 7 steps done")
    act(() => store.set({ ...store.get(), instructionMode: true }))
    expect(count()).toBe("3 of 7 steps done")
    act(() => store.set({ ...store.get(), instructionMode: false }))
    expect(count()).toBe("0 of 7 steps done")
  })

  it("fills the bar in proportion, and once every step is done says so in green, with a check", async () => {
    const one = documentOf([placed(0, { class: "task", id: "check", step: true })])
    const { store } = await barOf(renaming(), { blocks: viewsOf() }, { document: one })
    expect(count()).toBe("0 of 1 step done")
    const counted = screen.getByTestId("runbook-progress-count")
    const mark = "svg:not(.lucide-panel-left)"
    expect([counted.hasAttribute("data-finished"), counted.querySelectorAll(mark).length]).toEqual([
      false,
      0,
    ])
    act(() => store.set({ ...store.get(), blocks: viewsOf({ check: DONE }) }))
    expect(count()).toBe("1 of 1 step done")
    expect(bar()).toEqual({ now: "1", max: "1", text: "1 of 1 step done", width: "100%" })
    const finished = screen.getByTestId("runbook-progress-count")
    expect(finished.hasAttribute("data-finished")).toBe(true)
    expect(finished.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true")
    expect(finished.previousElementSibling).toBe(screen.getByTestId("runbook-name"))
  })

  const failedButton = () => screen.queryByRole("button", { name: /^\d+ failed/ })
  const FAILED = { _tag: "Failed", error: { _tag: "TaskFailed", message: "Exit 1.", exitCode: 1 } }
  const STOPPED = { _tag: "Failed", error: { _tag: "TaskCancelled" } }

  it.each([
    [{ check: FAILED }, "1 failed", "1 failed. Go to that step.", "Go to that step"],
    [
      { check: FAILED, login: EXPIRED, finish: STOPPED },
      "2 failed",
      "2 failed. Go to the first one.",
      "Go to the first one",
    ],
  ])(
    "says after the count, before what can't run, which steps failed, while any has (%#)",
    async (statuses, words, name, tip) => {
      const { store } = await barOf(
        renaming(),
        { blocks: viewsOf(statuses) },
        { document: RUNBOOK },
      )
      const button = failedButton()!
      expect([button.textContent, button.getAttribute("aria-label")]).toEqual([words, name])
      expect(button.nextElementSibling).toBe(cantRun())
      expect(bar()?.text).toBe(`0 of 7 steps done, ${words}, 1 can't run`)
      await userEvent.setup().hover(button)
      expect((await screen.findByRole("tooltip")).textContent).toBe(tip)
      await userEvent.setup().keyboard("{Escape}")
      await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull())
      act(() => store.set({ ...store.get(), blocks: viewsOf() }))
      expect(failedButton()).toBeNull()
    },
  )

  it("counts an unmarked step that ran or failed as neither done nor failed in instruction mode, and both again once it is off", async () => {
    const { store } = await barOf(
      renaming(),
      { blocks: viewsOf({ check: FAILED, inputs: DONE }) },
      { document: RUNBOOK },
    )
    const both = "1 of 7 steps done, 1 failed, 1 can't run"
    expect(bar()?.text).toBe(both)
    act(() => store.set({ ...store.get(), instructionMode: true }))
    expect([bar()?.text, failedButton()?.textContent]).toEqual([
      "0 of 7 steps done, 1 can't run",
      undefined,
    ])
    act(() => store.set({ ...store.get(), instructionMode: false }))
    expect(bar()?.text).toBe(both)
  })

  it("shows a spinner and says how many steps run, in any chapter", async () => {
    const { store } = await barOf(renaming(), { blocks: viewsOf() }, { document: RUNBOOK })
    const spinner = () =>
      screen.getByTestId("runbook-progress-count").querySelector(".lucide-loader-circle")
    expect(spinner()).toBeNull()
    act(() => store.set({ ...store.get(), blocks: viewsOf({ check: { _tag: "Running" } }) }))
    expect(spinner()?.getAttribute("aria-hidden")).toBe("true")
    expect(document.querySelectorAll(".lucide-loader-circle")).toHaveLength(1)
    expect(count()).toBe("0 of 7 steps done, 1 running")
    expect(screen.getByTestId("runbook-progress-count").getAttribute("aria-label")).toBe(
      "0 of 7 steps done, 1 running. Show contents",
    )
    expect(failedButton()).toBeNull()
  })

  it("shows the count's two forms to the eye only, and its whole text to a screen reader", async () => {
    await barOf(renaming(), { blocks: viewsOf({ check: DONE }) }, { document: RUNBOOK })
    const forms = [...screen.getByTestId("runbook-progress-count").querySelectorAll("span")].map(
      (form) => [form.textContent, form.getAttribute("aria-hidden")],
    )
    expect(forms).toEqual([
      ["1 of 7 steps done", "true"],
      ["1/7", "true"],
      ["1 of 7 steps done", null],
    ])
  })

  const WRITTEN = documentOf([
    placed(0, { class: "task", id: "template", step: true }),
    placed(1, { class: "task", id: "apply", step: true }),
  ])
  const WAITS = {
    _tag: "Blocked",
    by: [{ _tag: "WaitingFor", block: "template", capability: "run" }],
  }
  const viewAt = (block: string, status: unknown, fields: Record<string, unknown> = {}) =>
    Schema.decodeUnknownSync(BlockView)(
      withCanRun({
        block,
        tag: "Example",
        class: "task",
        status,
        actions: [],
        outputs: {},
        ...fields,
      }),
    )
  const writtenOf = (template: BlockView, apply: unknown): Live["blocks"] =>
    new Map([
      ["template", template],
      ["apply", viewAt("apply", apply)],
    ])
  const drawn = () => [
    count(),
    screen.getByTestId("runbook-progress-count").hasAttribute("data-finished"),
    screen.queryByRole("button", { name: /next step/i })?.getAttribute("aria-label"),
  ]
  const NEXT = "Go to next step: apply"
  const LIVE = { trust: { trusted: true, hash: WRITTEN.hash }, shown: new Map() }

  it.each([
    [DONE, false, ["2 of 2 steps done", true, undefined]],
    [{ _tag: "Idle" }, false, ["1 of 2 steps done", false, NEXT]],
    [DONE, true, ["2 of 2 steps done", true, undefined]],
    [{ _tag: "Idle" }, true, ["1 of 2 steps done", false, NEXT]],
  ])(
    "keeps the count, the tick and Next step while a task's run that started by itself goes (%#)",
    async (second, hides, before) => {
      const done = writtenOf(viewAt("template", DONE), second)
      const { store } = await barOf(renaming(), { ...LIVE, blocks: done }, { document: WRITTEN })
      expect(drawn()).toEqual(before)
      const shown = hides ? new Map([[1, { index: 1, hidden: true as const }]]) : LIVE.shown
      for (const log of [1, 2]) {
        const goes = viewAt("template", { _tag: "Running" }, { byItself: true })
        act(() => store.set({ ...store.get(), shown, blocks: writtenOf(goes, WAITS) }))
        expect([log, ...drawn()]).toEqual([log, ...before])
      }
      act(() => store.set({ ...store.get(), shown: LIVE.shown, blocks: done }))
      expect(drawn()).toEqual(before)
    },
  )

  it("counts a mark made during a run that started by itself before the run ends, in instruction mode", async () => {
    const idle = { _tag: "Idle" }
    const goes = viewAt("template", { _tag: "Running" }, { byItself: true })
    const { store } = await barOf(
      renaming(),
      { ...LIVE, blocks: writtenOf(viewAt("template", DONE), idle), instructionMode: true },
      { document: WRITTEN },
    )
    act(() => store.set({ ...store.get(), blocks: writtenOf(goes, idle) }))
    expect(count()).toBe("0 of 2 steps done")
    const marked = viewAt("apply", idle, { markedDone: true })
    act(() =>
      store.set({
        ...store.get(),
        blocks: new Map([
          ["template", goes],
          ["apply", marked],
        ]),
      }),
    )
    expect(count()).toBe("1 of 2 steps done")
  })

  it("counts a step that waits for a run somebody started", async () => {
    const done = writtenOf(viewAt("template", DONE), DONE)
    const { store } = await barOf(renaming(), { ...LIVE, blocks: done }, { document: WRITTEN })
    const goes = viewAt("template", { _tag: "Running" })
    act(() => store.set({ ...store.get(), blocks: writtenOf(goes, WAITS) }))
    expect(count()).toBe("0 of 2 steps done, 1 running")
  })

  it("counts the runbook as the session holds it once the window read it, and shows neither for one with no steps", async () => {
    const { store } = await barOf(renaming(), { blocks: viewsOf() }, { document: RUNBOOK })
    expect(count()).toBe("0 of 7 steps done")
    act(() =>
      store.set({
        ...store.get(),
        document: documentOf([placed(0, { class: "display", id: "note", step: false })]),
      }),
    )
    expect(count()).toBeUndefined()
    expect(bar()).toBeUndefined()
  })
})
