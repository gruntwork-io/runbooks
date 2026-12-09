import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { Effect, Schema } from "effect"
import { renderToStaticMarkup } from "react-dom/server"
import {
  DocumentBlock,
  DocumentView,
  LIMITS,
  SessionSummary,
  Settings,
  TrustState,
} from "@runbooks/core/protocol"
import { type Following, FollowingContext } from "./following.ts"
import { makeLiveStore } from "./live.ts"
import { makeReloadingStore } from "./reload.ts"
import { NO_NEXT_FILES } from "./nextFiles.ts"
import { NO_SCRIPT_FILES } from "./scriptFiles.ts"
import { NO_SESSION_FOLDER } from "./sessionFolder.ts"
import { makeSettingsStore } from "./settings.ts"
import { makeTrustingStore, type Trusting } from "./trust.ts"
import { installDom } from "./testDom.ts"
import { makeNotKeptStore } from "./hidden.ts"

// The window's modules load in a page, as in the app: some of what they
// import decides as it loads whether there is one (testDom.ts).
const uninstall = installDom()
afterAll(uninstall)
const { Runbook } = await import("./runbook.tsx")
const { act, cleanup, render, screen, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
afterEach(cleanup)

// The trust prompt on the runbook page, over a document and trust state as
// the engine sends them, rendered to the markup the page would hold.

const RUNBOOK = "/work/demo/runbook.mdx"
const HASH = `sha256:${"0".repeat(64)}`
const SPAN = { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } }

const SETTINGS = {
  theme: "system",
  instructionMode: false,
  runbookWidth: null,
  askAboutGeneratedFiles: true,
  caBundleFile: null,
  proxy: null,
  agentAccess: false,
  confirmAgentRuns: true,
  hiddenInRunbooks: [],
}

const session = Schema.decodeUnknownSync(SessionSummary)({
  session: "s-1",
  name: "demo",
  path: RUNBOOK,
  blocks: 0,
  openedBy: "person",
})

const placed = (fields: Record<string, unknown>) =>
  Schema.decodeUnknownSync(DocumentBlock)({
    _tag: "Configured",
    index: 0,
    tag: "Example",
    block: "Example",
    class: "task",
    span: SPAN,
    step: true,
    effects: [],
    ...fields,
  })

const COMMAND = { tag: "Shell", id: "setup", title: "Set up", effects: ["process"] }
const SIGN_IN = {
  tag: "CloudAuth",
  id: "cloud",
  class: "credential",
  effects: ["network", "browser"],
}
const FORM = { tag: "Survey", id: "config", class: "form" }
const NOTE = { tag: "Note", class: "display", step: false }
const SHOWN_FILE = {
  tag: "Preview",
  class: "display",
  step: false,
  viewDataDoes: "render the file its template shows",
}
const GENERATE = {
  tag: "Generate",
  id: "config",
  effects: ["files"],
  viewDataDoes: "render the file its template shows",
}
/** A task one of whose question's choices pushes, beyond its block, as GitClone's Create default branch does. */
const SEEDED_CLONE = {
  tag: "Clone",
  id: "repo",
  effects: ["repository"],
  choiceEffects: [{ label: "Create default branch", effects: ["push"] }],
}
/** A form that reads view data, as DirPicker lists its folders. */
const PICKER = {
  tag: "Picker",
  id: "target",
  class: "form",
  viewDataDoes: "list the folders under its root folder",
}
const BROKEN = {
  _tag: "Misconfigured",
  tag: "Shell",
  id: "broken",
  errors: [
    {
      _tag: "ConfigError",
      code: "badProp",
      message: "`command` is not a string.",
      location: { file: RUNBOOK, span: SPAN },
    },
  ],
}

interface Shown {
  /** The session's trust as the engine sends it, but for its hash. */
  readonly trust?: { readonly trusted: boolean; readonly changed?: unknown }
  readonly instructionMode?: boolean
  readonly ended?: string
  readonly trusting?: Trusting
  /** The session is on a remote runbook's clone (`SessionSummary.remote`). */
  readonly remote?: boolean
}

