import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { markedOneLine, RepositoryChanges } from "@runbooks/core/protocol"
import { installDom } from "../testDom.ts"

// The window's modules load in a page, as in the app (testDom.ts).
const uninstall = installDom()
afterAll(uninstall)
const { ChangedFiles } = await import("./changedFiles.tsx")
const { proportionOf } = await import("./diffCard.tsx")
const { cleanup, render, screen, waitFor, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")

// A repository's Changed files view, from what the engine read, decoded as
// the window decodes main's answer.

afterEach(cleanup)

const FOLDER = "/work/3fa85f64/infra"
const changesOf = (files: ReadonlyArray<unknown>, total = files.length) =>
  Schema.decodeUnknownSync(RepositoryChanges)({ folder: FOLDER, files, total })

const context = (text: string) => ({ kind: "context", text })
const addition = (text: string) => ({ kind: "addition", text })
const deletion = (text: string) => ({ kind: "deletion", text })

/** The checkout the e2e spec edits: one file added, one modified, one deleted. */
const EDITED = [
  {
    path: "added.txt",
    change: "created",
    additions: 1,
    deletions: 0,
    diff: { _tag: "Lines", lines: [addition("new file")] },
  },
  {
    path: "main.tf",
    change: "modified",
    additions: 1,
    deletions: 1,
    diff: {
      _tag: "Lines",
      lines: [
        context('provider "aws" {'),
        deletion('  region = "us-east-1"'),
        addition('  region = "eu-west-1"'),
        context("}"),
      ],
    },
  },
  {
    path: "old.txt",
    change: "deleted",
    additions: 0,
    deletions: 1,
    diff: { _tag: "Lines", lines: [deletion("remove me")] },
  },
]

const card = (path: string) => screen.getByTestId(`diff-file-${path}`)
/** Each row of a card's diff: its cells' texts. */
const rows = (path: string) =>
  within(card(path))
    .queryAllByRole("row")
    .map((row) => Array.from(row.querySelectorAll("td"), (cell) => cell.textContent))
const items = () =>
  within(screen.getByRole("tree", { name: "Changed files" }))
    .queryAllByRole("treeitem")
    .map(
      (item) =>
        `${item.getAttribute("aria-label")}@${item.getAttribute("aria-level")}:${item.getAttribute("aria-description") ?? ""}`,
    )

describe("a repository's changed files", () => {
  it("counts the files and their lines, lists each in the tree, and shows each diff numbered", () => {
    render(<ChangedFiles changes={changesOf(EDITED)} />)
    expect(screen.getByText("3 changed files")).toBeDefined()
    expect(screen.getByText("+2")).toBeDefined()
    expect(screen.getByText("-2")).toBeDefined()
    expect(items()).toEqual(["added.txt@1:Added", "main.tf@1:Modified", "old.txt@1:Deleted"])
    expect(screen.getAllByTestId(/^diff-file-/).map((one) => one.dataset.testid)).toEqual([
      "diff-file-added.txt",
      "diff-file-main.tf",
      "diff-file-old.txt",
    ])
    // Each line numbered in the committed version and on disk, as it is in them.
    expect(rows("main.tf")).toEqual([
      ["1", "1", " ", 'provider "aws" {'],
      ["2", "", "-", '  region = "us-east-1"'],
      ["", "2", "+", '  region = "eu-west-1"'],
      ["3", "3", " ", "}"],
    ])
    expect(rows("added.txt")).toEqual([["", "1", "+", "new file"]])
    expect(rows("old.txt")).toEqual([["1", "", "-", "remove me"]])
    const header = within(card("main.tf")).getByRole("button", { name: /^main\.tf/ })
    expect(header.textContent).toBe("main.tf +1 -1")
    expect(header.getAttribute("aria-description")).toBe("Modified")
    expect(within(card("added.txt")).getByRole("button", { name: /^added/ }).textContent).toBe(
      "added.txt +1",
    )
  })

  it("folds a card by its header and opens it again, and a file picked in the tree opens its card", async () => {
    render(<ChangedFiles changes={changesOf(EDITED)} />)
    const header = within(card("main.tf")).getByRole("button", { name: /^main\.tf/ })
    expect(header.getAttribute("aria-expanded")).toBe("true")
    await userEvent.click(header)
    expect(header.getAttribute("aria-expanded")).toBe("false")
    expect(rows("main.tf")).toEqual([])
    expect(rows("old.txt")).toHaveLength(1)
    await userEvent.click(header)
    expect(rows("main.tf")).toHaveLength(4)

    await userEvent.click(header)
    const item = screen.getByRole("treeitem", { name: "main.tf" })
    await userEvent.click(item)
    expect(item.getAttribute("aria-selected")).toBe("true")
    expect(card("main.tf").dataset.selected).toBe("")
    expect(card("old.txt").dataset.selected).toBeUndefined()
    expect(rows("main.tf")).toHaveLength(4)

    // Enter picks a file too.
    const old = screen.getByRole("treeitem", { name: "old.txt" })
    old.focus()
    await userEvent.keyboard("{Enter}")
    expect(old.getAttribute("aria-selected")).toBe("true")
    expect(item.getAttribute("aria-selected")).toBe("false")
  })

  // An id is never drawn, but the guard reads each one, and a path may hold a tab or a line
  // break, which an id can't: the id is the path as one line, the invisible characters marked.
  it("gives a card the id of its file's path as one line with each hidden character marked, which its tree item scrolls to", async () => {
    const odd = "in\u202Efra\ty\nz.tf"
    render(
      <ChangedFiles
        changes={changesOf([
          {
            path: odd,
            change: "created",
            additions: 1,
            deletions: 0,
            diff: { _tag: "Lines", lines: [addition("new file")] },
          },
        ])}
      />,
    )
    const id = `diff-file-${markedOneLine(odd)}`
    expect(id).toBe("diff-file-in[U+202E]fra[U+0009]y[U+000A]z.tf")
    const found = document.getElementById(id)
    expect(found?.tagName).toBe("ARTICLE")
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

  it("folds each run of unchanged lines away from a change until expanded", async () => {
    const long = Array.from({ length: 12 }, (_, i) => context(`line ${i + 1}`))
    const lines = [...long.slice(0, 5), deletion("old"), addition("new"), ...long.slice(5)]
    render(
      <ChangedFiles
        changes={changesOf([
          {
            path: "long.txt",
            change: "modified",
            additions: 1,
            deletions: 1,
            diff: { _tag: "Lines", lines },
          },
        ])}
      />,
    )
    expect(rows("long.txt").map((cells) => cells.at(-1))).toEqual([
      "Expand 2 hidden lines",
      "line 3",
      "line 4",
      "line 5",
      "old",
      "new",
      "line 6",
      "line 7",
      "line 8",
      "Expand 4 hidden lines",
    ])
    await userEvent.click(screen.getByRole("button", { name: "Expand 4 hidden lines" }))
    expect(rows("long.txt").map((cells) => cells.at(-1))).toEqual([
      "Expand 2 hidden lines",
      "line 3",
      "line 4",
      "line 5",
      "old",
      "new",
      "line 6",
      "line 7",
      "line 8",
      "line 9",
      "line 10",
      "line 11",
      "line 12",
    ])
    // Numbered as in each version: one line deleted, one added before it.
    expect(rows("long.txt").at(-1)).toEqual(["13", "13", " ", "line 12"])
  })

  it("keeps every card open at 25 files", () => {
    const files = Array.from({ length: 25 }, (_, i) => ({
      path: `file-${String(i).padStart(2, "0")}.tf`,
      change: "created",
      additions: 1,
      deletions: 0,
      diff: { _tag: "Lines", lines: [addition(`file ${i}`)] },
    }))
    render(<ChangedFiles changes={changesOf(files)} />)
    // Counted, not compared: a failing compare of elements prints the whole page.
    expect(screen.queryAllByRole("row").length).toBe(25)
  })

  it("keeps folders open at first, and starts every card folded past 25 files", async () => {
    const files = Array.from({ length: 26 }, (_, i) => ({
      path: `modules/file-${String(i).padStart(2, "0")}.tf`,
      change: "created",
      additions: 1,
      deletions: 0,
      diff: { _tag: "Lines", lines: [addition(`file ${i}`)] },
    }))
    render(<ChangedFiles changes={changesOf(files)} />)
    expect(screen.getByText("+26")).toBeDefined()
    expect(screen.getByText("-0")).toBeDefined()
    expect(items().slice(0, 2)).toEqual(["modules@1:", "file-00.tf@2:Added"])
    // Counted, not compared: a failing compare of elements prints the whole page.
    expect(screen.queryAllByRole("row").length).toBe(0)
    await userEvent.click(screen.getByRole("treeitem", { name: "file-25.tf" }))
    expect(rows("modules/file-25.tf")).toEqual([["", "1", "+", "file 25"]])
    expect(screen.getAllByRole("row").length).toBe(1)
    const modules = screen.getByRole("treeitem", { name: "modules" })
    await userEvent.click(modules)
    expect(items()).toEqual(["modules@1:"])
    // Space opens it again.
    modules.focus()
    await userEvent.keyboard(" ")
    expect(items()).toHaveLength(27)
  })

  it("says why a file shows no diff, and that the repository has more changes than it lists", () => {
    const without = (path: string, diff: unknown) => ({
      path,
      change: "modified",
      additions: 0,
      deletions: 0,
      diff,
    })
    render(
      <ChangedFiles
        changes={changesOf(
          [
            without("a.png", { _tag: "Binary" }),
            without("b.bin", { _tag: "TooLarge" }),
            without("c.txt", { _tag: "Skipped" }),
            without("d.txt", { _tag: "Unreadable", reason: "It is no longer there." }),
            without("e.txt", { _tag: "Lines", lines: [] }),
          ],
          900,
        )}
      />,
    )
    expect(screen.getByText("5 changed files")).toBeDefined()
    expect(
      screen.getByText("The repository has 900 changed files: the panel lists the first 5."),
    ).toBeDefined()
    const said = (path: string) => card(path).querySelector(".files-note")?.textContent
    expect(said("a.png")).toBe("Binary file: its diff isn't shown.")
    expect(said("b.bin")).toBe(
      "A version of this file is larger than 512.0 KB, too large to diff inline.",
    )
    expect(said("c.txt")).toBe(
      "The panel shows at most 4.0 MB of diffs at once, so this file's isn't shown.",
    )
    expect(said("d.txt")).toBe("Can't show this file's diff: It is no longer there.")
    expect(said("e.txt")).toBe("The file has no lines.")
  })

  it("says so when nothing changed", () => {
    render(<ChangedFiles changes={changesOf([])} />)
    expect(
      screen.getByText("No changes detected. Files changed in the repository will appear here."),
    ).toBeDefined()
    expect(screen.queryByRole("tree")).toBeNull()
  })

  it("copies a file's path from its card", async () => {
    const copied: string[] = []
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: (text: string) => (copied.push(text), Promise.resolve()) },
    })
    try {
      render(<ChangedFiles changes={changesOf(EDITED)} />)
      await userEvent.click(within(card("main.tf")).getByRole("button", { name: "Copy file path" }))
      expect(copied).toEqual(["main.tf"])
      expect((await within(card("main.tf")).findByRole("status")).textContent).toBe("Copied")
      // As today's: the button's icon is a check mark for a moment, and no word shows.
      const icon = () =>
        within(card("main.tf"))
          .getByRole("button", { name: "Copy file path" })
          .querySelector("svg")
          ?.getAttribute("class")
      expect(icon()).toContain("lucide-check")
      expect(within(card("main.tf")).getByRole("status").classList.contains("sr-only")).toBe(true)
      await waitFor(() => expect(icon()).toContain("lucide-copy"), { timeout: 3_000 })
    } finally {
      Reflect.deleteProperty(navigator, "clipboard")
    }
  })
})

describe("the boxes of a file's added and deleted lines", () => {
  it("gives each kind its share of five, at least one box each, and grey for none", () => {
    const boxes = (additions: number, deletions: number) =>
      proportionOf(additions, deletions)
        .map((kind) => ({ addition: "+", deletion: "-", none: "." })[kind])
        .join("")
    expect(boxes(0, 0)).toBe(".....")
    expect(boxes(3, 0)).toBe("+++++")
    expect(boxes(0, 3)).toBe("-----")
    expect(boxes(1, 1)).toBe("+++--")
    expect(boxes(1, 99)).toBe("+----")
    expect(boxes(99, 1)).toBe("++++-")
    expect(boxes(1, 3)).toBe("+----")
  })
})
