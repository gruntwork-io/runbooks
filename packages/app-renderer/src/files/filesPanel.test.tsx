import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Schema, Scope } from "effect"
import {
  BlockView,
  DocumentView,
  LIMITS,
  markedOneLine,
  SessionId,
  Settings,
} from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import type { Colourer } from "./colourer.ts"
import { type FakeMain, fails, fakeMain } from "../fakeMain.ts"
import { type Following, FollowingContext, followingOf } from "../following.ts"
import { makeLiveStore } from "../live.ts"
import { installDom } from "../testDom.ts"

// The window's modules load in a page, as in the app (testDom.ts).
const uninstall = installDom()
afterAll(uninstall)
const { FilesSplit } = await import("./filesPanel.tsx")
const { ColourerContext, makeWindowColourer } = await import("./syntax.tsx")
const { lineCount } = await import("./fileCard.tsx")
const { sizeText } = await import("./words.ts")
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")

// The Files panel beside a runbook's pane, against a main that answers
// `GetGeneratedFiles` and `ChangeSettings` as a test says, and streams the
// settings on `WatchSettings` when a test sends them. Each value is the
// JSON main sends. jsdom lays nothing out, so a test gives the pane and the
// split their widths, and the divider the pointer capture a browser has.

const SESSION = Schema.decodeSync(SessionId)("3fa85f64-5717-4562-b3fc-2c963f66afa6")
const FOLDER = "/work/3fa85f64/generated"
const SETTINGS = {
  theme: "system",
  instructionMode: false,
  runbookWidth: null,
  askAboutGeneratedFiles: true,
  autoAccept: false,
  caBundleFile: null,
  proxy: null,
  agentAccess: false,
  confirmAgentRuns: true,
  hiddenInRunbooks: [],
}

const text = (path: string, body: string) => ({
  path,
  size: body.length,
  content: { _tag: "Text", text: body },
})

/** The Template's three files, as the engine reads them. */
const TEMPLATE = [
  text("README.md", "# alpha\n\nThis line stays the same.\n"),
  text("config/app.yaml", "name: alpha\nport: 8080\n"),
  text("config/static.txt", "unchanged\n"),
]

