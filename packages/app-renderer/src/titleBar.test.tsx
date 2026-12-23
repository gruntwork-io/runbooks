import { afterAll, afterEach, describe, expect, it } from "bun:test"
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
import { type Following, FollowingContext } from "./following.ts"
import { type Live, makeLiveStore } from "./live.ts"
import { makeReloadingStore } from "./reload.ts"
import { NO_NEXT_FILES } from "./nextFiles.ts"
import { NO_SCRIPT_FILES } from "./scriptFiles.ts"
import { NO_SESSION_FOLDER } from "./sessionFolder.ts"
import { makeSettingsStore } from "./settings.ts"
import { makeTrustingStore } from "./trust.ts"
import { installClipboard, installDom } from "./testDom.ts"
import { makeNotKeptStore } from "./hidden.ts"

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

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  cleanup()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
})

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
  { path = summary.path, document = documentOf() }: { path?: string; document?: DocumentView } = {},
) => {
  const store = makeLiveStore()
  store.set({ blocks: new Map(), ...live })
  const following: Following = {
    live: store,
    settings: makeSettingsStore(undefined),
    trusting: makeTrustingStore(),
    reloading: makeReloadingStore(),
    scriptFiles: NO_SCRIPT_FILES,
    nextFiles: NO_NEXT_FILES,
    sessionFolder: NO_SESSION_FOLDER,
    act: () => Effect.succeed(undefined),
    enterOutput: () => Effect.succeed(undefined),
    markDone: () => Effect.succeed(undefined),
    tick: () => Effect.void,
    enter: () => Effect.succeed({ said: undefined, sequence: undefined }),
    resolve: () => Effect.succeed(undefined),
    trust: () => Effect.void,
    forgetTrust: () => Effect.void,
    reload: () => Effect.void,
    reloadRunbook: () => {},
    hide: () => Effect.void,
    notKept: makeNotKeptStore(),
    keepWidth: () => Effect.void,
    pickPath: () => Effect.succeed({ _tag: "Cancelled" }),
    previewMarkdown: () =>
      Effect.succeed({ _tag: "Failed", said: "Couldn't preview: No engine answers previews." }),
    lookup: () => Effect.succeed({ _tag: "Failed", said: "No engine answers lookups." }),
  }
  const engine = await clientOf(main)
  const requests = makeSessionRequests()
  const commands = makeWindowCommands(
    engine,
    pageSources({
      customCa: makeDialogOpener(),
      agentAccess: agentAccessOf(engine),
      version: "0.31.0",
    }),
  )
  const shown = render(
    <WindowCommandsContext value={commands}>
      <PathCopyingContext value={pathCopying("linux")}>
        <FollowingContext value={following}>
          <TitleBar commands={commands}>
            <RunbookTitle
              engine={engine}
              session={{ ...summary, path }}
              document={document}
              requests={requests}
            />
          </TitleBar>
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
    expect(shown()).toEqual([
      "Gruntwork Runbooks",
      "Copy runbook path",
      "deploy",
      "Session",
      "Copy session name",
      "Rename session brave-badger",
      "Open session directory",
      "Menu",
    ])
    expect(screen.getByRole("button", { name: "Rename session brave-badger" })).toBe(nameButton())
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
    expect(document.title).toBe("brave-badger - a[U+0009 ×2]b[U+200B ×3]c - Gruntwork Runbooks")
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

  it("shows no runbook name, copy button or divider for a runbook at the root with no title", async () => {
    await barOf(renaming(), { name: "brave-badger" }, { path: "/runbook.mdx" })
    expect(screen.queryByTestId("runbook-name")).toBeNull()
    expect(screen.queryByRole("button", { name: "Copy runbook path" })).toBeNull()
    expect(screen.getByRole("banner").querySelector(".title-bar-divider")).toBeNull()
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
})

describe("the session's name", () => {
  it("shows the name the window opened with, then the engine's, and titles the window with it and the runbook's", async () => {
    document.title = "Gruntwork Runbooks"
    const { store, shown } = await barOf(renaming())
    expect(nameButton().textContent).toBe("brave-badger")
    expect(nameButton().getAttribute("aria-label")).toBe("Rename session brave-badger")
    expect(document.title).toBe("brave-badger - deploy - Gruntwork Runbooks")
    act(() => store.set({ blocks: new Map(), name: "prod-deploy" }))
    expect(nameButton().textContent).toBe("prod-deploy")
    expect(document.title).toBe("prod-deploy - deploy - Gruntwork Runbooks")
    act(() =>
      store.set({
        blocks: new Map(),
        name: "prod-deploy",
        document: { ...documentOf(), title: "Deploy the VPC" },
      }),
    )
    expect(document.title).toBe("prod-deploy - Deploy the VPC - Gruntwork Runbooks")
    shown.unmount()
    expect(document.title).toBe("Gruntwork Runbooks")
  })

  it("titles the window with the runbook's name marked as its tooltip is, and with none for a runbook at the root with no title", async () => {
    await barOf(
      renaming(),
      { name: "brave-badger" },
      { document: { ...documentOf(), title: "Up\u202Edown\nnext" } },
    )
    expect(document.title).toBe("brave-badger - Up[U+202E]down[U+000A]next - Gruntwork Runbooks")
    cleanup()
    await barOf(renaming(), { name: "brave-badger" }, { path: "/runbook.mdx" })
    expect(document.title).toBe("brave-badger - Gruntwork Runbooks")
  })

  it("says it renames the session, on hover", async () => {
    const user = userEvent.setup()
    await barOf(renaming(), { name: "brave-badger" })
    await user.hover(nameButton())
    expect((await screen.findByRole("tooltip")).textContent).toBe("Rename session")
    // Closed before the test ends, so no tooltip work is left for after the page is gone.
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull())
  })

  it("turns into a field on a click, lowercases what is typed, and refuses a name it can check without asking", async () => {
    const user = userEvent.setup()
    const main = renaming()
    await barOf(main, { name: "brave-badger" })
    await user.click(nameButton())
    expect(document.activeElement).toBe(field())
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
    await user.click(nameButton())
    await user.keyboard("prod-deploy{Enter}")
    expect(await screen.findByTestId("session-name")).toBeDefined()
    expect(renames(main)).toEqual([{ session: SESSION, name: "prod-deploy" }])
  })

  it("keeps the name on Escape, on a click elsewhere, and on Enter with the name unchanged, asking nothing", async () => {
    const user = userEvent.setup()
    const main = renaming()
    await barOf(main, { name: "brave-badger" })
    await user.click(nameButton())
    await user.keyboard("other{Escape}")
    expect(nameButton().textContent).toBe("brave-badger")
    await user.click(nameButton())
    await user.keyboard("other")
    await user.click(document.body)
    expect(nameButton().textContent).toBe("brave-badger")
    await user.click(nameButton())
    await user.keyboard("{Enter}")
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
    await user.click(nameButton())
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
    await user.click(nameButton())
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
})

describe("the copy buttons", () => {
  const FOLDER = `/data/v1/sessions/${SESSION}`

  const folderMain = (opened?: unknown) =>
    fakeMain((tag) =>
      tag === "GetSessionFolder"
        ? { folder: FOLDER }
        : tag === "OpenSessionFolder"
          ? opened
          : undefined,
    )
  const button = (name: string) => screen.getByRole("button", { name })
  const saying = (name: string) => {
    const tooltip = button(name).getAttribute("aria-describedby")
    return tooltip === null ? undefined : document.getElementById(tooltip)?.textContent
  }
  const says = (name: string, text: string) => waitFor(() => expect(saying(name)).toBe(text))
  const folderKnown = () =>
    waitFor(() => expect(button("Open session directory").title).toContain("As written: "))
  const asks = (main: FakeMain, tag: string) => main.asked.filter((each) => each.tag === tag)
  const copyAs = async (name: string, item: string) => {
    fireEvent.contextMenu(button(name))
    await act(async () => void fireEvent.click(screen.getByRole("menuitem", { name: item })))
  }

  it("copies the session's name, saying so for a moment", async () => {
    const user = userEvent.setup()
    const written = installClipboard()
    await barOf(folderMain(), { name: "prod-deploy" })
    act(() => button("Copy session name").focus())
    await says("Copy session name", "Copy session name")
    await user.click(button("Copy session name"))
    await says("Copy session name", "Session name copied")
    expect(written).toEqual(["prod-deploy"])
    act(() => button("Copy session name").blur())
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull(), { timeout: 3_000 })
  })

  it("copies the runbook's path as a shell reads it on a click, saying so", async () => {
    const user = userEvent.setup()
    const written = installClipboard()
    await barOf(folderMain())
    await user.click(button("Copy runbook path"))
    await waitFor(() => expect(screen.getByText("Copied")).toBeDefined())
    expect(written).toEqual(["/work/deploy/runbook.mdx"])
  })

  it("quotes a runbook path that holds a space, and copies it as written from the right-click menu", async () => {
    const user = userEvent.setup()
    const written = installClipboard()
    await barOf(folderMain(), {}, { path: "/work/my deploy/runbook.mdx" })
    await user.click(button("Copy runbook path"))
    await waitFor(() => expect(written).toEqual(["'/work/my deploy/runbook.mdx'"]))
    await copyAs("Copy runbook path", "Copy path")
    await waitFor(() =>
      expect(written).toEqual(["'/work/my deploy/runbook.mdx'", "/work/my deploy/runbook.mdx"]),
    )
  })

  it("copies a runbook path with a control character only as written, saying why a click did not", async () => {
    const user = userEvent.setup()
    const written = installClipboard()
    const path = "/work/dep\u001Bloy/runbook.mdx"
    await barOf(folderMain(), {}, { path })
    await user.click(button("Copy runbook path"))
    await waitFor(() => expect(screen.getByText(/^Not copied: it holds U\+001B/u)).toBeDefined())
    expect(written).toEqual([])
    await copyAs("Copy runbook path", "Copy path")
    await waitFor(() => expect(written).toEqual([path]))
  })

  it("opens the session's folder in the file manager on a click, and writes nothing to the clipboard", async () => {
    const user = userEvent.setup()
    const written = installClipboard()
    const main = folderMain()
    await barOf(main)
    await folderKnown()
    await user.click(button("Open session directory"))
    await waitFor(() => expect(asks(main, "OpenSessionFolder")).toHaveLength(1))
    expect(asks(main, "OpenSessionFolder")).toEqual([
      { tag: "OpenSessionFolder", payload: { session: SESSION } },
    ])
    expect(written).toEqual([])
    expect(screen.queryByText(/not opened/u)).toBeNull()
  })

  it("copies the session's folder, as a shell reads it or as written, from the right-click menu, once the engine has said where it is", async () => {
    const written = installClipboard()
    const main = folderMain()
    await barOf(main)
    await folderKnown()
    await copyAs("Open session directory", "Copy path quoted for a shell")
    await waitFor(() => expect(written).toEqual([FOLDER]))
    await copyAs("Open session directory", "Copy path")
    await waitFor(() => expect(written).toEqual([FOLDER, FOLDER]))
    expect(asks(main, "OpenSessionFolder")).toEqual([])
  })

  it("says why the folder was not opened when the file manager refused, beside the button", async () => {
    const user = userEvent.setup()
    const message = "Runbooks could not open /x: the file manager did not answer in time"
    await barOf(folderMain(fails({ _tag: "OpenFolderError", message })))
    await folderKnown()
    await user.click(button("Open session directory"))
    await waitFor(() => expect(screen.getByText(message)).toBeDefined())
  })

  it("says why the folder was not opened when the session closed", async () => {
    const user = userEvent.setup()
    await barOf(folderMain(fails({ _tag: "UnknownSession", session: SESSION })))
    await folderKnown()
    await user.click(button("Open session directory"))
    await waitFor(() =>
      expect(
        screen.getByText(
          "This session is closed, so the folder was not opened. Open it again with Switch Session.",
        ),
      ).toBeDefined(),
    )
  })

  it("says why the clipboard did not take what it copied", async () => {
    const user = userEvent.setup()
    installClipboard(() => Promise.reject(new Error("Write permission denied.")))
    await barOf(folderMain())
    await user.click(button("Copy session name"))
    await says("Copy session name", "The session name was not copied: Write permission denied.")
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
        Schema.decodeUnknownSync(BlockView)({
          block,
          tag: "Example",
          class: block === "login" ? "credential" : "task",
          status: statuses[block] ?? { _tag: "Idle" },
          actions: [],
          outputs: {},
        }),
      ]),
    )

  const count = () => screen.queryByTestId("runbook-progress-count")?.textContent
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

  const cantRun = () => screen.queryByRole("button", { name: /can't run/ })

  it.each([
    [1, "1 can't run", "1 can't run. Go to that step.", "Go to that step"],
    [2, "2 can't run", "2 can't run. Go to the first one.", "Go to the first one"],
  ])(
    "says after the count how many steps can't run (%i), in a button of its own, with a dot between them",
    async (broken, words, name, tip) => {
      const step = RUNBOOK.blocks[6]!
      const document = documentOf(
        Array.from({ length: broken }, (_, index) => ({ ...step, index })),
      )
      await barOf(renaming(), { blocks: viewsOf() }, { document })
      const button = cantRun()!
      expect([button.textContent, button.getAttribute("aria-label")]).toEqual([words, name])
      expect(button.closest(".title-bar-steps")).toBeNull()
      expect(button.previousElementSibling?.textContent).toContain("·")
      await userEvent.setup().hover(button)
      expect((await screen.findByRole("tooltip")).textContent).toBe(tip)
      await userEvent.setup().keyboard("{Escape}")
      await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull())
    },
  )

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
    expect(count()).toBe("1 of 7 steps done")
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
    expect([counted.hasAttribute("data-finished"), counted.querySelector("svg")]).toEqual([
      false,
      null,
    ])
    act(() => store.set({ ...store.get(), blocks: viewsOf({ check: DONE }) }))
    expect(count()).toBe("1 of 1 step done")
    expect(bar()).toEqual({ now: "1", max: "1", text: "1 of 1 step done", width: "100%" })
    const finished = screen.getByTestId("runbook-progress-count")
    expect(finished.hasAttribute("data-finished")).toBe(true)
    expect(finished.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true")
    expect(finished.parentElement?.className).toBe("title-bar-steps")
    expect(finished.parentElement?.previousElementSibling?.getAttribute("aria-label")).toBe(
      "Open session directory",
    )
  })

  describe("as a button to the next step not done", () => {
    const scrolled: string[] = []
    const drawFrames = (blocks: ReadonlyArray<string>) => {
      for (const block of blocks) {
        const frame = document.createElement("div")
        frame.id = `runbook-block-${block}`
        frame.dataset["blockIndex"] = String(
          RUNBOOK.blocks.find((each) => each.id === block)?.index,
        )
        frame.scrollIntoView = (options) => {
          scrolled.push(`${block} ${typeof options === "object" ? options.block : options}`)
        }
        document.body.append(frame)
      }
    }
    afterEach(() => {
      scrolled.length = 0
      for (const frame of document.querySelectorAll("[id^='runbook-block-']")) frame.remove()
    })
    const STEPS = ["check", "finish", "inputs", "deploy", "login", "broken", "later"]
    const button = () => screen.getByRole("button", { name: /steps? done$/ })

    it("goes to the next step not done at each click, after the one it went to last, and from the last back to the first", async () => {
      const user = userEvent.setup()
      drawFrames(STEPS)
      const { store } = await barOf(
        renaming(),
        { blocks: viewsOf({ check: DONE, deploy: DONE }) },
        { document: RUNBOOK },
      )
      expect(button().textContent).toBe("2 of 7 steps done")
      for (let click = 0; click < 6; click++) await user.click(button())
      expect(scrolled.splice(0)).toEqual([
        "finish center",
        "inputs center",
        "login center",
        "broken center",
        "later center",
        "finish center",
      ])
      expect(document.activeElement).toBe(button())
      act(() =>
        store.set({ ...store.get(), blocks: viewsOf({ check: DONE, deploy: DONE, inputs: DONE }) }),
      )
      await user.keyboard("{Enter}")
      expect(scrolled.splice(0)).toEqual(["login center"])
      act(() =>
        store.set({
          ...store.get(),
          shown: new Map<number, ShownView>([[8, { index: 8, hidden: true }]]),
        }),
      )
      await user.click(button())
      expect(scrolled.splice(0)).toEqual(["broken center"])
    })

    it("passes over a step the person marked done in instruction mode, whatever its status, and not out of that mode", async () => {
      const user = userEvent.setup()
      drawFrames(STEPS)
      const views = new Map(
        [...viewsOf({ check: DONE, finish: WARNED })].map(([id, shown]) => [
          id,
          ["finish", "inputs"].includes(id) ? { ...shown, markedDone: true as const } : shown,
        ]),
      )
      const { store } = await barOf(renaming(), { blocks: views }, { document: RUNBOOK })
      await user.click(button())
      expect(scrolled.splice(0)).toEqual(["finish center"])

      act(() => store.set({ ...store.get(), instructionMode: true }))
      expect(button().textContent).toBe("3 of 7 steps done")
      for (let click = 0; click < 5; click++) await user.click(button())
      expect(scrolled.splice(0)).toEqual([
        "deploy center",
        "login center",
        "broken center",
        "later center",
        "deploy center",
      ])
    })

    it("goes to each of two steps with one id, and to each with none", async () => {
      const user = userEvent.setup()
      const step = RUNBOOK.blocks[6]!
      const { id: _, ...unnamed } = step
      const twins = documentOf(
        [step, step, unnamed, unnamed].map((each, index) => ({ ...each, index })),
      )
      for (const index of [0, 1, 2, 3]) {
        const frame = document.createElement("div")
        frame.id = `runbook-block-${index}`
        frame.dataset["blockIndex"] = String(index)
        frame.scrollIntoView = () => scrolled.push(String(index))
        document.body.append(frame)
      }
      await barOf(renaming(), { blocks: viewsOf() }, { document: twins })
      for (let click = 0; click < 5; click++) await user.click(button())
      expect(scrolled.splice(0)).toEqual(["0", "1", "2", "3", "0"])
    })

    const cantRunFrames = () => {
      drawFrames(STEPS)
      for (const frame of document.querySelectorAll<HTMLElement>("[data-block-index]"))
        frame.append(document.createElement("button"))
    }

    it("goes from the steps that can't run to the first, flashes it, and puts the focus on it, where a key held down does nothing", async () => {
      cantRunFrames()
      const flashed: string[] = []
      const prototype = window.HTMLElement.prototype
      prototype.animate = function (this: HTMLElement) {
        flashed.push(this.id)
        return {} as Animation
      }
      await barOf(renaming(), { blocks: viewsOf() }, { document: RUNBOOK })
      const frame = document.getElementById("runbook-block-broken")!
      let pressed = 0
      frame.addEventListener("keydown", () => pressed++)
      cantRun()!.focus()
      const user = userEvent.setup()
      await user.keyboard("{Enter>}")
      expect([document.activeElement, flashed, scrolled]).toEqual([
        frame,
        ["runbook-block-broken"],
        ["broken center"],
      ])
      const repeat = () =>
        fireEvent.keyDown(document.activeElement!, { key: "Enter", repeat: true })
      expect([repeat(), pressed]).toEqual([false, 0])
      await user.keyboard("{/Enter}")
      expect([repeat(), pressed]).toEqual([false, 0])
      fireEvent.keyDown(document.activeElement!, { key: "Tab" })
      expect([repeat(), pressed]).toEqual([true, 2])
      Reflect.deleteProperty(prototype, "animate")
    })

    it("shows the page the window hides that holds the step, as a link to it does, and scrolls to nothing itself", async () => {
      const user = userEvent.setup()
      drawFrames(STEPS)
      const { commands } = await barOf(
        renaming(),
        { blocks: viewsOf({ check: DONE }) },
        { document: RUNBOOK },
      )
      const shownPages: unknown[] = []
      act(() =>
        commands.publish("navigation", {
          sections: () => [],
          jump: () => undefined,
          pages: undefined,
          showHidden: (...asked) => {
            shownPages.push(asked)
            return true
          },
        }),
      )
      await user.click(button())
      expect(shownPages).toEqual([[1, "center", false]])
      expect(scrolled).toEqual([])
    })

    it("says where it goes, on hover", async () => {
      const user = userEvent.setup()
      await barOf(renaming(), { blocks: viewsOf() }, { document: RUNBOOK })
      await user.hover(button())
      expect((await screen.findByRole("tooltip")).textContent).toBe("Go to the next step not done")
      // Closed before the test ends, so no tooltip work is left for after the page is gone.
      await user.keyboard("{Escape}")
      await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull())
    })

    it("is no button once every step is done", async () => {
      const { store } = await barOf(
        renaming(),
        {
          blocks: viewsOf({ check: DONE, finish: DONE, inputs: DONE, deploy: DONE, login: DONE }),
          shown: new Map<number, ShownView>([[6, { index: 6, hidden: true }]]),
        },
        { document: RUNBOOK },
      )
      expect(button().textContent).toBe("5 of 6 steps done")
      act(() =>
        store.set({
          ...store.get(),
          blocks: viewsOf({
            check: DONE,
            finish: DONE,
            inputs: DONE,
            deploy: DONE,
            login: DONE,
            later: DONE,
          }),
        }),
      )
      expect(count()).toBe("6 of 6 steps done")
      expect(screen.queryByRole("button", { name: /steps? done$/ })).toBeNull()
    })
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
