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
import { NOTHING_PRESSED } from "./pressed.ts"
import { makeSettingsStore } from "./settings.ts"
import { makeTrustingStore, type Trusting } from "./trust.ts"
import { installDom } from "./testDom.ts"
import { unstyled } from "./test-utils/parts.ts"
import { SETTINGS } from "./test-utils/settings.ts"
import { makeNotKeptStore } from "./hidden.ts"

const uninstall = installDom()
afterAll(uninstall)
const { Runbook } = await import("./runbook.tsx")
const { act, cleanup, fireEvent, render, screen, within } = await import("@testing-library/react")
const { RunbookFileContext } = await import("./runbookFile.ts")
const { userEvent } = await import("@testing-library/user-event")
afterEach(cleanup)

const RUNBOOK = "/work/demo/runbook.mdx"
const UNTIL = "Trust this runbook until it changes, in all its sessions, new ones too."
const HASH = `sha256:${"0".repeat(64)}`
const SPAN = { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } }

const session = Schema.decodeUnknownSync(SessionSummary)({
  session: "00000000-0000-7000-8000-000000000001",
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
  viewDataDoes: "fill in a template from the runbook and show the result",
}
const GENERATE = {
  tag: "Generate",
  id: "config",
  effects: ["files"],
  viewDataDoes: "fill in a template from the runbook and show the result",
}
const SEEDED_CLONE = {
  tag: "Clone",
  id: "repo",
  effects: ["repository"],
  choiceEffects: [{ label: "Create default branch", effects: ["push"] }],
}
const PICKER = {
  tag: "Picker",
  id: "target",
  class: "form",
  viewDataDoes: "list folders in the runbook's folder, or in a repository it uses",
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
  readonly trust?: { readonly trusted: boolean; readonly changed?: unknown }
  readonly instructionMode?: boolean
  readonly ended?: string
  readonly trusting?: Trusting
  readonly remote?: boolean
  /** The indexes of the blocks the window hides. */
  readonly hidden?: ReadonlyArray<number>
}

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
    hidden,
  } = shown
  const live = makeLiveStore()
  live.set({
    blocks: new Map(),
    ...(hidden === undefined
      ? {}
      : { shown: new Map(hidden.map((index) => [index, { index, hidden: true }])) }),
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
    pressed: NOTHING_PRESSED,
    act: () => Effect.succeed(undefined),
    enterOutput: () => Effect.succeed(undefined),
    markDone: () => Effect.succeed(undefined),
    tick: () => Effect.void,
    enter: () => Effect.succeed({ said: undefined, sequence: undefined }),
    resolve: () => Effect.succeed(undefined),
    trust: onTrust,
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
    suggest: () => Effect.succeed({ _tag: "NotOffered" }),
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

const page = (blocks: ReadonlyArray<Record<string, unknown>>, shown: Shown = {}) =>
  renderToStaticMarkup(pageOf(blocks, shown))

const listedIn = (markup: string): ReadonlyArray<string> => {
  const list = /<ul aria-label="What trusting it allows">(.*?)<\/ul>/.exec(markup)?.[1] ?? ""
  return [...list.matchAll(/<li>(.*?)<\/li>/g)].map(([, item]) =>
    (item ?? "").replaceAll(/<!--.*?-->|<[^>]+>/g, "").replaceAll("&#x27;", "'"),
  )
}

const noticeIn = (markup: string): string => {
  const box = document.createElement("div")
  box.innerHTML = markup
  return box.querySelector('[aria-label="Trust this runbook"]')?.textContent ?? ""
}

const NEW_TEXT: Trusting = {
  changed: {
    shown: Schema.decodeSync(DocumentView.fields.hash)(HASH),
    hash: Schema.decodeSync(DocumentView.fields.hash)(`sha256:${"2".repeat(64)}`),
    blocks: [placed(COMMAND)],
  },
}

const FINDS = "look for sign-ins already on this computer, and use them"
const COMMANDS = "run commands and scripts on this computer"
const FILES = "create and change files"
const NETWORK = "connect over the network"
const PUSH = "push changes to remote repositories"
const BROWSER = "open your web browser"
const LISTS = "list folders in the runbook's folder, or in a repository it uses"
const FILLS = "fill in a template from the runbook and show the result"
const NOTHING = "None of its steps says that it changes this computer or uses the network."

describe("the trust prompt", () => {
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

  it("draws no block's id, title or tag, so an author's text can't pass for the prompt's words", () => {
    const hostile = "x) may only read files. ("
    const shown = page([
      { ...COMMAND, id: "set_up", idAsWritten: "set-up", title: hostile },
      { ...COMMAND, id: "deploy", title: "ok\u202Eevil\nthe tools\tfirst" },
    ])
    const prompt =
      /<section [^>]*aria-label="Trust this runbook">.*?<\/section>/s.exec(shown)?.[0] ?? ""
    expect(prompt).toContain("What trusting it allows")
    for (const text of [hostile, "set-up", "set_up", "deploy", "evil", "the tools", "<q>", "Shell"])
      expect(prompt).not.toContain(text)
    expect(prompt).not.toContain("×")
    expect(listedIn(shown)).toEqual(["run commands and scripts on this computer (2 steps)"])
  })

  it("never disables its button, which would lose the focus, and asks nothing on a press while the engine is asked", async () => {
    const user = userEvent.setup()
    let asked = 0
    render(
      pageOf([COMMAND], { trusting: { asking: true } }, () =>
        Effect.sync(() => {
          asked += 1
        }),
      ),
    )
    const button = screen.getByRole("button", { name: "I trust this runbook" }) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    await user.click(button)
    expect(asked).toBe(0)
    expect(globalThis.document.activeElement).toBe(button)
  })

  it("asks once for a double click", async () => {
    const user = userEvent.setup()
    let asked = 0
    render(
      pageOf([COMMAND], {}, () =>
        Effect.sync(() => {
          asked += 1
        }),
      ),
    )
    await user.dblClick(screen.getByRole("button", { name: "I trust this runbook" }))
    expect(asked).toBe(1)
  })

  it("trusts no changed runbook for an Enter that is held since before the engine said it changed", async () => {
    const user = userEvent.setup()
    let asked = 0
    const asking = () =>
      Effect.sync(() => {
        asked += 1
      })
    const { rerender } = render(pageOf([COMMAND], { trusting: { asking: true } }, asking))
    const button = screen.getByRole("button", { name: "I trust this runbook" })
    button.focus()
    await user.keyboard("{Enter>}")
    rerender(pageOf([COMMAND], { trusting: NEW_TEXT }, asking))
    expect(fireEvent.keyDown(button, { key: "Enter", repeat: true })).toBe(false)
    expect(asked).toBe(0)
    await user.keyboard("{/Enter}{Enter}")
    expect(asked).toBe(1)
  })

  it.each([
    ["trusting failed", { failed: "Nothing was trusted." }],
    ["the runbook changed", NEW_TEXT],
  ])("leaves the focus on its button when %s", (_case, trusting) => {
    const { rerender } = render(pageOf([COMMAND]))
    const button = screen.getByRole("button", { name: "I trust this runbook" })
    button.focus()

    rerender(pageOf([COMMAND], { trusting }))
    expect(screen.getByRole("alert").textContent).not.toBe("")
    expect(globalThis.document.activeElement).toBe(button)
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
    const box = screen.getByRole("checkbox", { name: UNTIL })
    expect((box as HTMLInputElement).checked).toBe(false)
    const button = screen.getByRole("button", { name: "I trust this runbook" })
    await user.click(button)
    await user.click(box)
    await user.click(button)
    await user.click(box)
    await user.click(button)
    unmount()
    render(prompt())
    expect((screen.getByRole("checkbox", { name: UNTIL }) as HTMLInputElement).checked).toBe(false)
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

    const { rerender } = render(pageOf([COMMAND], {}, onTrust))
    await user.click(screen.getByRole("checkbox", { name: UNTIL }))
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
    expect(listedIn(shown)).toEqual([`${COMMANDS} (1 step)`])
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
    const BOX = 192
    // jsdom lays nothing out: each row is `rowHeight` tall, the box stops at 12rem, and `resize` notifies observers.
    let rowHeight = 20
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
      for (const [count, more] of [
        [10, 0],
        [20, 7],
      ] as const) {
        render(pageOf([COMMAND], changedOf(count, more)))
        expect(listOf().getAttribute("tabindex")).toBe("0")
        cleanup()
      }
    })

    // Chromium shows a scrollbar exactly when scrollHeight, rounded to a pixel, exceeds clientHeight.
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
      `${COMMANDS} (1 step)`,
      `${NETWORK} (1 step)`,
      `${BROWSER} (1 step)`,
    ])
    expect(unstyled(shown)).toContain('<button type="button">I trust this runbook</button>')
  })

  it("says its parts in their order: what a runbook is, what its steps can do, then the advice, the button and the box with its note", () => {
    const text = noticeIn(page([COMMAND]))
    expect(text).toBe(
      "Make sure you trust this runbook" +
        "A runbook can run any code on this computer, with your access. Until you trust this one, nothing in it runs." +
        `If you trust it, its steps can: ${COMMANDS} (1 step)` +
        "Trust it only if you trust its author and have reviewed its code. This window doesn't show everything a runbook can run or write, so read the runbook's own files too." +
        " Open runbook folder" +
        "I trust this runbook" +
        UNTIL +
        "If not ticked, only this session stays trusted, even after you quit.",
    )
  })

  it("says a runbook from a URL is a downloaded copy, and offers it no box", () => {
    const shown = noticeIn(page([COMMAND], { remote: true }))
    expect(shown).toContain(
      "read the runbook's own files too. This is a downloaded copy. Runbooks deletes it when it quits. Open runbook folderI trust this runbook",
    )
    expect(shown).not.toContain("If not ticked")
    expect(noticeIn(page([COMMAND]))).not.toContain("downloaded copy")
  })

  it("describes the box with the note under it", () => {
    render(pageOf([COMMAND]))
    const box = screen.getByRole("checkbox", { name: UNTIL })
    const note = document.getElementById(box.getAttribute("aria-describedby") ?? "")
    expect(note?.textContent).toBe(
      "If not ticked, only this session stays trusted, even after you quit.",
    )
  })

  it("lists each ability once, with the number of steps that have it, and names no tag", () => {
    const shown = page([
      COMMAND,
      { ...COMMAND, id: "deploy" },
      NOTE,
      { tag: "Probe", id: "probe", effects: ["process", "process"] },
      { tag: "Fetch", id: "fetch", effects: ["network", "process"] },
    ])
    expect(listedIn(shown)).toEqual([`${COMMANDS} (4 steps)`, `${NETWORK} (1 step)`])
    expect(noticeIn(shown)).not.toMatch(/Shell|Probe|Fetch/)
  })

  it("orders the effects as they are defined, and then the other abilities by their words", () => {
    const shown = page([
      { ...SEEDED_CLONE, effects: ["browser", "network", "process"] },
      PICKER,
      { ...GENERATE, id: "generated" },
    ])
    expect(listedIn(shown)).toEqual([
      `${COMMANDS} (1 step)`,
      `${FILES} (1 step)`,
      `${NETWORK} (1 step)`,
      `${BROWSER} (1 step)`,
      `${FILLS} (1 step)`,
      `${LISTS} (1 step)`,
      `${PUSH} if you choose Create default branch (1 step)`,
    ])
  })

  it("says first that sign-in blocks look for sign-ins on this computer, counting only those that do", () => {
    const finds = { ...SIGN_IN, findsSignIns: true }
    const blocks = [COMMAND, finds, { ...SIGN_IN, id: "asks" }, { ...finds, id: "other" }]
    expect(listedIn(page(blocks))).toEqual([
      `${FINDS} (2 steps)`,
      `${COMMANDS} (1 step)`,
      `${NETWORK} (3 steps)`,
      `${BROWSER} (3 steps)`,
    ])
    expect(listedIn(page(blocks, { hidden: [3] }))[0]).toBe(`${FINDS} (2 steps, 1 hidden for now)`)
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
      `${COMMANDS} (1 step)`,
      `${FILES} (1 step)`,
      "clone and change git repositories (1 step)",
      `${NETWORK} (1 step)`,
      `${PUSH} (1 step)`,
      `${BROWSER} (1 step)`,
    ])
  })

  it("counts hidden steps too, and says how many are hidden for now", () => {
    const commands = [COMMAND, { ...COMMAND, id: "deploy" }, { ...COMMAND, id: "check" }]
    const blocks = [...commands, SIGN_IN]
    expect(listedIn(page(blocks, { hidden: [1] }))).toEqual([
      `${COMMANDS} (3 steps, 1 hidden for now)`,
      `${NETWORK} (1 step)`,
      `${BROWSER} (1 step)`,
    ])
    expect(listedIn(page(blocks, { hidden: [0, 1, 2, 3] }))).toEqual([
      `${COMMANDS} (3 steps, all hidden for now)`,
      `${NETWORK} (1 step, hidden for now)`,
      `${BROWSER} (1 step, hidden for now)`,
    ])
    expect(listedIn(page(blocks))).toEqual([
      `${COMMANDS} (3 steps)`,
      `${NETWORK} (1 step)`,
      `${BROWSER} (1 step)`,
    ])
  })

  it("gives an ability no number when a block that isn't a step has it too, so no block is left out", () => {
    expect(listedIn(page([GENERATE, SHOWN_FILE], { hidden: [0] }))).toEqual([
      `${FILES} (1 step, hidden for now)`,
      FILLS,
    ])
  })

  it("counts a form that is part of a step as that step, and hidden as that step is", () => {
    const task = { ...GENERATE, id: "generate" }
    const own = {
      tag: "Picker",
      class: "form",
      step: false,
      nestedIn: 0,
      viewDataDoes: "fill in a template from the runbook and show the result",
    }
    expect(listedIn(page([task, own]))).toEqual([`${FILES} (1 step)`, `${FILLS} (1 step)`])
    expect(listedIn(page([task, own], { hidden: [0] }))).toEqual([
      `${FILES} (1 step, hidden for now)`,
      `${FILLS} (1 step, hidden for now)`,
    ])
  })

  it("leaves a broken step out, as it can't run", () => {
    expect(listedIn(page([BROKEN, COMMAND]))).toEqual([`${COMMANDS} (1 step)`])
  })

  it("says none of its steps changes anything, with no list, for a runbook of only forms", () => {
    const shown = page([FORM])
    expect(shown).toContain(NOTHING)
    expect(shown).not.toContain("What trusting it allows")
    expect(shown).not.toContain("If you trust it")
    expect(shown).toContain(">I trust this runbook</button>")
    expect(page([COMMAND])).not.toContain("None of its steps says")
  })

  it.each([
    ["task", COMMAND, [`${COMMANDS} (1 step)`]],
    ["form", FORM, []],
    ["credential", SIGN_IN, [`${NETWORK} (1 step)`, `${BROWSER} (1 step)`]],
  ] as const)(
    "is shown when the only block that waits for trust is a %s block",
    (_, block, listed) => {
      const shown = page([NOTE, block])
      expect(shown).toContain('aria-label="Trust this runbook"')
      expect(listedIn(shown)).toEqual(listed)
    },
  )

  it("is shown when the only block that waits for trust is a display block that reads view data, and says what its read does", () => {
    const shown = page([NOTE, SHOWN_FILE])
    expect(shown).toContain('aria-label="Trust this runbook"')
    expect(noticeIn(shown)).toContain(`${NOTHING}If you trust it, its steps can: ${FILLS}`)
    expect(listedIn(shown)).toEqual([FILLS])
  })

  it("says what a choice of a task's question does beyond its block, naming the choice", () => {
    const onlyChoice = page([NOTE, { ...SEEDED_CLONE, effects: [] }])
    expect(listedIn(onlyChoice)).toEqual([`${PUSH} if you choose Create default branch (1 step)`])
    expect(onlyChoice).not.toContain("None of its steps says")
  })

  it("sits above the runbook's box, so nothing the author styles covers it", () => {
    const shown = page([COMMAND])
    const prompt = shown.indexOf('aria-label="Trust this runbook"')
    expect(prompt).toBeGreaterThan(-1)
    expect(prompt).toBeLessThan(shown.indexOf('data-testid="runbook-body"'))
  })

  it.each([
    ["the session is trusted", [COMMAND], { trust: { trusted: true } }],
    ["instruction mode is on, where nothing runs", [COMMAND], { instructionMode: true }],
    [
      "the window stopped following the session",
      [COMMAND],
      {
        ended:
          "This session is closed, so the window shows it as it was left. Open it again with Switch Session.",
      },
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
    expect(listedIn(shown)).toEqual([`${PUSH} (1 step)`])
  })

  it("says a changed runbook's abilities with no step hidden, as the window hasn't drawn it", () => {
    const shown = page([COMMAND], {
      hidden: [0],
      trusting: {
        changed: {
          shown: Schema.decodeSync(DocumentView.fields.hash)(HASH),
          hash: Schema.decodeSync(DocumentView.fields.hash)(`sha256:${"2".repeat(64)}`),
          blocks: [placed({ tag: "Upload", id: "upload", effects: ["push"] })],
        },
      },
    })
    expect(listedIn(shown)).toEqual([`${PUSH} (1 step)`])
    expect(unstyled(shown)).toContain('<p role="alert">This runbook changed since')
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
    expect(listedIn(shown)).toEqual([`${COMMANDS} (1 step)`])
  })

  it("says why nothing was trusted when the ask failed, above the button, as an alert", () => {
    const line =
      "Runbooks stopped responding, so nothing was trusted. Quit and open it again. Details: The window couldn't send its request."
    const shown = page([COMMAND], { trusting: { failed: line } })
    const said = `<p role="alert">${line.replace("'", "&#x27;")}</p>`
    expect(unstyled(shown)).toContain(
      `${said}<div><button type="button">I trust this runbook</button>`,
    )
  })

  it("empties its box whenever it stops showing, and keeps the tick through a try that failed", async () => {
    const user = userEvent.setup()
    const boxed = () => (screen.getByRole("checkbox", { name: UNTIL }) as HTMLInputElement).checked
    const { rerender } = render(pageOf([COMMAND]))
    await user.click(screen.getByRole("checkbox", { name: UNTIL }))
    rerender(pageOf([COMMAND], { trusting: { failed: "Nothing was trusted." } }))
    expect(boxed()).toBe(true)
    rerender(pageOf([COMMAND], { instructionMode: true }))
    expect(screen.queryByRole("checkbox")).toBeNull()
    rerender(pageOf([COMMAND]))
    expect(boxed()).toBe(false)
  })
})