/** The runbook the window follows: the panel reads nothing of it. */
const OPENED = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"0".repeat(64)}`,
  tree: { type: "root", children: [] },
  blocks: [],
  warnings: [],
})

/** The window's colourer, one worker for the file's tests, as the window's has for its life. */
const windowColourer = makeWindowColourer()

const scopes: Scope.Closeable[] = []
const stops: Array<() => void> = []
afterEach(async () => {
  cleanup()
  for (const stop of stops.splice(0)) stop()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
})

interface Main {
  /** The files `GetGeneratedFiles` gives, or its answer. */
  generated?: unknown
  /** What `GetRepositories` answers: by default, none. */
  repositories?: unknown
  /** What `GetRepositoryChanges` answers, or gives for the block it names. */
  changes?: unknown
  /** What `GetRepositoryInfo` answers, given its block: by default, `main` with no origin. */
  info?: (block: string) => unknown
  /** What `GetRepositoryFolder` answers, given its path: by default, an empty folder. */
  folder?: (path: string | undefined) => unknown
  /** What `GetRepositoryFile` answers, given its path. */
  file?: (path: string) => unknown
  /** What `ChangeSettings` answers, given its changes: by default, the settings changed. */
  change?: (changes: Record<string, unknown>) => unknown
  /** What `ReviewGeneratedFiles` answers, given its files: by default, done. */
  review?: (files: unknown) => unknown
  settings?: Record<string, unknown>
  /** What colours the cards' text: the window's, over a worker, by default. */
  colourer?: Colourer
}

/** The split around a pane, following a main that answers as `given` says. */
const shown = async (given: Main = {}) => {
  const settingsNow = { ...SETTINGS, ...given.settings }
  const main = fakeMain((tag, payload) => {
    if (tag === "GetGeneratedFiles") return given.generated ?? { folder: FOLDER, files: [] }
    if (tag === "GetRepositories") return given.repositories ?? []
    if (tag === "GetRepositoryChanges")
      return typeof given.changes === "function"
        ? (given.changes as (block: string) => unknown)((payload as { block: string }).block)
        : given.changes
    if (tag === "GetRepositoryFolder") {
      const { path } = payload as { path?: string }
      return given.folder?.(path) ?? { folder: "/work/3fa85f64/infra", entries: [] }
    }
    if (tag === "GetRepositoryFile") return given.file?.((payload as { path: string }).path)
    if (tag === "ReviewGeneratedFiles") return given.review?.((payload as { files: unknown }).files)
    if (tag === "GetRepositoryInfo") {
      const { block } = payload as { block: string }
      const listed = Array.isArray(given.repositories) ? given.repositories : []
      const folder = (listed as ReadonlyArray<{ block: string; folder: string }>).find(
        (one) => one.block === block,
      )?.folder
      return given.info?.(block) ?? { folder: folder ?? "/gone", ref: "main", refType: "branch" }
    }
    if (tag === "ChangeSettings") {
      const { changes } = payload as { changes: Record<string, unknown> }
      return (
        given.change?.(changes) ?? {
          _tag: "Changed",
          settings: { settings: { ...settingsNow, ...changes }, file: "/s.json", problems: [] },
        }
      )
    }
    return undefined
  })
  const scope = await Effect.runPromise(Scope.make())
  scopes.push(scope)
  const engine = await Effect.runPromise(Scope.provide(makeEngineClient(main.bridge), scope))
  // The window following the session as the app's does: its settings follow
  // `WatchSettings`, and what it asks goes to main. The blocks' views are
  // the test's own, which it sets.
  const followed = followingOf(engine, SESSION, {
    document: OPENED,
    settings: Schema.decodeUnknownSync(Settings)(settingsNow),
  })
  stops.push(followed.start())
  const live = makeLiveStore()
  const { settings } = followed
  const following: Following = { ...followed, live }
  const { container } = render(
    <FollowingContext value={following}>
      <ColourerContext value={given.colourer ?? windowColourer}>
        <FilesSplit engine={engine} session={SESSION}>
          <main className="app-main">The runbook</main>
        </FilesSplit>
      </ColourerContext>
    </FollowingContext>,
  )
  const split = container.querySelector<HTMLElement>(".files-split")
  if (split === null) throw new Error("no split")
  const changes = () =>
    main.asked.flatMap(({ tag, payload }) =>
      tag === "ChangeSettings" ? [(payload as { changes: unknown }).changes] : [],
    )
  const reads = () => main.asked.filter(({ tag }) => tag === "GetGeneratedFiles").length
  const reviews = () =>
    main.asked.flatMap(({ tag, payload }) =>
      tag === "ReviewGeneratedFiles" ? [(payload as { files: unknown }).files] : [],
    )
  return { split, live, settings, changes, reads, reviews, main }
}

const tree = () => screen.getByRole("tree", { name: "Generated files" })
const items = () =>
  within(tree())
    .queryAllByRole("treeitem")
    .map((item) => `${item.getAttribute("aria-label")}@${item.getAttribute("aria-level")}`)

describe("the Files panel", () => {
  it("starts hidden while there are no files, and shows on asking, saying where files will come", async () => {
    const { split } = await shown()
    await screen.findByText("Files generated by blocks and cloned repositories will appear here.")
    expect(split.dataset.files).toBe("hidden")
    expect(screen.queryAllByRole("treeitem")).toEqual([])
    // Today's "<>" (App.tsx's show code button), not a panel icon.
    const show = screen.getByRole("button", { name: "Show generated files" })
    expect(show.getAttribute("title")).toBe("Show generated files")
    expect([...(show.querySelector("svg")?.classList ?? [])]).toContain("lucide-code")
    await userEvent.click(show)
    expect(split.dataset.files).toBe("shown")
    await userEvent.click(screen.getByRole("button", { name: "Hide files workspace" }))
    expect(split.dataset.files).toBe("hidden")
  })

  it("shows itself once there are files: their count, folder, tree, folders closed at first, and text", async () => {
    const { split } = await shown({ generated: { folder: FOLDER, files: TEMPLATE } })
    await screen.findByText("3 files generated")
    expect(split.dataset.files).toBe("shown")
    expect(screen.getByRole("button", { name: `Copy full path: ${FOLDER}` })).toBeDefined()
    // The folder as today's panel shows it, its full path on hover.
    expect(screen.getByTitle(FOLDER).textContent).toBe("session/generated")
    expect(items()).toEqual(["config@1", "README.md@1"])

    // A folder opens to its files and closes again, by click or key.
    const config = screen.getByRole("treeitem", { name: "config" })
    expect(config.getAttribute("aria-expanded")).toBe("false")
    await userEvent.click(config)
    expect(items()).toEqual(["config@1", "app.yaml@2", "static.txt@2", "README.md@1"])
    expect(config.getAttribute("aria-expanded")).toBe("true")
    await userEvent.click(config)
    expect(items()).toEqual(["config@1", "README.md@1"])
    config.focus()
    await userEvent.keyboard("{ArrowRight}")
    expect(items()).toHaveLength(4)
    await userEvent.keyboard("{ArrowLeft}")
    expect(items()).toHaveLength(2)

    // A file picks itself, and each file's card holds its text.
    const readme = screen.getByRole("treeitem", { name: "README.md" })
    await userEvent.click(readme)
    expect(readme.getAttribute("aria-selected")).toBe("true")
    const cards = screen.getAllByTestId(/^code-file-/).map((card) => card.dataset.testid)
    expect(cards).toEqual([
      "code-file-config/app.yaml",
      "code-file-config/static.txt",
      "code-file-README.md",
    ])
    const card = screen.getByTestId("code-file-README.md")
    expect(card.querySelector("header")?.textContent).toBe("README.md3 lines")
    expect(card.querySelector("pre")?.textContent).toBe("# alpha\n\nThis line stays the same.\n")
    expect(within(tree()).queryByText("app.yaml")).toBeNull()
    expect(screen.getByTestId("filetree-generated").contains(card)).toBe(true)
  })

  it("heads each file's card as today's: a chevron that folds it, a file icon, its path, a button that copies the path, its line count", async () => {
    const written: string[] = []
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: (copied: string) => (written.push(copied), Promise.resolve()) },
    })
    await shown({ generated: { folder: FOLDER, files: TEMPLATE } })
    const card = await screen.findByTestId("code-file-README.md")
    const fold = within(card).getByRole("button", { name: "README.md" })
    expect(fold.getAttribute("aria-expanded")).toBe("true")
    expect(Array.from(fold.querySelectorAll("svg"), (icon) => icon.classList[1])).toEqual([
      "lucide-chevron-right",
      "lucide-file-code",
    ])
    // Beside the path, as today's: the stylesheet keeps the two together (.files-card-name).
    const copy = within(card).getByRole("button", { name: "Copy file path" })
    expect(copy.parentElement).toBe(fold.parentElement)
    expect(copy.parentElement?.classList.contains("files-card-name")).toBe(true)
    await userEvent.click(copy)
    expect(written).toEqual(["README.md"])
    expect(card.querySelector("header")?.textContent).toContain("3 lines")

    // Folded, it is its header alone, as long as the person leaves it so.
    await userEvent.click(fold)
    expect(fold.getAttribute("aria-expanded")).toBe("false")
    expect(card.querySelector("pre")).toBeNull()
    await userEvent.click(fold)
    expect(card.querySelector("pre")).not.toBeNull()
    Reflect.deleteProperty(navigator, "clipboard")
  })

  it("draws a file's text with each hidden character in it as a mark, and says why a file can't be shown in words that hold none", async () => {
    await shown({
      generated: {
        folder: FOLDER,
        files: [
          text("a.txt", "echo \u202Ehi\u200B\n"),
          {
            ...text("b.sh", ""),
            content: { _tag: "Unreadable", reason: "No such file: b\u202E.sh" },
          },
        ],
      },
    })
    const card = await screen.findByTestId("code-file-a.txt")
    expect(
      Array.from(card.querySelectorAll("mark.next-run-invisible"), (mark) => mark.textContent),
    ).toEqual(["U+202E", "U+200B"])
    expect(card.querySelector(".files-text")?.textContent).toBe("echo U+202EhiU+200B\n")
    expect(screen.getByTestId("code-file-b.sh").textContent).toContain(
      "Can't show this file: No such file: b[U+202E].sh",
    )
    expect(document.body.innerHTML).not.toMatch(/[\u202E\u200B]/u)
  })

  it("marks each invisible character, tab and line break in a file's name, in its card's header and in the tree, and copies the name as it is", async () => {
    const written: string[] = []
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: (copied: string) => (written.push(copied), Promise.resolve()) },
    })
    const odd = "in\u202Efra\u200Bx\ty\nz.sh"
    const long = "a\u200B".repeat(2_000)
    await shown({ generated: { folder: FOLDER, files: [text(odd, "echo\n"), text(long, "x\n")] } })
    const card = await screen.findByTestId(`code-file-${markedOneLine(odd)}`, {
      normalizer: (id) => id,
    })
    const path = card.querySelector(".files-card-path")
    const item = within(tree()).getAllByRole("treeitem")[1]
    const name = item?.querySelector(":scope > span")
    expect([
      [path?.textContent, path?.querySelectorAll("mark.next-run-invisible").length],
      [name?.textContent, item?.getAttribute("aria-label")],
    ]).toEqual([
      ["inU+202EfraU+200BxU+0009yU+000Az.sh", 4],
      ["inU+202EfraU+200BxU+0009yU+000Az.sh", "in[U+202E]fra[U+200B]x[U+0009]y[U+000A]z.sh"],
    ])
    await userEvent.click(within(card).getByRole("button", { name: "Copy file path" }))
    expect(written).toEqual([odd])
    // A name of 2,000 runs draws 1,000 marks, then says the rest isn't drawn, in its card and its tree item.
    const longCard = screen.getByTestId(`code-file-${markedOneLine(long)}`, {
      normalizer: (id) => id,
    })
    const longItem = within(tree()).getAllByRole("treeitem")[0]
    expect(
      [longCard.querySelector(".files-card-path"), longItem?.querySelector(":scope > span")].map(
        (drawn) => [
          drawn?.querySelectorAll("mark.next-run-invisible").length,
          drawn?.querySelector(".next-run-cut") !== null,
        ],
      ),
    ).toEqual([
      [1_000, true],
      [1_000, true],
    ])
    const named = Array.from(document.querySelectorAll("[aria-label], [title]"), (element) => [
      element.getAttribute("aria-label") ?? "",
      element.getAttribute("title") ?? "",
    ]).flat()
    expect(named.filter((said) => /[\u202E\u200B\t\n]/u.test(said))).toEqual([])
    Reflect.deleteProperty(navigator, "clipboard")
  })

  it("numbers each line of a file's text for the stylesheet's gutter, the text itself holding no number", async () => {
    const long = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n")
    await shown({ generated: { folder: FOLDER, files: [...TEMPLATE, text("long.txt", long)] } })
    await screen.findByTestId("code-file-long.txt")
    const code = (path: string) => screen.getByTestId(`code-file-${path}`).querySelector("code")
    expect(code("README.md")?.dataset.numbers).toBe("1\n2\n3")
    expect(code("README.md")?.textContent).toBe("# alpha\n\nThis line stays the same.\n")
    expect(code("long.txt")?.dataset.numbers?.split("\n")).toEqual(
      Array.from({ length: 12 }, (_, i) => String(i + 1)),
    )
  })

  it("draws a file's text in as many elements whatever its lines, as one text, so a copy gives the file", async () => {
    const lines = (count: number) =>
      Array.from({ length: count }, (_, i) => `line ${i + 1}\n`).join("")
    await shown({
      generated: {
        folder: FOLDER,
        files: [text("short.txt", lines(3)), text("long.txt", lines(3_000))],
      },
    })
    const card = (path: string) => screen.getByTestId(`code-file-${path}`)
    const elements = (path: string) => card(path).getElementsByTagName("*").length
    await screen.findByTestId("code-file-long.txt")
    expect(elements("long.txt")).toBe(elements("short.txt"))
    expect(card("long.txt").querySelector("pre")?.textContent).toBe(lines(3_000))
  })

  it("keeps every card open at 25 files", async () => {
    const many = Array.from({ length: 25 }, (_, i) =>
      text(`f${String(i).padStart(2, "0")}.txt`, "x\n"),
    )
    await shown({ generated: { folder: FOLDER, files: many } })
    await screen.findByTestId("code-file-f24.txt")
    expect(
      many.filter(
        ({ path }) => screen.getByTestId(`code-file-${path}`).querySelector("pre") === null,
      ),
    ).toHaveLength(0)
  })

  it("starts each card folded past 25 files, as today's, and opens the one picked in the tree", async () => {
    const many = Array.from({ length: 26 }, (_, i) =>
      text(`f${String(i).padStart(2, "0")}.txt`, "x\n"),
    )
    await shown({ generated: { folder: FOLDER, files: many } })
    const card = await screen.findByTestId("code-file-f07.txt")
    expect(card.querySelector("pre")).toBeNull()
    await userEvent.click(screen.getByRole("treeitem", { name: "f07.txt" }))
    expect(card.querySelector("pre")).not.toBeNull()
    expect(screen.getByTestId("code-file-f08.txt").querySelector("pre")).toBeNull()
  })

  it("says the generated folder is in the session's own, with a folder icon, as today's", async () => {
    await shown({ generated: { folder: FOLDER, files: TEMPLATE } })
    const folder = await screen.findByTitle(FOLDER)
    expect(folder.textContent).toBe("session/generated")
    expect(folder.previousElementSibling?.classList.contains("lucide-folder")).toBe(true)
  })

  it("says why a file shows no text, and that the folder holds more than it lists", async () => {
    await shown({
      generated: {
        folder: FOLDER,
        truncated: true,
        files: [
          { path: "logo.png", size: 2048, content: { _tag: "Binary" } },
          { path: "big.log", size: 900_000, content: { _tag: "TooLarge" } },
          { path: "late.txt", size: 3, content: { _tag: "Skipped" } },
          {
            path: "gone.txt",
            size: 3,
            content: { _tag: "Unreadable", reason: "It is no longer there." },
          },
        ],
      },
    })
    await screen.findByText("4 files generated")
    expect(
      screen.getByText("The folder holds more files: the panel lists the first 4."),
    ).toBeDefined()
    const said = (path: string) =>
      screen.getByTestId(`code-file-${path}`).querySelector("p")?.textContent
    expect(said("logo.png")).toBe("Binary file (2.0 KB), not shown.")
    expect(said("big.log")).toBe("File too large to display inline (878.9 KB).")
    expect(said("late.txt")).toBe(
      "The panel shows at most 4.0 MB of text at once, so this file's isn't shown.",
    )
    expect(said("gone.txt")).toBe("Can't show this file: It is no longer there.")
  })

  it("says why it shows nothing when the engine refuses the read", async () => {
    await shown({
      generated: fails({
        _tag: "GeneratedFolderUnreadable",
        folder: FOLDER,
        message: `The generated folder ${FOLDER}, or a folder in it, could not be listed.`,
      }),
    })
    expect((await screen.findByRole("alert")).textContent).toBe(
      `The generated folder ${FOLDER}, or a folder in it, could not be listed.`,
    )
  })

  it("stays hidden once the person hides it, as more files come", async () => {
    const generated = { folder: FOLDER, files: TEMPLATE.slice(0, 1) }
    const { split, live, reads } = await shown({ generated })
    await screen.findByText("1 file generated")
    await userEvent.click(screen.getByRole("button", { name: "Hide files workspace" }))
    generated.files = TEMPLATE
    act(() =>
      live.set({
        blocks: new Map([
          [
            "app",
            Schema.decodeUnknownSync(BlockView)({
              block: "app",
              tag: "Example",
              class: "task",
              status: { _tag: "Running" },
              actions: ["run"],
              outputs: {},
              files: [{ path: `${FOLDER}/README.md`, change: "created" }],
            }),
          ],
        ]),
      }),
    )
    await screen.findByText("3 files generated")
    expect(reads()).toBe(2)
    expect(split.dataset.files).toBe("hidden")
  })

  it("copies the folder's path, and says whether it did", async () => {
    const written: string[] = []
    let refuse = false
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: (copied: string) => {
          written.push(copied)
          return refuse ? Promise.reject(new Error("denied")) : Promise.resolve()
        },
      },
    })
    await shown({ generated: { folder: FOLDER, files: TEMPLATE } })
    const copy = await screen.findByRole("button", { name: `Copy full path: ${FOLDER}` })
    await userEvent.click(copy)
    expect(written).toEqual([FOLDER])
    expect((await screen.findByRole("status")).textContent).toBe("Copied")
    refuse = true
    await userEvent.click(copy)
    await screen.findByText("Not copied: denied")
    Reflect.deleteProperty(navigator, "clipboard")
  })

  it("shows the runbook or its files, one at a time, when narrow", async () => {
    const { split } = await shown()
    expect(split.dataset.narrow).toBe("runbook")
    await userEvent.click(screen.getByRole("button", { name: "Code" }))
    expect(split.dataset.narrow).toBe("files")
    expect(screen.getByRole("button", { name: "Code" }).getAttribute("aria-pressed")).toBe("true")
    await userEvent.click(screen.getByRole("button", { name: "Markdown" }))
    expect(split.dataset.narrow).toBe("runbook")
  })
})

describe("the Files panel's repository", () => {
  const INFRA = { block: "repo", folder: "/work/3fa85f64/infra" }
  const changed = (paths: ReadonlyArray<string>) => ({
    folder: INFRA.folder,
    files: paths.map((path) => ({
      path,
      change: "modified",
      additions: 1,
      deletions: 1,
      diff: {
        _tag: "Lines",
        lines: [
          { kind: "deletion", text: "a" },
          { kind: "addition", text: "b" },
        ],
      },
    })),
    total: paths.length,
  })
  const pressed = (name: string) =>
    screen.getByRole("button", { name }).getAttribute("aria-pressed")
  /** A block's run done, or running again, which the window reads the panel again after. */
  const ran = (
    live: ReturnType<typeof makeLiveStore>,
    status: unknown = { _tag: "Done", outcome: "success" },
  ) =>
    act(() =>
      live.set({
        blocks: new Map([
          [
            "repo",
            Schema.decodeUnknownSync(BlockView)({
              block: "repo",
              tag: "Example",
              class: "task",
              status,
              actions: ["run"],
              outputs: {},
            }),
          ],
        ]),
      }),
    )

  it("shows itself once a block registers a repository, with what changed in it", async () => {
    const given: Main = { repositories: [], changes: changed(["main.tf", "old.txt"]) }
    const { split, live, main } = await shown(given)
    await screen.findByText("Files generated by blocks and cloned repositories will appear here.")
    expect(split.dataset.files).toBe("hidden")
    expect(main.asked.filter(({ tag }) => tag === "GetRepositoryChanges")).toEqual([])

    given.repositories = [INFRA]
    ran(live)
    await screen.findByText("2 changed files")
    expect(split.dataset.files).toBe("shown")
    expect(pressed("Changed files 2")).toBe("true")
    expect(screen.getByTitle(INFRA.folder).textContent).toBe("./infra")
    expect(screen.getByRole("button", { name: `Copy full path: ${INFRA.folder}` })).toBeDefined()
    expect(screen.getByTestId("diff-file-main.tf")).toBeDefined()
    // Nothing to switch to without generated files.
    expect(screen.queryByRole("button", { name: "Repository" })).toBeNull()
    expect(main.asked.filter(({ tag }) => tag === "GetRepositoryChanges").at(-1)?.payload).toEqual({
      session: SESSION,
      block: "repo",
    })

    // A card the person folded stays folded as the panel reads the changes again.
    const header = within(screen.getByTestId("diff-file-main.tf")).getByRole("button", {
      name: /^main\.tf/,
    })
    await userEvent.click(header)
    given.changes = changed(["added.txt", "main.tf", "old.txt"])
    ran(live, { _tag: "Running" })
    await screen.findByText("3 changed files")
    expect(header.isConnected).toBe(true)
    expect(header.getAttribute("aria-expanded")).toBe("false")
  })

  it("switches between the repository, first, and the generated files, until the repository is gone", async () => {
    const given: Main = {
      generated: { folder: FOLDER, files: TEMPLATE },
      repositories: [INFRA],
      changes: changed([]),
    }
    const { live } = await shown(given)
    await screen.findByRole("button", { name: "Repository" })
    expect(pressed("Repository")).toBe("true")
    expect(pressed("Generated files 3")).toBe("false")
    // All files first, and no count while nothing changed.
    expect(pressed("All files")).toBe("true")
    expect(pressed("Changed files")).toBe("false")
    await screen.findByText("The repository has no files.")
    expect(screen.queryByText("3 files generated")).toBeNull()

    await userEvent.click(screen.getByRole("button", { name: "Generated files 3" }))
    expect(screen.getByText("3 files generated")).toBeDefined()
    expect(screen.queryByTestId("filetree-repository")).toBeNull()
    expect(pressed("Generated files 3")).toBe("true")
    await userEvent.click(screen.getByRole("button", { name: "Repository" }))
    expect(screen.getByTestId("filetree-repository")).toBeDefined()
    expect(screen.queryByText("3 files generated")).toBeNull()

    // Reset, the block has no repository: only the generated files are left.
    given.repositories = []
    ran(live)
    await screen.findByText("3 files generated")
    expect(screen.queryByRole("button", { name: "Repository" })).toBeNull()
  })

  it("says why it shows no changes, and why it can't list the repositories", async () => {
    await shown({
      repositories: [INFRA],
      changes: fails({
        _tag: "RepositoryUnreadable",
        folder: INFRA.folder,
        message: `git could not list the changes in ${INFRA.folder}.`,
      }),
    })
    await userEvent.click(await screen.findByRole("button", { name: "Changed files" }))
    expect((await screen.findByRole("alert")).textContent).toBe(
      `git could not list the changes in ${INFRA.folder}.`,
    )
    expect(pressed("Changed files")).toBe("true")
    cleanup()

    await shown({
      generated: { folder: FOLDER, files: TEMPLATE },
      repositories: fails({ _tag: "UnknownSession", session: SESSION }),
    })
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This runbook's session closed, so the panel can't show the repositories.",
    )
    expect(screen.getByText("3 files generated")).toBeDefined()
  })

  const entry = (name: string, kind: "file" | "folder", ignored = false) => ({
    name,
    kind,
    ...(ignored ? { ignored: true } : {}),
  })
  /** The checkout the e2e spec takes, and a log git ignores, as the engine lists them. */
  const listed = (path: string | undefined) =>
    path === undefined
      ? {
          folder: INFRA.folder,
          entries: [
            entry("README.md", "file"),
            entry("debug.log", "file", true),
            entry("main.tf", "file"),
            entry("modules", "folder"),
            entry("old.txt", "file"),
          ],
        }
      : { folder: INFRA.folder, path, entries: [entry("vpc", "folder")] }
  const allItems = () =>
    within(screen.getByRole("tree", { name: "All files" }))
      .queryAllByRole("treeitem")
      .map((item) => `${item.getAttribute("aria-label")}@${item.getAttribute("aria-level")}`)

  it("lists the repository's files on All files first, folders closed and listed as opened, what git ignores dimmed, and shows the file picked", async () => {
    const { main } = await shown({
      repositories: [INFRA],
      changes: changed([]),
      folder: listed,
      file: (path) => text(path, 'provider "aws" {\n  region = "us-east-1"\n}\n'),
    })
    await screen.findByRole("tree", { name: "All files" })
    expect(pressed("All files")).toBe("true")
    expect(allItems()).toEqual([
      "modules@1",
      "debug.log@1",
      "main.tf@1",
      "old.txt@1",
      "README.md@1",
    ])
    const log = screen.getByRole("treeitem", { name: "debug.log" })
    expect(log.dataset.dimmed).toBe("")
    expect(log.getAttribute("aria-description")).toBe("Ignored by git")
    expect(screen.getByRole("treeitem", { name: "main.tf" }).dataset.dimmed).toBeUndefined()
    expect(screen.getByText("Select a file to view its contents.")).toBeDefined()

    const mainTf = screen.getByRole("treeitem", { name: "main.tf" })
    await userEvent.click(mainTf)
    expect((await screen.findByTestId("code-file-main.tf")).textContent).toContain(
      'region = "us-east-1"',
    )
    expect(mainTf.getAttribute("aria-selected")).toBe("true")
    expect(screen.getByTestId("code-file-main.tf").textContent).toContain("3 lines")
    // Coloured, as a generated file's card is, once its worker answers.
    await waitFor(() =>
      expect(
        Array.from(
          screen.getByTestId("code-file-main.tf").querySelectorAll(".files-text .token.string"),
          (token) => token.textContent,
        ),
      ).toEqual(['"us-east-1"']),
    )

    const modules = screen.getByRole("treeitem", { name: "modules" })
    await userEvent.click(modules)
    await screen.findByRole("treeitem", { name: "vpc" })
    expect(allItems().slice(0, 2)).toEqual(["modules@1", "vpc@2"])
    // Closed and opened again, it is listed once.
    await userEvent.click(modules)
    expect(screen.queryByRole("treeitem", { name: "vpc" })).toBeNull()
    await userEvent.click(modules)
    expect(screen.getByRole("treeitem", { name: "vpc" })).toBeDefined()
    const folders = main.asked.filter(({ tag }) => tag === "GetRepositoryFolder")
    expect(folders.map(({ payload }) => payload)).toEqual([
      { session: SESSION, block: "repo" },
      { session: SESSION, block: "repo", path: "modules" },
    ])
    expect(main.asked.filter(({ tag }) => tag === "GetRepositoryFile").at(-1)?.payload).toEqual({
      session: SESSION,
      block: "repo",
      path: "main.tf",
    })
  })

  it("switches to Changed files as changes appear, and reads the file picked on All files again as they change", async () => {
    const given: Main = {
      repositories: [INFRA],
      changes: changed([]),
      folder: listed,
      file: (path) => text(path, "# first\n"),
    }
    const { live } = await shown(given)
    await screen.findByRole("tree", { name: "All files" })

    // The first change shows the changes.
    given.changes = changed(["main.tf"])
    ran(live)
    await screen.findByText("1 changed file")
    expect(pressed("Changed files 1")).toBe("true")
    expect(pressed("All files")).toBe("false")

    // Back on All files, a file picked is read again as the changes change.
    await userEvent.click(screen.getByRole("button", { name: "All files" }))
    await userEvent.click(await screen.findByRole("treeitem", { name: "main.tf" }))
    expect((await screen.findByTestId("code-file-main.tf")).textContent).toContain("# first")
    given.file = (path) => text(path, "# second\n")
    given.changes = changed(["main.tf", "old.txt"])
    ran(live, { _tag: "Running" })
    await screen.findByText("# second", { exact: false })
    // More changes stay on the tab the person chose.
    expect(pressed("All files")).toBe("true")
    expect(pressed("Changed files 2")).toBe("false")

    // So do changes read again after a read that failed: they didn't just appear.
    given.changes = fails({
      _tag: "RepositoryUnreadable",
      folder: INFRA.folder,
      message: "git could not list the changes.",
    })
    ran(live)
    await screen.findByRole("button", { name: "Changed files" })
    given.changes = changed(["main.tf", "old.txt"])
    ran(live, { _tag: "Running" })
    await screen.findByRole("button", { name: "Changed files 2" })
    expect(pressed("All files")).toBe("true")
  })

  it("switches from the generated files to the repository's changes as they appear", async () => {
    const given: Main = {
      generated: { folder: FOLDER, files: TEMPLATE },
      repositories: [INFRA],
      changes: changed([]),
    }
    const { live } = await shown(given)
    await userEvent.click(await screen.findByRole("button", { name: "Generated files 3" }))
    expect(screen.getByText("3 files generated")).toBeDefined()
    given.changes = changed(["main.tf"])
    ran(live)
    await screen.findByText("1 changed file")
    expect(pressed("Repository")).toBe("true")
    expect(pressed("Changed files 1")).toBe("true")
  })

  it("shows what the repository has checked out above its folder: its name, linked to its page, its branch and commit", async () => {
    await shown({
      repositories: [INFRA],
      changes: changed([]),
      info: () => ({
        folder: INFRA.folder,
        ref: "main",
        refType: "branch",
        commit: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
        remoteUrl: "https://github.com/acme/infra.git",
      }),
    })
    const link = await screen.findByRole("link", { name: "acme/infra" })
    expect(link.getAttribute("href")).toBe("https://github.com/acme/infra")
    expect(link.getAttribute("target")).toBe("_blank")
    const line = link.closest("p")
    expect(line?.textContent).toBe("acme/inframain4b825dc")
    expect(within(line as HTMLElement).getByRole("img", { name: "Branch" })).toBeDefined()
    expect(screen.queryByRole("combobox")).toBeNull()
  })

  it("says a tag, or the commit when detached, and why it can't say", async () => {
    const checkout: { value: unknown } = {
      value: { folder: INFRA.folder, ref: "v1.0.0", refType: "tag", commit: "4b825dc642cb" },
    }
    const given: Main = { repositories: [INFRA], changes: changed([]), info: () => checkout.value }
    const { live } = await shown(given)
    const tag = await screen.findByRole("img", { name: "Tag" })
    expect(tag.closest("p")?.textContent).toBe("infrav1.0.04b825dc")

    checkout.value = {
      folder: INFRA.folder,
      ref: "HEAD",
      refType: "detached",
      commit: "4b825dc642cb",
    }
    ran(live)
    const detached = await screen.findByRole("img", { name: "Detached at" })
    // No commit twice.
    expect(detached.closest("p")?.textContent).toBe("infra4b825dc")

    checkout.value = fails({
      _tag: "RepositoryUnreadable",
      folder: INFRA.folder,
      message: `git could not say what ${INFRA.folder} has checked out.`,
    })
    ran(live, { _tag: "Running" })
    await screen.findByText(`git could not say what ${INFRA.folder} has checked out.`)
    expect(screen.getByTitle(INFRA.folder).textContent).toBe("./infra")
  })

  it("shows another of two or more repositories as the person picks it in a dropdown", async () => {
    const MODULES = { block: "modules", folder: "/work/3fa85f64/modules" }
    const { main } = await shown({
      repositories: [INFRA, MODULES],
      changes: (block: string) => (block === "repo" ? changed([]) : changed(["vpc.tf"])),
      info: (block) => ({
        folder: block === "repo" ? INFRA.folder : MODULES.folder,
        ref: "main",
        refType: "branch",
        remoteUrl: `git@github.com:acme/${block === "repo" ? "infra" : "modules"}.git`,
      }),
    })
    const choice = await screen.findByRole("combobox", { name: "Repository shown" })
    await screen.findByRole("option", { name: "acme/modules (main) in ./modules" })
    expect(
      within(choice)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["acme/infra (main) in ./infra", "acme/modules (main) in ./modules"])
    expect((choice as HTMLSelectElement).value).toBe("repo")
    // The dropdown says what each has checked out: no line of its own.
    expect(screen.queryByRole("img", { name: "Branch" })).toBeNull()
    expect(screen.getByTitle(INFRA.folder).textContent).toBe("./infra")

    await userEvent.selectOptions(choice, "modules")
    await screen.findByText("1 changed file")
    expect(screen.getByTitle(MODULES.folder).textContent).toBe("./modules")
    expect((choice as HTMLSelectElement).value).toBe("modules")
    const asked = (command: string) =>
      main.asked
        .filter(({ tag }) => tag === command)
        .map(({ payload }) => (payload as { block: string }).block)
    expect(asked("GetRepositoryChanges")).toContain("modules")
    // Its own files listed, and its changes shown as they appear, as for the first repository.
    expect(asked("GetRepositoryFolder")).toEqual(["repo", "modules"])
    expect(pressed("Changed files 1")).toBe("true")
  })

  it("says why it can't list the repository's files, or show the file picked", async () => {
    await shown({
      repositories: [INFRA],
      changes: changed([]),
      folder: () =>
        fails({
          _tag: "RepositoryUnreadable",
          folder: INFRA.folder,
          message: `${INFRA.folder} is no longer there.`,
        }),
    })
    expect((await screen.findByRole("alert")).textContent).toBe(
      `${INFRA.folder} is no longer there.`,
    )
    cleanup()

    await shown({
      repositories: [INFRA],
      changes: changed([]),
      folder: listed,
      file: () => fails({ _tag: "NoRepository", session: SESSION, block: "repo" }),
    })
    await userEvent.click(await screen.findByRole("treeitem", { name: "main.tf" }))
    expect((await screen.findByRole("alert")).textContent).toBe(
      "repo has no repository now: it was reset, or runs again.",
    )
    cleanup()

    // A folder opened that can't be listed says why, and a top folder with more entries says so.
    await shown({
      repositories: [INFRA],
      changes: changed([]),
      folder: (path) =>
        path === undefined
          ? { ...listed(undefined), truncated: true }
          : fails({
              _tag: "RepositoryUnreadable",
              folder: INFRA.folder,
              message: "modules is no longer there.",
            }),
    })
    expect(
      await screen.findByText(
        "The repository's top folder holds more: the panel lists its first 5 entries.",
      ),
    ).toBeDefined()
    expect(screen.queryByRole("alert")).toBeNull()
    await userEvent.click(screen.getByRole("treeitem", { name: "modules" }))
    expect((await screen.findByRole("alert")).textContent).toBe("modules is no longer there.")
    // Closed, it says nothing of it.
    await userEvent.click(screen.getByRole("treeitem", { name: "modules" }))
    expect(screen.queryByRole("alert")).toBeNull()
  })
})

const ADDED = "Added since you last reviewed it"
const MODIFIED = "Modified since you last reviewed it"
const HOLDS = "Holds files changed since you last reviewed them"
const hashOf = (letter: string) => letter.repeat(64)

/** The Template's files after a new input: the README added, app.yaml's port changed. */
const reviewing = () => ({
  folder: FOLDER,
  files: [
    { ...text("README.md", "# beta\n"), hash: hashOf("a"), review: { _tag: "Added" } },
    {
      ...text("config/app.yaml", "name: beta\nport: 9090\nlog: on\n"),
      hash: hashOf("b"),
      review: {
        _tag: "Modified",
        lines: { additions: 1, deletions: 2, changed: [{ from: 2, to: 2 }], removedBefore: [3, 4] },
      },
    },
    { ...text("config/static.txt", "unchanged\n"), hash: hashOf("c") },
  ],
})

/** The lines a card marks under its text: each run of changed lines, and each line removed lines stood before. */
const marks = (card: HTMLElement) => ({
  changed: Array.from(
    card.querySelectorAll<HTMLElement>(".files-line-mark[data-changed]"),
    (mark) => mark.dataset.changed,
  ),
  removedBefore: Array.from(
    card.querySelectorAll<HTMLElement>(".files-line-mark[data-removed-before]"),
    (mark) => mark.dataset.removedBefore,
  ),
})

/** A tree item's description: what it says of the item's marks. */
const described = (name: string) =>
  screen.getByRole("treeitem", { name }).getAttribute("aria-description")

/** Each tree item's mark, by name: none for an item with none. */
const badges = () =>
  within(tree())
    .getAllByRole("treeitem")
    .map((item) => [item.getAttribute("aria-label"), item.querySelector("i")?.textContent ?? null])

describe("the generated files' review marks", () => {
  it("marks each file changed since the person reviewed it, its folders, and how many, until Dismiss all reviews them", async () => {
    const generated = reviewing()
    let answer: ((value: unknown) => void) | undefined
    const { reviews } = await shown({
      generated,
      review: () =>
        new Promise((resolve) => {
          answer = resolve
        }),
    })
    await screen.findByText("2 changed")
    // The count keeps its own words beside the marks', as when none show.
    expect(screen.getByText("3 files generated").tagName).toBe("SPAN")
    expect(described("README.md")).toBe(ADDED)
    expect(described("config")).toBe(HOLDS)
    await userEvent.click(screen.getByRole("treeitem", { name: "config" }))
    expect(described("app.yaml")).toBe(MODIFIED)
    expect(described("static.txt")).toBeNull()
    // A, M, and a dot after a folder holding one.
    expect(badges()).toEqual([
      ["config", ""],
      ["app.yaml", "M"],
      ["static.txt", null],
      ["README.md", "A"],
    ])

    // The marks go as the person dismisses them, before the engine answers.
    await userEvent.click(screen.getByRole("button", { name: "Dismiss all" }))
    expect(reviews()).toEqual([
      [
        { path: "README.md", hash: hashOf("a") },
        { path: "config/app.yaml", hash: hashOf("b") },
      ],
    ])
    expect(screen.queryByText("2 changed")).toBeNull()
    expect(described("README.md")).toBeNull()
    expect(described("config")).toBeNull()
    expect(screen.queryByRole("button", { name: "Dismiss all" })).toBeNull()

    // Then the files are read again: what the engine gives stays.
    generated.files = generated.files.map((file) => ({ ...file, review: undefined }))
    await act(async () => answer?.(undefined))
    expect(described("README.md")).toBeNull()
  })

  it("reviews the file picked once another is picked, as it is then, and a file by its card's Dismiss", async () => {
    const generated = reviewing()
    const { reviews, live, reads } = await shown({ generated })
    await screen.findByText("2 changed")
    await userEvent.click(screen.getByRole("treeitem", { name: "config" }))
    // Picked, it stays marked.
    await userEvent.click(screen.getByRole("treeitem", { name: "README.md" }))
    expect(reviews()).toEqual([])
    expect(described("README.md")).toBe(ADDED)
    // A block writes it again while it is picked.
    generated.files = [{ ...generated.files[0]!, hash: hashOf("d") }, ...generated.files.slice(1)]
    act(() =>
      live.set({
        ...live.get(),
        blocks: new Map([
          [
            "app",
            Schema.decodeUnknownSync(BlockView)({
              block: "app",
              tag: "Example",
              class: "task",
              status: { _tag: "Running" },
              actions: ["run"],
              outputs: {},
              files: [{ path: `${FOLDER}/README.md`, change: "modified" }],
            }),
          ],
        ]),
      }),
    )
    await waitFor(() => expect(reads()).toBe(2))
    await act(async () => {})
    // Reviewed as it is now; static.txt, picked next, has no mark to review.
    await userEvent.click(screen.getByRole("treeitem", { name: "static.txt" }))
    await userEvent.click(screen.getByRole("treeitem", { name: "app.yaml" }))
    expect(reviews()).toEqual([[{ path: "README.md", hash: hashOf("d") }]])

    const card = screen.getByTestId("code-file-config/app.yaml")
    await userEvent.click(within(card).getByRole("button", { name: "Dismiss config/app.yaml" }))
    expect(reviews().at(-1)).toEqual([{ path: "config/app.yaml", hash: hashOf("b") }])
  })

  it("shows a changed file's summary and lines in its card, and a file the engine marks again keeps its mark", async () => {
    const generated = reviewing()
    await shown({ generated, review: () => fails({ _tag: "UnknownSession", session: SESSION }) })
    await screen.findByText("2 changed")
    const card = (path: string) => screen.getByTestId(`code-file-${path}`)
    expect(card("README.md").dataset.change).toBe("Added")
    expect(card("README.md").querySelector("header")?.textContent).toBe(
      "README.mdAddedDismiss1 line",
    )
    expect(card("config/app.yaml").dataset.change).toBe("Modified")
    expect(card("config/app.yaml").querySelector(".files-card-summary")?.textContent).toBe(
      "Modified +1 -2",
    )
    expect(card("config/static.txt").dataset.change).toBeUndefined()
    // Its text whole, the changed line marked, and where lines were removed: before line 3, and at the end.
    expect(card("config/app.yaml").querySelector("pre")?.textContent).toBe(
      "name: beta\nport: 9090\nlog: on\n",
    )
    expect(marks(card("config/app.yaml"))).toEqual({ changed: ["2-2"], removedBefore: ["3", "4"] })
    // An added file's lines show as an unchanged one's, none of them marked.
    expect(marks(card("README.md"))).toEqual({ changed: [], removedBefore: [] })

    // The engine refused the review: the read after it marks the file again.
    await userEvent.click(
      within(card("README.md")).getByRole("button", { name: "Dismiss README.md" }),
    )
    await screen.findByText("2 changed")
    expect(card("README.md").dataset.change).toBe("Added")
  })

  it("marks each line of a run of changed lines, and no other", async () => {
    await shown({
      generated: {
        folder: FOLDER,
        files: [
          {
            ...text("runs.txt", "a\nb\nc\nd\ne\n"),
            hash: hashOf("e"),
            review: {
              _tag: "Modified",
              lines: {
                additions: 3,
                deletions: 0,
                changed: [
                  { from: 2, to: 3 },
                  { from: 5, to: 5 },
                ],
                removedBefore: [],
              },
            },
          },
        ],
      },
    })
    await screen.findByText("1 changed")
    expect(marks(screen.getByTestId("code-file-runs.txt"))).toEqual({
      changed: ["2-3", "5-5"],
      removedBefore: [],
    })
    // A jump to a change finds the first line of each run, and a scroll past one its last.
    for (const line of [2, 3, 5])
      expect(document.getElementById(`generated-file-runs.txt:${line}`)).not.toBeNull()
    // Its Dismiss is named for its file.
    expect(screen.getByRole("button", { name: "Dismiss runs.txt" }).textContent).toBe("Dismiss")
  })

  it("says beside Generated files that some changed, with a repository shown first", async () => {
    const folder = "/work/3fa85f64/infra"
    await shown({
      generated: reviewing(),
      repositories: [{ block: "repo", folder }],
      changes: { folder, files: [], total: 0 },
    })
    const button = await screen.findByRole("button", { name: "Generated files 3" })
    expect(button.getAttribute("aria-description")).toBe(
      "Files changed since you last reviewed them",
    )
    expect(button.querySelector(".files-dot")).not.toBeNull()
    await userEvent.click(button)
    await userEvent.click(screen.getByRole("button", { name: "Dismiss all" }))
    expect(button.getAttribute("aria-description")).toBeNull()
    expect(button.querySelector(".files-dot")).toBeNull()
  })

  it("brings a modified file's first change into view as it is picked, and an added file's card", async () => {
    const generated = reviewing()
    await shown({ generated })
    await screen.findByText("2 changed")
    // Element's, as testDom.ts stubs it: another prototype's would hide later tests' stubs.
    const prototype = globalThis.window.Element.prototype
    const own = prototype.scrollIntoView
    const scrolled: string[] = []
    prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.id)
    }
    try {
      await userEvent.click(screen.getByRole("treeitem", { name: "config" }))
      await userEvent.click(screen.getByRole("treeitem", { name: "app.yaml" }))
      await userEvent.click(screen.getByRole("treeitem", { name: "README.md" }))
      await userEvent.click(screen.getByRole("treeitem", { name: "static.txt" }))
    } finally {
      prototype.scrollIntoView = own
    }
    expect(scrolled).toEqual([
      "generated-file-config/app.yaml:2",
      "generated-file-README.md",
      "generated-file-config/static.txt",
    ])
  })
})

describe("the id of a generated file's card", () => {
  // An id is never drawn, but the guard reads each one, and a path may hold a tab or a line
  // break, which an id can't: the id is the path as one line, the invisible characters marked.
  it("holds the file's path as one line with each hidden character marked, which its tree item scrolls to", async () => {
    const odd = "in\u202Efra\u200Bx\ty\nz.sh"
    await shown({
      generated: { folder: FOLDER, files: [text(odd, "echo\n"), text("plain.txt", "x\n")] },
    })
    const id = `generated-file-${markedOneLine(odd)}`
    expect(id).toBe("generated-file-in[U+202E]fra[U+200B]x[U+0009]y[U+000A]z.sh")
    const card = await screen.findByTestId(`code-file-${markedOneLine(odd)}`, {
      normalizer: (name) => name,
    })
    expect(card.id).toBe(id)
    expect(document.getElementById(id)).toBe(card)
    // The id of a plain name is the name, as the scroll past a change and the jump to one find it.
    expect(document.getElementById("generated-file-plain.txt")).not.toBeNull()
    // Element's, as testDom.ts stubs it: another prototype's would hide later tests' stubs.
    const prototype = globalThis.window.Element.prototype
    const own = prototype.scrollIntoView
    const scrolled: string[] = []
    prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.id)
    }
    try {
      await userEvent.click(screen.getByRole("treeitem", { name: markedOneLine(odd) }))
    } finally {
      prototype.scrollIntoView = own
    }
    expect(scrolled).toEqual([id])
  })
})

describe("scrolling down past the generated files' marks", () => {
  /** The panel, each file's end where `ends` puts it in its scroll coordinates, and a scroll of it. */
  const laidOut = async (ends: Readonly<Record<string, number>>) => {
    const generated = reviewing()
    // The engine takes each review: the read after it marks those files no more.
    const split = await shown({
      generated,
      review: (files) => {
        const paths = new Set((files as ReadonlyArray<{ path: string }>).map(({ path }) => path))
        generated.files = generated.files.map((file) =>
          paths.has(file.path) ? { ...file, review: undefined } : file,
        )
        return undefined
      },
    })
    await screen.findByText("2 changed")
    const panel = screen.getByRole("complementary", { name: "Files" })
    // jsdom lays nothing out: the panel's top is at 100, and each element
    // given ends where `ends` says, wherever the panel is scrolled to.
    Object.defineProperty(panel, "scrollTop", { value: 0, writable: true, configurable: true })
    panel.getBoundingClientRect = () => DOMRect.fromRect({ y: 100, height: 600 })
    for (const [id, end] of Object.entries(ends)) {
      const element = document.getElementById(id)
      if (element === null) throw new Error(`nothing is ${id}`)
      element.getBoundingClientRect = () =>
        DOMRect.fromRect({ y: 100 + end - 10 - panel.scrollTop, height: 10 })
    }
    /** Scrolls the panel to `top`, as the person does with the wheel, or as the window does. */
    const scrollTo = async (top: number, { byWheel = true } = {}) => {
      if (byWheel) fireEvent.wheel(panel)
      panel.scrollTop = top
      fireEvent.scroll(panel)
      await act(async () => {})
    }
    return { ...split, panel, scrollTo }
  }

  it("reviews a changed file past its last change, or past its card when the engine gives no lines", async () => {
    const { reviews, panel, scrollTo } = await laidOut({
      "generated-file-README.md": 300,
      "generated-file-config/app.yaml:2": 500,
      "generated-file-config/app.yaml:4": 700,
      "generated-file-config/app.yaml": 800,
      "generated-file-config/static.txt": 900,
    })
    // Room to scroll the last file past the top while some are marked.
    expect(panel.querySelector(".files-review-room") === null).toBe(false)

    // The window's scrolls, as a pick brings a file into view, review nothing.
    await scrollTo(400, { byWheel: false })
    await scrollTo(250, { byWheel: false })
    expect(reviews()).toEqual([])

    // README.md is added: past its card.
    await scrollTo(350)
    expect(reviews()).toEqual([[{ path: "README.md", hash: hashOf("a") }]])
    // app.yaml: past its first change isn't past its last.
    await scrollTo(650)
    expect(reviews()).toHaveLength(1)
    // Its last is the lines removed at its end, before its card ends.
    await scrollTo(750)
    expect(reviews().at(-1)).toEqual([{ path: "config/app.yaml", hash: hashOf("b") }])
    // Not an element: printing one hangs bun's diff.
    await waitFor(() => expect(screen.queryByText(/^\d+ changed$/) === null).toBe(true))
    expect(panel.querySelector(".files-review-room") === null).toBe(true)
    expect(reviews()).toHaveLength(2)
  })

  it("reviews no file whose card the person folded, as it shows no change", async () => {
    const { reviews, scrollTo } = await laidOut({
      "generated-file-README.md": 300,
      "generated-file-config/app.yaml:4": 700,
    })
    const readme = screen.getByTestId("code-file-README.md")
    await userEvent.click(within(readme).getByRole("button", { name: "README.md" }))
    expect(readme.querySelector("pre")).toBeNull()
    await scrollTo(350)
    expect(reviews()).toEqual([])
    await scrollTo(750)
    expect(reviews()).toEqual([[{ path: "config/app.yaml", hash: hashOf("b") }]])
  })

  it("reviews none on a scroll up, nor a file already past", async () => {
    const { reviews, scrollTo } = await laidOut({
      "generated-file-README.md": 300,
      "generated-file-config/app.yaml:4": 700,
    })
    await scrollTo(800, { byWheel: false })
    await scrollTo(200)
    await scrollTo(250)
    expect(reviews()).toEqual([])
    // Both in one scroll down.
    await scrollTo(700)
    expect(reviews()).toEqual([
      [
        { path: "README.md", hash: hashOf("a") },
        { path: "config/app.yaml", hash: hashOf("b") },
      ],
    ])
  })
})

/**
 * The split shown, its pane `pane` wide while it shows the layout's own
 * width and as wide as the width it shows otherwise, as app.css lays it
 * out, in a split `width` wide. Its divider has the pointer capture a
 * browser gives, and the window follows the settings, so what a test
 * streams on `WatchSettings` reaches it.
 */
const laidOut = async (given: Main = {}, pane = 637, width = 1280) => {
  const split = await shown(given)
  const runbook = split.split.querySelector<HTMLElement>(".app-main")
  const divider = screen.getByRole("separator", { name: "Resize the runbook" })
  if (runbook === null) throw new Error("no pane")
  runbook.getBoundingClientRect = () => {
    const sized = split.split.style.getPropertyValue("--runbook-width")
    return DOMRect.fromRect({ width: sized === "" ? pane : Number.parseFloat(sized), height: 900 })
  }
  Object.defineProperty(split.split, "clientWidth", { configurable: true, value: width })
  let captured = false
  Object.assign(divider, {
    setPointerCapture: () => (captured = true),
    hasPointerCapture: () => captured,
    releasePointerCapture: () => (captured = false),
  })
  await waitFor(() =>
    expect(split.main.asked.some(({ tag }) => tag === "WatchSettings")).toBe(true),
  )
  const down = (x: number) =>
    fireEvent.pointerDown(divider, { button: 0, pointerId: 1, clientX: x })
  const move = (x: number) => fireEvent.pointerMove(divider, { pointerId: 1, clientX: x })
  const up = (x: number) => fireEvent.pointerUp(divider, { pointerId: 1, clientX: x })
  // The browser took the pointer back: a cancel says nothing of where it is.
  const cancel = () => fireEvent.pointerCancel(divider, { pointerId: 1, clientX: 0 })
  const drag = (from: number, to: number) => {
    down(from)
    if (to !== from) move(to)
    up(to)
  }
  /** The width the split shows, as its CSS says: null for the layout's own. */
  const shownWidth = () =>
    split.split.dataset.sized === undefined
      ? null
      : split.split.style.getPropertyValue("--runbook-width")
  return { ...split, divider, down, move, up, cancel, drag, shownWidth }
}

type Laid = Awaited<ReturnType<typeof laidOut>>

/** Long enough for what the window sent to reach main, and what main sent to reach the window and be drawn. */
const landed = () =>
  act(
    () =>
      new Promise((resolve) => {
        setTimeout(resolve, 15)
      }),
  )

describe("the divider beside the Files panel", () => {
  /** Until the window has sent `count` settings changes. */
  const sent = async (changes: () => ReadonlyArray<unknown>, count: number) => {
    for (let tries = 0; tries < 100 && changes().length < count; tries++)
      await act(
        () =>
          new Promise((resolve) => {
            setTimeout(resolve, 5)
          }),
      )
    return changes()
  }

  it("drags the runbook's width, which the engine keeps, and a click leaves it", async () => {
    const { drag, changes, shownWidth } = await laidOut()
    expect(shownWidth()).toBeNull()
    drag(637, 637)
    expect(shownWidth()).toBeNull()
    drag(637, 757)
    expect(shownWidth()).toBe("757px")
    expect(await sent(changes, 1)).toEqual([{ runbookWidth: 757 }])
  })

  it("keeps the width dragged to when the drag is cancelled, as when it ends", async () => {
    const { down, move, cancel, changes, shownWidth } = await laidOut()
    down(637)
    move(757)
    cancel()
    expect(shownWidth()).toBe("757px")
    expect(await sent(changes, 1)).toEqual([{ runbookWidth: 757 }])
    // One that never moved leaves the width as it was, and asks to keep nothing.
    down(757)
    cancel()
    expect(shownWidth()).toBe("757px")
    await act(
      () =>
        new Promise((resolve) => {
          setTimeout(resolve, 30)
        }),
    )
    expect(changes()).toEqual([{ runbookWidth: 757 }])
  })

  it("keeps the runbook at least 400px and leaves the panel its room", async () => {
    const { drag, changes } = await laidOut()
    drag(637, -400)
    drag(637, 3000)
    expect(await sent(changes, 2)).toEqual([{ runbookWidth: 400 }, { runbookWidth: 848 }])
  })

  it("moves 16px for an arrow key, and gives the layout's width back on a double-click", async () => {
    const { divider, changes, shownWidth } = await laidOut({ settings: { runbookWidth: 757 } }, 757)
    expect(shownWidth()).toBe("757px")
    divider.focus()
    await userEvent.keyboard("{ArrowLeft}")
    expect(shownWidth()).toBe("741px")
    await userEvent.dblClick(divider)
    expect(shownWidth()).toBeNull()
    expect(await sent(changes, 2)).toEqual([{ runbookWidth: 741 }, { runbookWidth: null }])
  })

  it("goes back to the settings' width when the engine doesn't keep the new one", async () => {
    const { drag, changes, shownWidth } = await laidOut(
      {
        settings: { runbookWidth: 500 },
        change: () =>
          fails({ _tag: "SettingsNotSaved", file: "/s.json", message: "The disk is full." }),
      },
      500,
    )
    drag(500, 600)
    expect(shownWidth()).toBe("600px")
    await sent(changes, 1)
    await act(
      () =>
        new Promise((resolve) => {
          setTimeout(resolve, 30)
        }),
    )
    expect(shownWidth()).toBe("500px")
  })
})

describe("the divider's presses", () => {
  it("takes a press that moves 4px or less as a click: the divider stays, and nothing is saved", async () => {
    const { down, move, up, cancel, changes, shownWidth } = await laidOut()
    for (const jitter of [1, 2, -2, 4]) {
      down(637)
      move(637 + jitter)
      expect(shownWidth()).toBeNull()
      up(637 + jitter)
    }
    down(637)
    move(639)
    cancel()
    await landed()
    expect(shownWidth()).toBeNull()
    expect(changes()).toEqual([])
  })

  it("saves only the reset of a double-click whose presses jitter", async () => {
    const { down, move, up, divider, changes, shownWidth } = await laidOut()
    down(637)
    move(638)
    up(638)
    down(637)
    move(635)
    up(635)
    fireEvent.doubleClick(divider)
    expect(shownWidth()).toBeNull()
    await landed()
    expect(changes()).toEqual([{ runbookWidth: null }])
  })

  it("drags once a press moves past 4px, and keeps dragging back within it, saving once, on release", async () => {
    const { down, move, up, changes, shownWidth } = await laidOut()
    down(637)
    move(641)
    expect(shownWidth()).toBeNull()
    move(642)
    expect(shownWidth()).toBe("642px")
    move(638)
    expect(shownWidth()).toBe("638px")
    await landed()
    expect(changes()).toEqual([])
    up(638)
    expect(shownWidth()).toBe("638px")
    await landed()
    expect(changes()).toEqual([{ runbookWidth: 638 }])
  })
})

/** The settings the engine holds with the runbook `width`, as main sends them. */
const settingsWith = (width: number | null) => ({
  settings: { ...SETTINGS, runbookWidth: width },
  file: "/s.json",
  problems: [],
})

/** The width a `ChangeSettings` asks for, as the protocol reads it: one that names none fails. */
const askedWidth = Schema.decodeUnknownSync(Settings.fields.runbookWidth)

/**
 * The engine's settings store, from the runbook width `initial`, as a test
 * drives it. Each `ChangeSettings` waits until the test answers it, oldest
 * or newest first: answering applies its width, or refuses it as a full
 * disk does. After an answer the engine streams the settings it holds on
 * `WatchSettings`, as its watch does once a change is saved.
 */
const settingsEngine = (initial: number | null) => {
  let holds = initial
  const asks: Array<{ readonly width: number | null; readonly answer: (value: unknown) => void }> =
    []
  /** Answers one ask, and waits for the answer to land. */
  const answer = async (which: "oldest" | "newest", outcome: "applied" | "refused" = "applied") => {
    const ask = which === "oldest" ? asks.shift() : asks.pop()
    if (ask === undefined) throw new Error("No width is asked for.")
    if (outcome === "refused")
      ask.answer(fails({ _tag: "SettingsNotSaved", file: "/s.json", message: "The disk is full." }))
    else {
      holds = ask.width
      ask.answer({ _tag: "Changed", settings: settingsWith(holds) })
    }
    await landed()
  }
  /** Streams the settings the engine holds now. */
  const echo = async (main: FakeMain) => {
    main.stream("WatchSettings", [settingsWith(holds)])
    await landed()
  }
  const settle = async (
    main: FakeMain,
    which: "oldest" | "newest",
    outcome: "applied" | "refused" = "applied",
  ) => {
    await answer(which, outcome)
    await echo(main)
  }
  return {
    given: {
      settings: { runbookWidth: initial },
      change: (changes: Record<string, unknown>) =>
        new Promise((resolve) => {
          asks.push({ width: askedWidth(changes.runbookWidth), answer: resolve })
        }),
    } satisfies Main,
    /** The widths asked for and not answered, oldest first. */
    asked: () => asks.map(({ width }) => width),
    /** The width the engine holds. */
    holds: () => holds,
    answer,
    /** Answers one ask, then streams the settings. */
    settle,
    /** Settles the asks, `which` first each time, until the window sends no more. */
    settleAll: async (main: FakeMain, which: "oldest" | "newest") => {
      await landed()
      while (asks.length > 0) {
        await settle(main, which)
        await landed()
      }
    },
    /** A change to the width that is not the window's, which the engine streams. */
    changeElsewhere: async (main: FakeMain, width: number | null) => {
      holds = width
      await echo(main)
    },
  }
}

describe("the divider's saves", () => {
  /** The divider dragged from 600px to 450px. */
  const dragTo450 = ({ drag }: Laid) => drag(600, 450)
  /** The divider dragged from 600px to 450px, then the browser takes the pointer back. */
  const cancelledAt450 = ({ down, move, cancel }: Laid) => {
    down(600)
    move(450)
    cancel()
  }
  const reset = ({ divider }: Laid) => fireEvent.doubleClick(divider)
  const arrowRight = ({ divider }: Laid) => fireEvent.keyDown(divider, { key: "ArrowRight" })
  const arrowLeft = ({ divider }: Laid) => fireEvent.keyDown(divider, { key: "ArrowLeft" })

  // The engine answers the saves in flight newest first, as it did in CI
  // run 47044400205: it applied a width saved before a reset after the reset.
  it.each([
    ["a drag, then a reset", [dragTo450, reset], null],
    ["a reset, then a drag", [reset, dragTo450], "450px"],
    ["a cancelled drag, then an arrow key", [cancelledAt450, arrowRight], "466px"],
  ] as const)(
    "has the engine keep the width asked for last, after %s, and shows it, whatever order the engine answers in",
    async (_, gestures, last) => {
      const engine = settingsEngine(600)
      const laid = await laidOut(engine.given, 600)
      for (const gesture of gestures) gesture(laid)
      await engine.settleAll(laid.main, "newest")
      expect(engine.holds()).toBe(last === null ? null : Number.parseFloat(last))
      expect(laid.shownWidth()).toBe(last)
    },
  )

  it("shows the reset while it is out once the engine refused the drag before it, then the width the engine keeps", async () => {
    const engine = settingsEngine(600)
    const laid = await laidOut(engine.given, 600)
    dragTo450(laid)
    reset(laid)
    await landed()
    await engine.settle(laid.main, "oldest", "refused")
    expect(laid.shownWidth()).toBeNull()
    await engine.settleAll(laid.main, "oldest")
    expect(engine.holds()).toBeNull()
    expect(laid.shownWidth()).toBeNull()
  })

  it("shows the reset while it is out, then the drag's width the engine kept once it refuses the reset", async () => {
    const engine = settingsEngine(600)
    const laid = await laidOut(engine.given, 600)
    dragTo450(laid)
    reset(laid)
    await landed()
    await engine.settle(laid.main, "oldest")
    expect(laid.shownWidth()).toBeNull()
    await landed()
    await engine.settle(laid.main, "oldest", "refused")
    expect(engine.holds()).toBe(450)
    expect(laid.shownWidth()).toBe("450px")
  })

  it("shows the width asked for last while it is out, though an answer before it was for the same width", async () => {
    const engine = settingsEngine(600)
    const laid = await laidOut(engine.given, 600)
    arrowRight(laid)
    arrowRight(laid)
    arrowLeft(laid)
    expect(laid.shownWidth()).toBe("616px")
    await engine.settle(laid.main, "oldest")
    expect(laid.shownWidth()).toBe("616px")
    // The first answer was for 616 too, and left the third ask's 616 held,
    // so the engine's 632 doesn't show while that ask is out.
    await engine.settle(laid.main, "oldest")
    expect(engine.holds()).toBe(632)
    expect(engine.asked()).toEqual([616])
    expect(laid.shownWidth()).toBe("616px")
    await engine.settle(laid.main, "oldest")
    expect(laid.changes()).toEqual([
      { runbookWidth: 616 },
      { runbookWidth: 632 },
      { runbookWidth: 616 },
    ])
    expect(engine.holds()).toBe(616)
    expect(laid.shownWidth()).toBe("616px")
  })

  it("shows what the engine holds once it answered, though that is the width the window showed before it asked", async () => {
    const engine = settingsEngine(450)
    const laid = await laidOut(engine.given, 450)
    reset(laid)
    await landed()
    expect(engine.asked()).toEqual([null])
    await engine.answer("oldest")
    expect(laid.shownWidth()).toBeNull()
    // The engine kept 450 again before its watch read the settings, so it
    // streams only 450: the width the window showed before the reset.
    await engine.changeElsewhere(laid.main, 450)
    expect(engine.holds()).toBe(450)
    expect(laid.shownWidth()).toBe("450px")
  })
})

describe("a card's syntax colours", () => {
  const HCL = [
    "# The VPC module, pinned",
    "terraform {",
    '  source = "git::git@github.com:acme/modules.git//vpc?ref=v1.2.0"',
    "}",
    "",
    "inputs = {",
    '  name    = "main"',
    "  num_azs = 3",
    "  enabled = true",
    "}",
    "",
  ].join("\n")
  const YAML = "# The app's settings\nname: main\nport: 8080\ndebug: false\n"
  /** The most characters a card colours, as the docs say. */
  const MAX_CHARS = 8192
  /** The longest line a card colours, as the docs say. */
  const MAX_LINE = 1000
  /** The most characters the generated files' cards colour in all, as the docs say. */
  const BUDGET = 32 * 1024
  /** One line of HCL of exactly `length` characters, a long run in a string. */
  const longLine = (length: number) => `v = "${"QUJD".repeat(length).slice(0, length - 6)}"`
  /** `length` characters of HCL, in its short lines. */
  const hclOf = (length: number) => HCL.repeat(Math.ceil(length / HCL.length)).slice(0, length)
  /** Until no card waits for its colours: they come from a worker. */
  const colours = () =>
    waitFor(
      () =>
        expect(document.querySelectorAll('.files-text[data-colour="colouring"]')).toHaveLength(0),
      { timeout: 5000 },
    )
  /** The text of each token of `kind` in a file's card, in order. */
  const tokens = (path: string, kind = "token") =>
    Array.from(
      screen.getByTestId(`code-file-${path}`).querySelectorAll(`.files-text .token.${kind}`),
      (token) => token.textContent,
    )

  it("colours an HCL and a YAML file by its language, as today's, and keeps its text as it is", async () => {
    await shown({
      generated: {
        folder: FOLDER,
        files: [text("live/terragrunt.hcl", HCL), text("app.yml", YAML)],
      },
    })
    await screen.findByTestId("code-file-live/terragrunt.hcl")
    await colours()
    expect(tokens("live/terragrunt.hcl", "comment")).toEqual(["# The VPC module, pinned"])
    expect(tokens("live/terragrunt.hcl", "string")).toEqual([
      '"git::git@github.com:acme/modules.git//vpc?ref=v1.2.0"',
      '"main"',
    ])
    expect(tokens("live/terragrunt.hcl", "number")).toEqual(["3"])
    expect(tokens("live/terragrunt.hcl", "boolean")).toEqual(["true"])
    expect(tokens("app.yml", "comment")).toEqual(["# The app's settings"])
    expect(tokens("app.yml", "number")).toEqual(["8080"])
    // The numbers stay the stylesheet's, and a copy gives the file.
    const code = screen.getByTestId("code-file-live/terragrunt.hcl").querySelector("code")
    expect(code?.dataset.numbers?.split("\n")).toHaveLength(10)
    expect(code?.textContent).toBe(HCL)
    // Each element is a token, by its classes, with no style of its own: the
    // stylesheet colours it. The text between tokens is no element.
    const shownText = code?.querySelector(".files-text")
    expect(
      Array.from(shownText?.querySelectorAll("*") ?? [], (element) => element.className).filter(
        (name) => !name.startsWith("token "),
      ),
    ).toEqual([])
    expect(shownText?.querySelectorAll("[style]")).toHaveLength(0)
    expect(
      Array.from(shownText?.childNodes ?? [], (node) => [node.nodeName, node.textContent]).slice(
        0,
        4,
      ),
    ).toEqual([
      ["SPAN", "# The VPC module, pinned"],
      ["#text", "\n"],
      ["SPAN", "terraform"],
      ["#text", " "],
    ])
  })

  it("colours each language runbooks generate, by the file's extension as today's reads it", async () => {
    // Each file, and a token only its language's grammar gives it.
    const coloured: Record<string, readonly [string, string, ReadonlyArray<string>]> = {
      "main.tf": ["terraform {}\n", "keyword", ["terraform"]],
      "prod.tfvars": ['region = "us-east-1"\n', "property", ["region"]],
      "state.tfstate": ['{"version": 4}\n', "property", ['"version"']],
      "data.json": ['{"a": 1}\n', "property", ['"a"']],
      "k8s/deploy.yaml": ["replicas: 2\n", "key", ["replicas"]],
      "run.sh": ['echo "hi"\n', "builtin", ["echo"]],
      // Today's reads `prod.env`'s extension as `.env`; a bare `.env` has none.
      "prod.env": ['export A="1"\n', "assign-left", ["A"]],
      "NOTES.MD": ["# Notes\n", "title", ["#", " Notes"]],
      "index.ts": ["let a: string = 1\n", "builtin", ["string"]],
      "main.go": ["package main\n", "keyword", ["package"]],
      "app.py": ["def f(): pass\n", "keyword", ["def", "pass"]],
      // Today's reads these as JSON too, when the name has a stem.
      "web.eslintrc": ['{"root": true}\n', "property", ['"root"']],
      "web.prettierrc": ['{"semi": false}\n', "property", ['"semi"']],
      "web.babelrc": ['{"presets": []}\n', "property", ['"presets"']],
      "base.tsconfig": ['{"files": []}\n', "property", ['"files"']],
      "base.jsconfig": ['{"include": []}\n', "property", ['"include"']],
      "app.package": ['{"name": "app"}\n', "property", ['"name"']],
    }
    await shown({
      generated: {
        folder: FOLDER,
        files: Object.entries(coloured).map(([path, [body]]) => text(path, body)),
      },
    })
    await screen.findByTestId("code-file-main.tf")
    await colours()
    for (const [path, [, kind, want]] of Object.entries(coloured))
      expect([path, tokens(path, kind)]).toEqual([path, [...want]])
  })

  /** Each token in a file's card, in order: its classes and its text. */
  const drawnTokens = (path: string) =>
    Array.from(
      screen.getByTestId(`code-file-${path}`).querySelectorAll(".files-text .token"),
      (token) => [token.className, token.textContent],
    )

  it("colours .tofu as HCL, and .bash, .zsh and .fish as shell, each token as that grammar gives it", async () => {
    const hcl = [
      ["token keyword", "terraform"],
      ["token punctuation", "{"],
      ["token property", "required_version"],
      ["token punctuation", "="],
      ["token string", '"1.6"'],
      ["token punctuation", "}"],
    ]
    // Only shell's grammar takes `echo` for a builtin, and a class name too.
    const shell = [
      ["token builtin class-name", "echo"],
      ["token string", '"hi"'],
    ]
    const echo = 'echo "hi"\n'
    await shown({
      generated: {
        folder: FOLDER,
        files: [
          text("main.tofu", 'terraform {\n  required_version = "1.6"\n}\n'),
          text("run.bash", echo),
          text("run.zsh", echo),
          text("run.fish", echo),
        ],
      },
    })
    await screen.findByTestId("code-file-main.tofu")
    await colours()
    expect(drawnTokens("main.tofu")).toEqual(hcl)
    for (const path of ["run.bash", "run.zsh", "run.fish"])
      expect([path, drawnTokens(path)]).toEqual([path, shell])
  })

  it("colours each of the JSON extensions as JSON: a null, and a colon, which HCL's grammar doesn't give", async () => {
    // HCL colours `"a"` as a property too, but not the colon or the null.
    const json = [
      ["token punctuation", "{"],
      ["token property", '"a"'],
      ["token operator", ":"],
      ["token null keyword", "null"],
      ["token punctuation", "}"],
    ]
    const paths = [
      "a.json",
      "a.tfstate",
      "web.eslintrc",
      "web.prettierrc",
      "web.babelrc",
      "base.tsconfig",
      "base.jsconfig",
      "app.package",
    ]
    await shown({
      generated: { folder: FOLDER, files: paths.map((path) => text(path, '{"a": null}\n')) },
    })
    await screen.findByTestId("code-file-a.json")
    await colours()
    for (const path of paths) expect([path, drawnTokens(path)]).toEqual([path, json])
  })

  it("shows a file in no language it colours as plain text, as one text", async () => {
    const plain = {
      ".gitignore": "dist/\n",
      "notes.txt": "a: 1\n",
      Dockerfile: "FROM alpine\n",
      "app.tsx": "const a = <b />\n",
      "page.mdx": "# Page\n",
      ".env": "A=1\n",
      ".eslintrc": '{"root": true}\n',
      // The extension is the file name's, not the path's.
      "config/.env": "A=1\n",
      "config/.json": '{"a": 1}\n',
      "dir.json/file": '{"a": 1}\n',
    }
    await shown({
      generated: {
        folder: FOLDER,
        files: Object.entries(plain).map(([path, body]) => text(path, body)),
      },
    })
    await screen.findByTestId("code-file-notes.txt")
    await colours()
    for (const [path, body] of Object.entries(plain)) {
      const shownText = screen.getByTestId(`code-file-${path}`).querySelector(".files-text")
      expect([path, shownText?.childNodes.length, shownText?.textContent]).toEqual([path, 1, body])
    }
  })

  it("colours a text at its limit, and shows a longer one plain, as the docs say", async () => {
    await shown({
      generated: {
        folder: FOLDER,
        files: [text("at.tf", hclOf(MAX_CHARS)), text("past.tf", hclOf(MAX_CHARS + 1))],
      },
    })
    await screen.findByTestId("code-file-past.tf")
    await colours()
    expect(tokens("at.tf").length).toBeGreaterThan(0)
    expect(tokens("past.tf")).toEqual([])
  })

  it("counts its limit in characters, as the docs do, not bytes", async () => {
    const line = "# café, naïve, über\n"
    const atLimit = line.repeat(Math.ceil(MAX_CHARS / line.length)).slice(0, MAX_CHARS)
    expect(new TextEncoder().encode(atLimit).length).toBeGreaterThan(MAX_CHARS)
    await shown({ generated: { folder: FOLDER, files: [text("accents.tf", atLimit)] } })
    await screen.findByTestId("code-file-accents.tf")
    await colours()
    expect(tokens("accents.tf", "comment").length).toBeGreaterThan(0)
  })

  it("shows a text with a line longer than its limit plain, as the docs say", async () => {
    // A long run in a line costs Prism the square of its length.
    expect(longLine(MAX_LINE)).toHaveLength(MAX_LINE)
    await shown({
      generated: {
        folder: FOLDER,
        files: [
          text("at.tf", `${HCL}${longLine(MAX_LINE)}\n`),
          text("past.tf", `${HCL}${longLine(MAX_LINE + 1)}\n`),
        ],
      },
    })
    await screen.findByTestId("code-file-past.tf")
    await colours()
    expect(tokens("at.tf", "comment")).toEqual(["# The VPC module, pinned"])
    expect(tokens("past.tf")).toEqual([])
  })

  it("counts a last line with no newline after it as any other: at its limit it colours, one past it shows plain", async () => {
    await shown({
      generated: {
        folder: FOLDER,
        files: [
          text("at.tf", HCL + longLine(MAX_LINE)),
          text("past.tf", HCL + longLine(MAX_LINE + 1)),
        ],
      },
    })
    await screen.findByTestId("code-file-past.tf")
    await colours()
    expect(tokens("at.tf", "comment")).toEqual(["# The VPC module, pinned"])
    expect(tokens("past.tf")).toEqual([])
  })

  it("colours the open cards to a total of characters, in the panel's order, skipping a card that would pass it", async () => {
    // To 32,576 characters; then a card that would pass the total; then
    // one that reaches it exactly; then one a character past it.
    const sizes = [
      ["1.tf", MAX_CHARS],
      ["2.tf", MAX_CHARS],
      ["3.tf", MAX_CHARS],
      ["4.tf", 8000],
      ["5.tf", MAX_CHARS],
      ["6.tf", 192],
      ["7.tf", 1],
    ] as const
    expect(3 * MAX_CHARS + 8000 + 192).toBe(BUDGET)
    await shown({
      generated: {
        folder: FOLDER,
        files: [
          // Plain, so it counts for nothing.
          text("0-notes.txt", hclOf(MAX_CHARS)),
          ...sizes.map(([path, size]) => text(path, hclOf(size))),
        ],
      },
    })
    await screen.findByTestId("code-file-7.tf")
    await colours()
    expect(sizes.map(([path]) => [path, tokens(path).length > 0])).toEqual([
      ["1.tf", true],
      ["2.tf", true],
      ["3.tf", true],
      ["4.tf", true],
      ["5.tf", false],
      ["6.tf", true],
      ["7.tf", false],
    ])
  })

  it("counts a folded card for nothing: one opened past folded ones that would pass the total colours", async () => {
    const big = ["1.tf", "2.tf", "3.tf", "4.tf", "5.tf"]
    await shown({
      generated: {
        folder: FOLDER,
        // More than 25 files: every card starts folded.
        files: [
          ...big.map((path) => text(path, hclOf(MAX_CHARS))),
          text("6.tf", HCL),
          ...Array.from({ length: 20 }, (_, i) => text(`pad-${i}.txt`, "pad\n")),
        ],
      },
    })
    const open = async (path: string) => {
      const card = await screen.findByTestId(`code-file-${path}`)
      await userEvent.click(within(card).getByRole("button", { name: path }))
      await colours()
    }
    await open("6.tf")
    expect(tokens("6.tf").length).toBeGreaterThan(0)
    // Opened next, the last card at the limit colours too: both are within the total.
    await open("5.tf")
    expect(tokens("5.tf").length).toBeGreaterThan(0)
    expect(tokens("6.tf").length).toBeGreaterThan(0)
  })

  it("shows the largest file the engine gives as plain text", async () => {
    const big = HCL.repeat(Math.ceil(LIMITS.maxGeneratedFileBytes / HCL.length)).slice(
      0,
      LIMITS.maxGeneratedFileBytes,
    )
    await shown({ generated: { folder: FOLDER, files: [text("big.tf", big)] } })
    await screen.findByTestId("code-file-big.tf")
    await colours()
    expect(tokens("big.tf")).toEqual([])
    expect(screen.getByTestId("code-file-big.tf").querySelector(".files-text")?.textContent).toBe(
      big,
    )
  })

  it("draws each hidden character in a coloured text as a mark that says where it is in the file, and keeps the colours around it", async () => {
    await shown({
      generated: {
        folder: FOLDER,
        files: [text("hidden.tf", 'name =\u200B "a\u202Eb" # note\u200B\u200B\nnum = 3\u2066\n')],
      },
    })
    await screen.findByTestId("code-file-hidden.tf")
    await colours()
    const card = screen.getByTestId("code-file-hidden.tf")
    expect(card.querySelector('.files-text[data-colour="coloured"]')).not.toBeNull()
    const drawnMarks = Array.from(card.querySelectorAll("mark.next-run-invisible"))
    expect(drawnMarks.map((mark) => mark.textContent)).toEqual([
      "U+200B",
      "U+202E",
      "U+200B ×2",
      "U+2066",
    ])
    // Where a person finds each in the file, not in the token it sits in.
    expect(drawnMarks.map((mark) => mark.getAttribute("title"))).toEqual([
      "An invisible character, U+200B, at line 1, column 7",
      "An invisible character, U+202E, at line 1, column 11",
      "2 invisible characters, each U+200B, from line 1, column 21",
      "An invisible character, U+2066, at line 2, column 8",
    ])
    // The string and the comment stay coloured around their marks.
    expect(tokens("hidden.tf", "string").join("")).toBe('"ab"')
    expect(tokens("hidden.tf", "comment").join("")).toBe("# note")
    expect(tokens("hidden.tf", "number")).toEqual(["3"])
    expect(card.querySelector(".files-text")?.textContent).toBe(
      'name =U+200B "aU+202Eb" # noteU+200B ×2\nnum = 3U+2066\n',
    )
    expect(document.body.innerHTML).not.toMatch(/[\u200B\u202E\u2066]/u)
  })
})

describe("colouring a card off the window's thread", () => {
  /** The most characters a card colours, as the docs say. */
  const MAX_CHARS = 8192
  /** The most time a card's colours take before it shows plain, as the docs say. */
  const CARD_TIME = 1000
  /** How soon the window answers a click, at most. */
  const ANSWERS_IN = 100
  /** `size` characters of `line` on each line. */
  const linesOf = (line: string, size: number) =>
    `${line}\n`.repeat(Math.ceil(size / (line.length + 1))).slice(0, size)
  /**
   * Texts within a card's limits that Prism takes seconds on: its time on
   * them grows with about the cube of their length.
   */
  const SLOW: Record<string, string> = {
    "slow.md": linesOf("~*~", MAX_CHARS),
    "slow.sh": linesOf("'`", MAX_CHARS),
  }
  /** A Terragrunt unit's file. */
  const TERRAGRUNT = [
    'include "root" {',
    "  path = find_in_parent_folders()",
    "}",
    "",
    "terraform {",
    '  source = "git::git@github.com:acme/modules.git//vpc?ref=v1.2.0"',
    "}",
    "",
    "inputs = {",
    '  name    = "main"',
    '  cidr    = "10.0.0.0/16"',
    "  num_azs = 3",
    "}",
    "",
  ].join("\n")
  /** A module's main.tf. */
  const MAIN_TF = [
    'variable "name" {',
    "  type = string",
    "}",
    "",
    'resource "aws_vpc" "main" {',
    "  cidr_block           = var.cidr",
    "  enable_dns_hostnames = true",
    "  tags = {",
    "    Name = var.name",
    "  }",
    "}",
    "",
    'output "vpc_id" {',
    "  value = aws_vpc.main.id",
    "}",
    "",
  ].join("\n")
  /** Files as runbooks generate them, one in each language a card colours. */
  const REAL: Record<string, string> = {
    "live/terragrunt.hcl": TERRAGRUNT,
    "modules/vpc/main.tf": MAIN_TF,
    "k8s/deploy.yaml": [
      "apiVersion: apps/v1",
      "kind: Deployment",
      "metadata:",
      "  name: web",
      "  labels: { app: web }",
      "spec:",
      "  replicas: 2",
      "  template:",
      "    spec:",
      "      containers:",
      "        - name: web",
      '          image: "nginx:1.27"',
      "          ports:",
      "            - containerPort: 8080 # the app's",
      "",
    ].join("\n"),
    "package.json": `${JSON.stringify(
      {
        name: "web",
        version: "1.0.0",
        private: true,
        scripts: { build: "tsc -b", test: "bun test" },
        dependencies: { react: "^19.0.0" },
      },
      null,
      2,
    )}\n`,
    "scripts/deploy.sh": [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "",
      '# Deploys the stack named by $1, or "dev".',
      'stack="${1:-dev}"',
      'if [[ ! -d "stacks/$stack" ]]; then',
      '  echo "No stack $stack" >&2',
      "  exit 1",
      "fi",
      'cd "stacks/$stack" && terragrunt apply --non-interactive',
      "",
    ].join("\n"),
    "README.md": [
      "# Web",
      "",
      "The **web** service, as the [runbook](./runbook.mdx) set it up.",
      "",
      "- Build it: `bun run build`",
      "- Deploy it: `./scripts/deploy.sh prod`",
      "",
      "```bash",
      "bun install",
      "```",
      "",
    ].join("\n"),
    "src/index.ts": [
      'import { serve } from "bun"',
      "",
      "/** The port the service listens on. */",
      "const PORT = Number(process.env.PORT ?? 8080)",
      "",
      "export function handler(request: Request): Response {",
      "  const url = new URL(request.url)",
      "  return new Response(`Hello from ${url.pathname}`, { status: 200 })",
      "}",
      "",
      "serve({ port: PORT, fetch: handler })",
      "",
    ].join("\n"),
    "cmd/main.go": [
      "package main",
      "",
      "import (",
      '\t"fmt"',
      '\t"os"',
      ")",
      "",
      "// main greets whoever the first argument names.",
      "func main() {",
      '\tname := "world"',
      "\tif len(os.Args) > 1 {",
      "\t\tname = os.Args[1]",
      "\t}",
      '\tfmt.Printf("Hello, %s!\\n", name)',
      "}",
      "",
    ].join("\n"),
    "tools/report.py": [
      "import json",
      "import sys",
      "",
      "",
      "def main(path: str) -> int:",
      '    """Prints the stack outputs in a file."""',
      "    with open(path) as f:",
      "        outputs = json.load(f)",
      "    for name, value in sorted(outputs.items()):",
      '        print(f"{name}: {value}")',
      "    return 0",
      "",
      "",
      'if __name__ == "__main__":',
      "    sys.exit(main(sys.argv[1]))",
      "",
    ].join("\n"),
  }

  /** A file's card's text. */
  const shownText = (path: string) => {
    const found = screen.getByTestId(`code-file-${path}`).querySelector<HTMLElement>(".files-text")
    if (found === null) throw new Error(`no text in ${path}'s card`)
    return found
  }
  const tokenCount = (path: string) => shownText(path).querySelectorAll(".token").length

  /**
   * From now, the longest the window's thread goes without running a timer:
   * the most a click would wait for the window to answer.
   */
  const heartbeat = () => {
    let last = performance.now()
    let longest = 0
    const beat = setInterval(() => {
      const now = performance.now()
      longest = Math.max(longest, now - last)
      last = now
    }, 5)
    return {
      longest: () => Math.max(longest, performance.now() - last),
      stop: () => clearInterval(beat),
    }
  }

  /** A block writes `paths` into the generated folder, so the panel reads it again. */
  const wrote = (live: Awaited<ReturnType<typeof shown>>["live"], paths: ReadonlyArray<string>) =>
    act(() =>
      live.set({
        blocks: new Map([
          [
            "app",
            Schema.decodeUnknownSync(BlockView)({
              block: "app",
              tag: "Example",
              class: "task",
              status: { _tag: "Running" },
              actions: ["run"],
              outputs: {},
              files: paths.map((path) => ({ path: `${FOLDER}/${path}`, change: "created" })),
            }),
          ],
        ]),
      }),
    )

  for (const [path, body] of Object.entries(SLOW))
    it(`keeps the window answering while it colours ${path}, which Prism takes seconds on, and shows it plain past a card's time`, async () => {
      const generated = { folder: FOLDER, files: [text("first.tf", MAIN_TF)] }
      const { live } = await shown({ generated })
      await waitFor(() => expect(tokenCount("first.tf")).toBeGreaterThan(0))
      const beat = heartbeat()
      generated.files = [...generated.files, text(path, body), text("next.tf", TERRAGRUNT)]
      wrote(live, [path, "next.tf"])
      await screen.findByTestId(`code-file-${path}`)
      const shownAt = performance.now()
      try {
        // The card shows its text at once, plain, while its colours are found.
        expect(beat.longest()).toBeLessThan(ANSWERS_IN)
        expect(shownText(path).textContent).toBe(body)
        expect(shownText(path).dataset.colour).toBe("colouring")
        // A click on the tree is handled at once.
        const clicked = performance.now()
        await userEvent.click(screen.getByRole("treeitem", { name: "first.tf" }))
        expect(
          screen.getByRole("treeitem", { name: "first.tf" }).getAttribute("aria-selected"),
        ).toBe("true")
        expect(performance.now() - clicked).toBeLessThan(ANSWERS_IN)
        expect(shownText(path).dataset.colour).toBe("colouring")
        // Past a card's time, it stays plain, and the card after it colours.
        await waitFor(() => expect(shownText(path).dataset.colour).toBe("plain"), {
          timeout: 2 * CARD_TIME,
        })
        expect(performance.now() - shownAt).toBeGreaterThan(CARD_TIME - ANSWERS_IN)
        expect([tokenCount(path), shownText(path).textContent]).toEqual([0, body])
        await waitFor(() => expect(shownText("next.tf").dataset.colour).toBe("coloured"), {
          timeout: CARD_TIME,
        })
        expect(beat.longest()).toBeLessThan(ANSWERS_IN)
      } finally {
        beat.stop()
      }
    }, 10_000)

  it("shows a file written again as it is now, plain, until its new colours come", async () => {
    const generated = { folder: FOLDER, files: [text("main.tf", MAIN_TF)] }
    const { live } = await shown({ generated })
    await waitFor(() => expect(shownText("main.tf").dataset.colour).toBe("coloured"))
    // Each way the card shows the file from here: how it stands, and which text.
    const seen: string[] = []
    const card = screen.getByTestId("code-file-main.tf")
    const look = () => {
      const now = `${shownText("main.tf").dataset.colour}: ${shownText("main.tf").textContent === MAIN_TF ? "as it was" : "as it is"}`
      if (seen.at(-1) !== now) seen.push(now)
    }
    const watching = new MutationObserver(look)
    watching.observe(card, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    })
    generated.files = [text("main.tf", TERRAGRUNT)]
    wrote(live, ["main.tf"])
    await waitFor(() => expect(seen.at(-1)).toBe("coloured: as it is"))
    watching.disconnect()
    expect(seen).toEqual(["colouring: as it is", "coloured: as it is"])
    expect(shownText("main.tf").textContent).toBe(TERRAGRUNT)
    expect(shownText("main.tf").querySelector(".token")?.textContent).toBe('"root"')
  })

  it("asks for the cards of one read of the generated files as one page, which shares a page's time, and for a card of the next read as another", async () => {
    const asked: Array<{ readonly page: object; readonly text: string }> = []
    // A colourer that leaves every card plain, and notes what each asked.
    const colourer: Colourer = {
      colour: (page, body, _language, answer) => {
        asked.push({ page, text: body })
        queueMicrotask(() => answer(undefined))
        return () => {}
      },
    }
    const generated = {
      folder: FOLDER,
      files: [text("first.tf", MAIN_TF), text("second.hcl", TERRAGRUNT)],
    }
    const { live } = await shown({ generated, colourer })
    await waitFor(() => expect(asked.map((ask) => ask.text)).toEqual([MAIN_TF, TERRAGRUNT]))
    expect(asked[0]?.page).toBe(asked[1]?.page)
    // The second file is written again: only its card asks, over the next read.
    generated.files = [text("first.tf", MAIN_TF), text("second.hcl", MAIN_TF)]
    wrote(live, ["second.hcl"])
    await waitFor(() => expect(asked).toHaveLength(3))
    expect(asked[2]?.text).toBe(MAIN_TF)
    expect(asked[2]?.page).not.toBe(asked[0]?.page)
  })

  it("colours files as runbooks generate them, each within a card's time", async () => {
    const asked = performance.now()
    await shown({
      generated: {
        folder: FOLDER,
        files: Object.entries(REAL).map(([path, body]) => text(path, body)),
      },
    })
    for (const [path, body] of Object.entries(REAL)) {
      await waitFor(() => expect(tokenCount(path)).toBeGreaterThan(0), { timeout: CARD_TIME })
      expect(shownText(path).textContent).toBe(body)
    }
    // One after another, in a worker that starts for the first.
    expect(performance.now() - asked).toBeLessThan(CARD_TIME)
  })
})