/**
 * The page holding `blocks`, the window following a session it shows as
 * `shown` says, whose trust does `onTrust`.
 */
const pageOf = (
  blocks: ReadonlyArray<Record<string, unknown>>,
  shown: Shown = {},
  onTrust: (remember: boolean) => Effect.Effect<void> = () => Effect.void,
) => {
  const {
    trust = { trusted: false },
    instructionMode = false,
    ended,
    trusting = {},
    remote = false,
  } = shown
  const live = makeLiveStore()
  live.set({
    blocks: new Map(),
    trust: Schema.decodeUnknownSync(TrustState)({ ...trust, hash: HASH }),
    ...(ended === undefined ? {} : { ended }),
  })
  const store = makeTrustingStore()
  store.set(trusting)
  const following: Following = {
    live,
    settings: makeSettingsStore(
      Schema.decodeUnknownSync(Settings)({ ...SETTINGS, instructionMode }),
    ),
    trusting: store,
    reloading: makeReloadingStore(),
    scriptFiles: NO_SCRIPT_FILES,
    nextFiles: NO_NEXT_FILES,
    sessionFolder: NO_SESSION_FOLDER,
    act: () => Effect.succeed(undefined),
    enterOutput: () => Effect.succeed(undefined),
    markDone: () => Effect.succeed(undefined),
    enter: () => Effect.succeed({ said: undefined, sequence: undefined }),
    resolve: () => Effect.succeed(undefined),
    trust: onTrust,
    forgetTrust: () => Effect.void,
    reload: () => Effect.void,
    hide: () => Effect.void,
    notKept: makeNotKeptStore(),
    keepWidth: () => Effect.void,
    pickPath: () => Effect.succeed({ _tag: "Cancelled" }),
    previewMarkdown: () =>
      Effect.succeed({ _tag: "Failed", said: "Couldn't preview: No engine answers previews." }),
    lookup: () => Effect.succeed({ _tag: "Failed", said: "No engine answers lookups." }),
  }
  const document = Schema.decodeUnknownSync(DocumentView)({
    hash: HASH,
    tree: {
      type: "root",
      children: blocks.map((_, index) => ({ type: "block", index, children: [] })),
    },
    blocks: blocks.map((block, index) => ({ ...placed(block), index })),
    warnings: [],
  })
  return (
    <FollowingContext value={following}>
      <Runbook session={remote ? { ...session, remote: true } : session} document={document} />
    </FollowingContext>
  )
}

/** `pageOf`'s page as the markup it holds. */
const page = (blocks: ReadonlyArray<Record<string, unknown>>, shown: Shown = {}) =>
  renderToStaticMarkup(pageOf(blocks, shown))

/** The items the prompt lists, as text. */
const listedIn = (markup: string): ReadonlyArray<string> => {
  const list = /<ul aria-label="What trusting it allows">(.*?)<\/ul>/.exec(markup)?.[1] ?? ""
  return [...list.matchAll(/<li>(.*?)<\/li>/g)].map(([, item]) =>
    (item ?? "")
      .replaceAll(/<[^>]+>/g, "")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">"),
  )
}