describe("Open runbook folder in the trust notice", () => {
  const stand = () => {
    const asks: Array<(why?: string) => Promise<void>> = []
    const show = Effect.callback<string | undefined>((resume) => {
      asks.push((why) => act(async () => resume(Effect.succeed(why))))
    })
    const pageWith = (shown: Shown = {}) => (
      <RunbookFileContext value={show}>{pageOf([COMMAND], shown)}</RunbookFileContext>
    )
    return { asks, pageWith }
  }
  const link = () => screen.getByRole<HTMLButtonElement>("button", { name: "Open runbook folder" })
  const alerts = () => screen.queryAllByRole("alert")

  it("says why the folder did not open as an alert, and the link keeps the focus and is never disabled", async () => {
    const user = userEvent.setup()
    const { asks, pageWith } = stand()
    render(pageWith())
    await user.click(link())
    expect(link().disabled).toBe(false)
    await asks[0]?.("Runbooks can't find it.")
    expect(alerts().map((alert) => alert.textContent)).toEqual(["Runbooks can't find it."])
    expect(alerts()[0]?.className).toBe("trust-failed")
    expect(globalThis.document.activeElement).toBe(link())
    expect(link().disabled).toBe(false)
  })

  it("takes the text away at the next press, so that the same failure again is a new alert", async () => {
    const user = userEvent.setup()
    const { asks, pageWith } = stand()
    render(pageWith())
    await user.click(link())
    await asks[0]?.("Gone.")
    const first = alerts()[0]
    await user.click(link())
    expect(alerts()).toEqual([])
    await asks[1]?.("Gone.")
    expect(alerts()).toHaveLength(1)
    expect(alerts()[0]).not.toBe(first)
  })

  it("asks once at a time, and leaves no text after an ask that worked", async () => {
    const user = userEvent.setup()
    const { asks, pageWith } = stand()
    render(pageWith())
    await user.click(link())
    await user.click(link())
    expect(asks).toHaveLength(1)
    await asks[0]?.()
    expect(alerts()).toEqual([])
    await user.click(link())
    expect(asks).toHaveLength(2)
  })

  it("opens once for an Enter that is held", async () => {
    const user = userEvent.setup()
    const { asks, pageWith } = stand()
    render(pageWith())
    link().focus()
    await user.keyboard("{Enter>}")
    await asks[0]?.()
    expect(fireEvent.keyDown(link(), { key: "Enter", repeat: true })).toBe(false)
    await user.keyboard("{/Enter}")
    expect(asks).toHaveLength(1)
  })

  it("keeps no text once the notice is gone, and takes none from an answer that comes then", async () => {
    const user = userEvent.setup()
    const { asks, pageWith } = stand()
    const { rerender } = render(pageWith())
    await user.click(link())
    await asks[0]?.("Gone.")
    rerender(pageWith({ instructionMode: true }))
    rerender(pageWith())
    expect(alerts()).toEqual([])

    await user.click(link())
    rerender(pageWith({ instructionMode: true }))
    await asks[1]?.("Gone later.")
    rerender(pageWith())
    expect(alerts()).toEqual([])
  })
})