describe("what a card says of a file", () => {
  it("counts lines as a text editor shows them", () => {
    expect([
      lineCount(""),
      lineCount("a"),
      lineCount("a\n"),
      lineCount("a\nb"),
      lineCount("a\n\n"),
    ]).toEqual([0, 1, 1, 2, 2])
  })

  it("writes a size in bytes, KB or MB", () => {
    expect([sizeText(512), sizeText(2048), sizeText(3 * 1024 * 1024)]).toEqual([
      "512 B",
      "2.0 KB",
      "3.0 MB",
    ])
  })
})

// A clone's folder is the runbook author's text: the window draws each
// character in it that a reader doesn't see as a mark, and a copy gives the
// path as it is.
describe("a folder the Files panel draws", () => {
  const ODD = "/work/s/in\u202Efra\u001B[31m\nx"
  const LAST = "in[U+202E]fra[U+001B][31m[U+000A]x"
  const MARKED = `/work/s/${LAST}`
  const DRAWN = "inU+202EfraU+001B[31mU+000Ax"
  /** The characters of `html` that the folder holds and a reader doesn't see. */
  const hiddenIn = (html: string | undefined) =>
    Array.from(html ?? "").filter((one) => "\u202E\u001B\n".includes(one))

  it("marks each hidden character in the generated files' folder, in its text, its hover and its copy button's name, and copies the path as it is", async () => {
    const written: string[] = []
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: (copied: string) => (written.push(copied), Promise.resolve()) },
    })
    const { split } = await shown({ generated: { folder: ODD, files: TEMPLATE } })
    await screen.findByText("3 files generated")
    const path = split.querySelector<HTMLElement>(".files-path")
    if (path === null) throw new Error("no folder")
    const name = path.querySelector("span[title]")
    expect([
      name?.getAttribute("title"),
      name?.textContent,
      name?.querySelectorAll("mark.next-run-invisible").length,
    ]).toEqual([MARKED, `session/${DRAWN}`, 3])
    const copy = within(path).getByRole("button", { name: `Copy full path: ${MARKED}` })
    expect(copy.getAttribute("title")).toBe(`Copy full path: ${MARKED}`)
    expect(hiddenIn(path.innerHTML)).toEqual([])
    await userEvent.click(copy)
    expect(written).toEqual([ODD])
    Reflect.deleteProperty(navigator, "clipboard")
  })

  it("marks them in a repository's name, folder and checked-out branch, in its header", async () => {
    await shown({
      generated: { folder: FOLDER, files: TEMPLATE },
      repositories: [{ block: "repo", folder: ODD }],
      changes: { folder: ODD, files: [], total: 0 },
      info: () => ({ folder: ODD, ref: "re\u202Elease", refType: "branch" }),
    })
    const section = await screen.findByTestId("filetree-repository")
    await waitFor(() => expect(section.querySelector(".files-checkout-ref")).not.toBeNull())
    const folder = section.querySelector(".files-path span[title]")
    expect([
      section.querySelector(".files-checkout-name")?.textContent,
      section.querySelector(".files-checkout-ref")?.textContent,
      folder?.textContent,
      folder?.getAttribute("title"),
    ]).toEqual([DRAWN, "reU+202Elease", `./${DRAWN}`, MARKED])
    expect(within(section).getByRole("button", { name: `Copy full path: ${MARKED}` })).toBeDefined()
    expect(hiddenIn(section.querySelector(".files-checkout")?.innerHTML)).toEqual([])
    expect(hiddenIn(section.querySelector(".files-path")?.innerHTML)).toEqual([])
  })

  // A name taken from an origin on a host is linked to its web page, and an origin written as `user@host:path` is not
  // percent-encoded, so its path holds the author's characters as they are.
  it("marks them in the name of a repository linked to its web page", async () => {
    await shown({
      generated: { folder: FOLDER, files: TEMPLATE },
      repositories: [{ block: "repo", folder: "/work/s/infra" }],
      changes: { folder: "/work/s/infra", files: [], total: 0 },
      info: () => ({
        folder: "/work/s/infra",
        ref: "main",
        refType: "branch",
        remoteUrl: "git@git.example.com:ac\u202Eme/in\u001B[31mfra.git",
      }),
    })
    const section = await screen.findByTestId("filetree-repository")
    await waitFor(() => expect(section.querySelector("a.files-checkout-name")).not.toBeNull())
    const link = section.querySelector("a.files-checkout-name")
    expect([link?.textContent, link?.querySelectorAll("mark.next-run-invisible").length]).toEqual([
      "acU+202Eme/inU+001B[31mfra",
      2,
    ])
    expect(hiddenIn(link?.textContent)).toEqual([])
    // The link's address holds none of them raw either: an origin written `user@host:path` is no URL a parser has encoded.
    expect(link?.getAttribute("href")).toBe("https://git.example.com/ac%E2%80%AEme/in%1B[31mfra")
  })

  it("marks them in the dropdown of a session's repositories", async () => {
    await shown({
      generated: { folder: FOLDER, files: TEMPLATE },
      repositories: [
        { block: "repo", folder: ODD },
        { block: "other", folder: "/work/s/other" },
      ],
      changes: { folder: ODD, files: [], total: 0 },
      info: (block) => ({
        folder: block === "repo" ? ODD : "/work/s/other",
        ref: "main",
        refType: "branch",
      }),
    })
    const choice = await screen.findByRole("combobox", { name: "Repository shown" })
    await waitFor(() =>
      expect(Array.from(choice.querySelectorAll("option"), (option) => option.textContent)).toEqual(
        [`${LAST} (main) in ./${LAST}`, "other (main) in ./other"],
      ),
    )
    expect(hiddenIn(choice.innerHTML)).toEqual([])
  })
})