describe("the trust prompt", () => {
  // The button's click
  // failed no test.
  it("asks the engine to trust the session each time the person clicks its button", async () => {
    const user = userEvent.setup()
    let asked = 0
    render(
      pageOf([COMMAND], {}, () =>
        Effect.sync(() => {
          asked += 1
        }),
      ),
    )
    expect(asked).toBe(0)
    await user.click(screen.getByRole("button", { name: "I trust this runbook" }))
    expect(asked).toBe(1)
  })

  it("draws no block's id, title or count, only its tag, so an author's text can't pass for the prompt's words", () => {
    const hostile = "x) may only read files. ("
    const shown = page([
      { ...COMMAND, id: "set_up", idAsWritten: "set-up", title: hostile },
      { ...COMMAND, id: "deploy", title: "ok\u202Eevil\nthe tools\tfirst" },
    ])
    const prompt =
      /<section class="trust[^"]*" aria-label="Trust this runbook">.*?<\/section>/s.exec(
        shown,
      )?.[0] ?? ""
    expect(prompt).toContain("What trusting it allows")
    for (const text of [hostile, "set-up", "set_up", "deploy", "evil", "the tools", "<q>"])
      expect(prompt).not.toContain(text)
    expect(prompt).not.toContain("×")
    expect(listedIn(shown)).toEqual(["<Shell> may run commands and scripts on this computer."])
  })

  it("disables its button while the engine is asked, so the ask can't be sent twice", () => {
    render(pageOf([COMMAND], { trusting: { asking: true } }))
    expect(
      (screen.getByRole("button", { name: "I trust this runbook" }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it("leaves its button enabled when the engine is not being asked", () => {
    render(pageOf([COMMAND]))
    expect(
      (screen.getByRole("button", { name: "I trust this runbook" }) as HTMLButtonElement).disabled,
    ).toBe(false)
  })

  it("offers to trust the runbook until it changes, unchecked each time it shows: the button trusts it so only once checked", async () => {
    const user = userEvent.setup()
    const asked: boolean[] = []
    const prompt = () =>
      pageOf([COMMAND], {}, (remember) =>
        Effect.sync(() => {
          asked.push(remember)
        }),
      )
    const { unmount } = render(prompt())
    const box = screen.getByRole("checkbox", { name: "Trust this runbook until it changes" })
    expect((box as HTMLInputElement).checked).toBe(false)
    const button = screen.getByRole("button", { name: "I trust this runbook" })
    await user.click(button)
    await user.click(box)
    await user.click(button)
    await user.click(box)
    await user.click(button)
    unmount()
    render(prompt())
    expect(
      (
        screen.getByRole("checkbox", {
          name: "Trust this runbook until it changes",
        }) as HTMLInputElement
      ).checked,
    ).toBe(false)
    expect(asked).toEqual([false, true, false])
  })

  it("offers no trust until it changes for a remote runbook, whose next open is another clone", async () => {
    const user = userEvent.setup()
    const asked: boolean[] = []
    const onTrust = (remember: boolean) =>
      Effect.sync(() => {
        asked.push(remember)
      })
    render(pageOf([COMMAND], { remote: true }, onTrust))
    expect(screen.queryByRole("checkbox")).toBeNull()
    await user.click(screen.getByRole("button", { name: "I trust this runbook" }))
    expect(asked).toEqual([false])
    cleanup()

    // Checked on a runbook on the disk, the box asks nothing once the page shows a remote one.
    const { rerender } = render(pageOf([COMMAND], {}, onTrust))
    await user.click(screen.getByRole("checkbox", { name: "Trust this runbook until it changes" }))
    rerender(pageOf([COMMAND], { remote: true }, onTrust))
    await user.click(screen.getByRole("button", { name: "I trust this runbook" }))
    expect(asked).toEqual([false, false])
  })

  it("names each file that changed since the person trusted the runbook until it changed, the runbook first, and counts the rest", () => {
    const shown = page([COMMAND], {
      trust: {
        trusted: false,
        changed: {
          _tag: "Named",
          files: [
            { path: "runbook.mdx", change: "changed" },
            { path: "scripts/deploy.sh", change: "changed" },
            { path: "new.sh", change: "added" },
            { path: "old.sh", change: "removed" },
          ],
          more: 2,
        },
      },
    })
    expect(shown).toContain("You chose to trust this runbook until it changed, and it has:")
    const list =
      /<ul aria-label="What changed since you trusted it"[^>]*>(.*?)<\/ul>/.exec(shown)?.[1] ?? ""
    expect(
      [...list.matchAll(/<li>(.*?)<\/li>/g)].map(([, item]) =>
        (item ?? "").replaceAll(/<[^>]+>/g, ""),
      ),
    ).toEqual([
      "runbook.mdx changed",
      "scripts/deploy.sh changed",
      "new.sh added",
      "old.sh removed",
      "and 2 more files",
    ])
    // Still the prompt it was: what trusting it allows, and its button.
    expect(listedIn(shown)).toEqual(["<Shell> may run commands and scripts on this computer."])
  })

  it(`draws each path the engine names as it names it, marks and all, and takes none longer than ${LIMITS.maxTrustChangePathChars} characters`, () => {
    const max = LIMITS.maxTrustChangePathChars
    const cut = `${"x".repeat(max - 1)}…`
    const changedOf = (paths: ReadonlyArray<string>) => ({
      trust: {
        trusted: false,
        changed: {
          _tag: "Named",
          files: paths.map((path) => ({ path, change: "changed" })),
          more: 0,
        },
      },
    })
    render(pageOf([COMMAND], changedOf(["deploy[U+202E]fdp.sh", "a[U+200B]b.sh", cut])))
    expect(
      screen
        .getAllByRole("listitem")
        .filter((item) => item.closest('[aria-label="What changed since you trusted it"]'))
        .map((item) => item.textContent),
    ).toEqual(["deploy[U+202E]fdp.sh changed", "a[U+200B]b.sh changed", `${cut} changed`])
    // The window takes the trust as the engine's client decodes it.
    expect(() => pageOf([COMMAND], changedOf(["x".repeat(max + 1)]))).toThrow()
  })

  it("lists two paths the engine cut alike as two rows, each its own", () => {
    const cut = `${"x".repeat(LIMITS.maxTrustChangePathChars - 1)}…`
    const errors: unknown[] = []
    const error = console.error
    console.error = (...args: unknown[]) => errors.push(args)
    try {
      render(
        pageOf([COMMAND], {
          trust: {
            trusted: false,
            changed: {
              _tag: "Named",
              files: [
                { path: cut, change: "removed" },
                { path: cut, change: "removed" },
              ],
              more: 0,
            },
          },
        }),
      )
    } finally {
      console.error = error
    }
    expect(
      within(screen.getByRole("list", { name: "What changed since you trusted it" }))
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual([`${cut} removed`, `${cut} removed`])
    // React says nothing of two rows with one key.
    expect(errors).toEqual([])
  })

  it("says the runbook changed since, when it can't name a file, and says nothing of it for a runbook never trusted so", () => {
    expect(page([COMMAND], { trust: { trusted: false, changed: { _tag: "Unnamed" } } })).toContain(
      "You chose to trust this runbook until it changed, and it has. Runbooks can&#x27;t say which of its files changed.",
    )
    expect(page([COMMAND])).not.toContain("You chose to trust this runbook")
  })

  it.each([
    [0, []],
    [1, ["and 1 more file"]],
    [2, ["and 2 more files"]],
  ] as const)("after the files it names, counts %i more as it says it", (more, counted) => {
    render(
      pageOf([COMMAND], {
        trust: {
          trusted: false,
          changed: { _tag: "Named", files: [{ path: "deploy.sh", change: "changed" }], more },
        },
      }),
    )
    expect(
      within(screen.getByRole("list", { name: "What changed since you trusted it" }))
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["deploy.sh changed", ...counted])
  })

  describe("the list of changed files as a tab stop", () => {
    const CHANGED = '[aria-label="What changed since you trusted it"]'
    // The box stops at 12rem, as the stylesheet draws it.
    const BOX = 192
    // jsdom lays nothing out: each row of the list is `rowHeight` tall, the box stops at 12rem, and
    // the boxes a ResizeObserver watches say so when `resize` is called, as a window's resize would.
    let rowHeight = 20
    // What the rows' content is taller than their sum by, as a path's chip is taller than its line.
    let taller = 0
    let observed: Array<() => void> = []
    const resize = () => act(() => observed.forEach((callback) => callback()))
    const rowsOf = (list: HTMLElement) => list.children.length * rowHeight
    let restore = () => {}
    beforeEach(() => {
      rowHeight = 20
      taller = 0
      observed = []
      const proto = HTMLElement.prototype
      Object.defineProperty(proto, "scrollHeight", {
        configurable: true,
        get(this: HTMLElement) {
          return this.matches(CHANGED) ? rowsOf(this) + taller : 0
        },
      })
      Object.defineProperty(proto, "clientHeight", {
        configurable: true,
        get(this: HTMLElement) {
          return this.matches(CHANGED) ? Math.min(rowsOf(this) + taller, BOX) : 0
        },
      })
      const before = Reflect.get(globalThis, "ResizeObserver")
      class Observer {
        private readonly callback: () => void
        constructor(callback: () => void) {
          this.callback = callback
        }
        observe() {
          observed.push(this.callback)
        }
        unobserve() {}
        disconnect() {
          observed = observed.filter((callback) => callback !== this.callback)
        }
      }
      Reflect.set(globalThis, "ResizeObserver", Observer)
      restore = () => {
        Reflect.deleteProperty(proto, "scrollHeight")
        Reflect.deleteProperty(proto, "clientHeight")
        Reflect.set(globalThis, "ResizeObserver", before)
      }
    })
    afterEach(() => restore())

    const changedOf = (count: number, more = 0) => ({
      trust: {
        trusted: false,
        changed: {
          _tag: "Named",
          files: Array.from({ length: count }, (_, n) => ({
            path: `file${n}.sh`,
            change: "changed",
          })),
          more,
        },
      },
    })
    const listOf = () => screen.getByRole("list", { name: "What changed since you trusted it" })

    it("stops its box at 12rem and scrolls inside it, as the box these tests lay out does", () => {
      const rule = /\.markdown-body \.trust \.trust-since ul \{\s*@apply ([^;]+);/.exec(
        readFileSync(new URL("./app.css", import.meta.url), "utf8"),
      )?.[1]
      expect(rule?.split(" ")).toEqual(expect.arrayContaining(["max-h-48", "overflow-y-auto"]))
    })

    it("is none for a list that fits its box, which has nothing to scroll", () => {
      for (const count of [1, 3, 9]) {
        render(pageOf([COMMAND], changedOf(count)))
        expect(listOf().hasAttribute("tabindex")).toBe(false)
        cleanup()
      }
    })

    it("is one for a list that scrolls, so a keyboard can scroll it", () => {
      // The 10th row is the first past the box.
      for (const [count, more] of [
        [10, 0],
        [20, 7],
      ] as const) {
        render(pageOf([COMMAND], changedOf(count, more)))
        expect(listOf().getAttribute("tabindex")).toBe("0")
        cleanup()
      }
    })

    // Chromium shows a box's scrollbar exactly when its scrollHeight, rounded to a pixel, is more than
    // its clientHeight: a content as tall as the box scrolls nothing. A tab stop on a list that fits
    // would be one for every list but a long one.
    it("is none for a list as tall as its box, and one for a list a pixel taller", () => {
      rowHeight = 24
      render(pageOf([COMMAND], changedOf(8)))
      expect(listOf().hasAttribute("tabindex")).toBe(false)
      cleanup()
      taller = 1
      render(pageOf([COMMAND], changedOf(8)))
      expect(listOf().getAttribute("tabindex")).toBe("0")
    })

    it("follows the window: one once its width wraps the paths past the box, none when they fit again", () => {
      render(pageOf([COMMAND], changedOf(5)))
      expect(listOf().hasAttribute("tabindex")).toBe(false)
      // Narrower, each path takes 3 lines.
      rowHeight = 60
      resize()
      expect(listOf().getAttribute("tabindex")).toBe("0")
      rowHeight = 20
      resize()
      expect(listOf().hasAttribute("tabindex")).toBe(false)
    })

    it("follows the list as it changes: one when it grows past its box, none when it shrinks back", () => {
      const { rerender } = render(pageOf([COMMAND], changedOf(2)))
      expect(listOf().hasAttribute("tabindex")).toBe(false)
      rerender(pageOf([COMMAND], changedOf(20, 7)))
      expect(listOf().getAttribute("tabindex")).toBe("0")
      rerender(pageOf([COMMAND], changedOf(2)))
      expect(listOf().hasAttribute("tabindex")).toBe(false)
    })
  })

  it("says what changed since in a status region", () => {
    const named = {
      _tag: "Named",
      files: [{ path: "deploy.sh", change: "changed" }],
      more: 0,
    }
    render(pageOf([COMMAND], { trust: { trusted: false, changed: named } }))
    expect(screen.getByRole("status").textContent).toBe(
      "You chose to trust this runbook until it changed, and it has:deploy.sh changed",
    )
    cleanup()
    render(pageOf([COMMAND], { trust: { trusted: false, changed: { _tag: "Unnamed" } } }))
    expect(screen.getByRole("status").textContent).toBe(
      "You chose to trust this runbook until it changed, and it has. Runbooks can't say which of its files changed.",
    )
  })

  it("lists what the blocks that declare an effect may do, each effect in plain words, while the session is untrusted", () => {
    const shown = page([NOTE, COMMAND, FORM, SIGN_IN, BROKEN])
    expect(shown).toContain('aria-label="Trust this runbook"')
    expect(shown).toContain("Make sure you trust this runbook")
    expect(shown).toContain("Until you trust this one, nothing in it runs.")
    expect(listedIn(shown)).toEqual([
      "<Shell> may run commands and scripts on this computer.",
      "<CloudAuth> may connect over the network and open your web browser.",
    ])
    expect(shown).toContain('<button type="button">I trust this runbook</button>')
  })

  it("lists each tag once, however many blocks of it the runbook holds, with no count", () => {
    const shown = page([COMMAND, { ...COMMAND, id: "deploy" }, NOTE, { ...COMMAND, id: "check" }])
    expect(listedIn(shown)).toEqual(["<Shell> may run commands and scripts on this computer."])
  })

  it("gives two tags that may do the same things one row, naming both", () => {
    const shown = page([COMMAND, { tag: "Probe", id: "probe", effects: ["process"] }])
    expect(listedIn(shown)).toEqual([
      "<Shell> <Probe> may run commands and scripts on this computer.",
    ])
  })

  it("gives two tags one row when they list the same things in another order, and words them in the order the effects are defined", () => {
    const shown = page([
      { tag: "Fetch", id: "fetch", effects: ["network", "process"] },
      { tag: "Pull", id: "pull", effects: ["process", "network"] },
    ])
    expect(listedIn(shown)).toEqual([
      "<Fetch> <Pull> may run commands and scripts on this computer and connect over the network.",
    ])
  })

  it("orders the rows, and the tags in a row, by where each tag first appears", () => {
    const shown = page([
      SIGN_IN,
      COMMAND,
      { tag: "Login", id: "login", class: "credential", effects: ["browser", "network"] },
      PICKER,
      { tag: "Probe", id: "probe", effects: ["process"] },
      { ...SIGN_IN, id: "other" },
    ])
    expect(listedIn(shown)).toEqual([
      "<CloudAuth> <Login> may connect over the network and open your web browser.",
      "<Shell> <Probe> may run commands and scripts on this computer.",
      "<Picker> may list the folders under its root folder.",
    ])
  })

  // Each tag's first block may do something its last may not, so a set that only its last block gave would miss it.
  it("gives a tag whose blocks differ what any of them may do, each thing once, in that set's row and no other", () => {
    const shown = page([
      {
        tag: "Preview",
        id: "written",
        effects: ["files"],
        viewDataDoes: "render the file its template shows",
      },
      { tag: "Shell", id: "b", effects: ["process"] },
      { ...GENERATE, id: "generated" },
      {
        tag: "Preview",
        class: "display",
        step: false,
        viewDataDoes: "render the file its template shows",
      },
      { tag: "Shell", id: "a", effects: ["network"] },
      { tag: "Shell", id: "quiet", class: "form" },
    ])
    expect(listedIn(shown)).toEqual([
      "<Preview> <Generate> may create and change files and render the file its template shows.",
      "<Shell> may run commands and scripts on this computer and connect over the network.",
    ])
  })

  it("places a tag by its first block in the runbook, though that block may do nothing or is misconfigured", () => {
    const quiet = { tag: "Shell", id: "quiet", class: "form" }
    expect(listedIn(page([quiet, SIGN_IN, COMMAND]))).toEqual([
      "<Shell> may run commands and scripts on this computer.",
      "<CloudAuth> may connect over the network and open your web browser.",
    ])
    expect(listedIn(page([BROKEN, SIGN_IN, COMMAND]))).toEqual([
      "<Shell> may run commands and scripts on this computer.",
      "<CloudAuth> may connect over the network and open your web browser.",
    ])
  })

  it("gives two tags one row when their blocks read the same things in another order, the reads sorted", () => {
    const reads = (tag: string, first: string, second: string) =>
      [first, second].map((viewDataDoes) => ({ tag, class: "display", step: false, viewDataDoes }))
    const renders = "render the file its template shows"
    const list = "list the folders under its root folder"
    expect(
      listedIn(page([...reads("Preview", renders, list), ...reads("Browse", list, renders)])),
    ).toEqual([
      "<Preview> <Browse> may list the folders under its root folder and render the file its template shows.",
    ])
  })

  it("puts every effect a block may declare in words", () => {
    const shown = page([
      {
        tag: "Shell",
        id: "setup",
        effects: ["process", "files", "repository", "network", "push", "browser"],
      },
    ])
    expect(listedIn(shown)).toEqual([
      "<Shell> may run commands and scripts on this computer, create and change files, clone and change git repositories, connect over the network, push changes to remote repositories and open your web browser.",
    ])
  })

  it("says no block declares an effect, when none does, and still offers trust for the forms", () => {
    const shown = page([FORM])
    expect(shown).toContain(
      "No block in it declares that it does anything to this computer or over the network.",
    )
    expect(shown).not.toContain("What trusting it allows")
    expect(shown).toContain(">I trust this runbook</button>")
  })

  // A runbook whose only lifecycle blocks are sign-ins could otherwise never be trusted, and they would wait forever.
  it.each([
    ["task", COMMAND, ["<Shell> may run commands and scripts on this computer."]],
    ["form", FORM, []],
    [
      "credential",
      SIGN_IN,
      ["<CloudAuth> may connect over the network and open your web browser."],
    ],
  ] as const)(
    "is shown when the only block that waits for trust is a %s block",
    (_, block, listed) => {
      const shown = page([NOTE, block])
      expect(shown).toContain('aria-label="Trust this runbook"')
      expect(listedIn(shown)).toEqual(listed)
    },
  )

  // The engine reads view data only once trusted: without the prompt, a display's would never show.
  it("is shown when the only block that waits for trust is a display block that reads view data, and says what its read does", () => {
    const shown = page([NOTE, SHOWN_FILE])
    expect(shown).toContain('aria-label="Trust this runbook"')
    expect(shown).toContain(
      "No block in it declares that it does anything to this computer or over the network. Once you do:",
    )
    expect(listedIn(shown)).toEqual(["<Preview> may render the file its template shows."])
  })

  it("says what a block's read of view data does, after what its effects allow: a task's, or a form's with no effect", () => {
    expect(listedIn(page([COMMAND, GENERATE, PICKER]))).toEqual([
      "<Shell> may run commands and scripts on this computer.",
      "<Generate> may create and change files and render the file its template shows.",
      "<Picker> may list the folders under its root folder.",
    ])
  })

  it("says what a choice of a task's question does beyond its block, naming the choice, after what the block's effects allow", () => {
    expect(listedIn(page([COMMAND, SEEDED_CLONE]))).toEqual([
      "<Shell> may run commands and scripts on this computer.",
      "<Clone> may clone and change git repositories and push changes to remote repositories if you choose Create default branch.",
    ])
    // A block whose only effect is its choice's waits for trust, and the prompt says so.
    const onlyChoice = page([NOTE, { ...SEEDED_CLONE, effects: [] }])
    expect(listedIn(onlyChoice)).toEqual([
      "<Clone> may push changes to remote repositories if you choose Create default branch.",
    ])
    // It declares what its choice does, so the prompt never says no block declares anything.
    expect(onlyChoice).toContain("Until you trust this one, nothing in it runs. Once you do:")
    expect(onlyChoice).not.toContain("No block in it declares")
  })

  it("sits above the runbook's box, so nothing the author styles covers it", () => {
    const shown = page([COMMAND])
    const prompt = shown.indexOf('aria-label="Trust this runbook"')
    expect(prompt).toBeGreaterThan(-1)
    expect(prompt).toBeLessThan(shown.indexOf('class="runbook-body"'))
  })

  it.each([
    ["the session is trusted", [COMMAND], { trust: { trusted: true } }],
    ["instruction mode is on, where nothing runs", [COMMAND], { instructionMode: true }],
    [
      "the window stopped following the session",
      [COMMAND],
      { ended: "This runbook's session closed, so the window shows it as it was left." },
    ],
    ["no block waits for trust", [NOTE, BROKEN], {}],
  ] as const)("is not shown when %s", (_, blocks, shown) => {
    expect(page(blocks, shown)).not.toContain("Trust this runbook")
  })

  it("is not shown before the window has read the session's trust", () => {
    const shown = renderToStaticMarkup(
      <Runbook
        session={session}
        document={Schema.decodeUnknownSync(DocumentView)({
          hash: HASH,
          tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
          blocks: [placed(COMMAND)],
          warnings: [],
        })}
      />,
    )
    expect(shown).not.toContain("Trust this runbook")
  })

  it("says the runbook changed, and lists what it holds now in place of the page's blocks", () => {
    const shown = page([COMMAND], {
      trusting: {
        changed: {
          shown: Schema.decodeSync(DocumentView.fields.hash)(HASH),
          hash: Schema.decodeSync(DocumentView.fields.hash)(`sha256:${"2".repeat(64)}`),
          blocks: [placed({ tag: "Upload", id: "upload", effects: ["push"] })],
        },
      },
    })
    expect(shown).toContain(
      "This runbook changed since the window showed it, so nothing was trusted. This is what it holds now.",
    )
    expect(listedIn(shown)).toEqual(["<Upload> may push changes to remote repositories."])
  })

  it("lists the page's blocks, and says nothing changed, once the page draws another runbook than the one it asked over", () => {
    const shown = page([COMMAND], {
      trusting: {
        changed: {
          shown: Schema.decodeSync(DocumentView.fields.hash)(`sha256:${"1".repeat(64)}`),
          hash: Schema.decodeSync(DocumentView.fields.hash)(`sha256:${"2".repeat(64)}`),
          blocks: [placed({ tag: "Upload", id: "upload", effects: ["push"] })],
        },
      },
    })
    expect(shown).not.toContain("This runbook changed since the window showed it")
    expect(listedIn(shown)).toEqual(["<Shell> may run commands and scripts on this computer."])
  })

  it("says why nothing was trusted when the ask failed", () => {
    const line =
      "The engine did not answer, so nothing was trusted: The engine bridge refused the message."
    expect(page([COMMAND], { trusting: { failed: line } })).toContain(
      `<p class="trust-failed">${line}</p>`,
    )
  })
})
