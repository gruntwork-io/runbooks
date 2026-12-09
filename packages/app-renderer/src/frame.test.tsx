import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { readFileSync } from "node:fs"
import { DateTime, Effect, Fiber, Queue, Schema } from "effect"
import type { ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { View, ViewRequest } from "@runbooks/blocks/viewMap"
import { cn } from "@runbooks/ui/cn"
import {
  ApprovalId,
  BlockId,
  BlockView,
  DocumentBlock,
  DocumentView,
  INVISIBLE_CHARACTER,
  MAX_MARKS,
  NextRunVersion,
  ViewDataView,
  SessionId,
  Settings,
  type ShownView,
} from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { dies, fails, fakeMain } from "./fakeMain.ts"
import { BlockLink, scrollToBlock } from "./blockLink.tsx"
import { type Following, FollowingContext, followingOf } from "./following.ts"
import { follow, type Live, makeLiveStore } from "./live.ts"
import type { PathBrowse } from "./pickPath.ts"
import { makeReloadingStore } from "./reload.ts"
import { NO_NEXT_FILES } from "./nextFiles.ts"
import { NO_SCRIPT_FILES } from "./scriptFiles.ts"
import { NO_SESSION_FOLDER } from "./sessionFolder.ts"
import { makeSettingsStore } from "./settings.ts"
import { makeTrustingStore } from "./trust.ts"
import { installDom } from "./testDom.ts"
import { makeNotKeptStore } from "./hidden.ts"

// The window's modules load in a page, as in the app: some of what they
// import decides as it loads whether there is one (testDom.ts).
const uninstall = installDom()
afterAll(uninstall)
const { buttonsFor, ViewsContext } = await import("./frame.tsx")
const { buttonVariants } = await import("@runbooks/ui/button")
const { Markdown, useShownFrames } = await import("./markdown.tsx")
const { act: inReact, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { default: confetti } = await import("canvas-confetti")

/**
 * Each status region on the page, drawn empty, then, once a screen reader
 * would have them, the same regions with their words: each region's lines.
 */
const announced = async (): Promise<ReadonlyArray<ReadonlyArray<string | null>>> => {
  const regions = screen.getAllByRole("status")
  expect(regions.map((region) => region.textContent)).toEqual(regions.map(() => ""))
  await inReact(() => Effect.runPromise(Effect.sleep(150)))
  expect(screen.getAllByRole("status")).toEqual(regions)
  return regions.map((region) => Array.from(region.querySelectorAll("p"), (p) => p.textContent))
}
afterEach(cleanup)

// The frame the walk draws each block in, over document blocks as the
// engine sends them, rendered to the markup the page would hold.

type TreeNode = DocumentView["tree"]

const RUNBOOK = "/work/demo/runbook.mdx"
const SESSION = "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed"
const SPAN = { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } }

/** The settings as the engine sends them, instruction mode off. */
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

/** The runbook the window opened, for a follower, as `GetDocument` gives it: the hash each session below has. */
const OPENED_JSON = {
  hash: `sha256:${"0".repeat(64)}`,
  tree: { type: "root", children: [] },
  blocks: [],
  warnings: [],
}
const OPENED = Schema.decodeUnknownSync(DocumentView)(OPENED_JSON)
const blockId = Schema.decodeSync(BlockId)

const placed = (fields: Record<string, unknown>): DocumentBlock =>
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

const text = (value: string): TreeNode => ({
  type: "paragraph",
  children: [{ type: "text", value }],
})

/** The page with `block` alone in it, `children` as its markdown. */
const framed = (block: DocumentBlock, ...children: TreeNode[]) =>
  renderToStaticMarkup(
    <Markdown
      document={{
        tree: { type: "root", children: [{ type: "block", index: 0, children }] },
        blocks: [block],
      }}
      runbook={RUNBOOK}
      session={SESSION}
    />,
  )

describe("a block's frame", () => {
  it("draws a misconfigured block's errors, each with its line", () => {
    const shown = framed(
      placed({
        _tag: "Misconfigured",
        id: "setup",
        errors: [
          {
            _tag: "ConfigError",
            code: "badProp",
            message: "set `command`",
            location: { file: RUNBOOK, span: SPAN },
          },
        ],
      }),
    )
    expect(shown).toContain("Line 3: set `command`")
  })

  it("says the nearest name a block's configuration error found, its invisible characters marked", () => {
    const missing = (suggestion: string | undefined) =>
      framed(
        placed({
          _tag: "Misconfigured",
          id: "setup",
          errors: [
            {
              _tag: "ConfigError",
              code: "missingReference",
              message: "`inputsId` names a block, and no block has that id.",
              location: { file: RUNBOOK, span: SPAN },
              ...(suggestion === undefined ? {} : { suggestion }),
            },
          ],
        }),
      )
    expect(missing("config")).toContain(
      "Line 3: `inputsId` names a block, and no block has that id. Did you mean &quot;config&quot;?",
    )
    expect(missing("con\u202Efig")).toContain("Did you mean &quot;con[U+202E]fig&quot;?")
    expect(missing(undefined)).not.toContain("Did you mean")
  })

  describe("its author's text", () => {
    /** `word`, then a U+202E, a U+200B, a tab and a line break. */
    const odd = (word: string) => `${word}\u202Ea\u200Bb\tc\nd`
    /** As one line draws it: each of those a mark, its code point's name. */
    const line = (word: string) => `${word}U+202EaU+200BbU+0009cU+000Ad`
    /** As prose draws it: the U+202E and the U+200B marks, its tab and line break kept. */
    const prose = (word: string) => `${word}U+202EaU+200Bb\tc\nd`
    /** What `markup` draws in `selector`, and how many marks. */
    const drawn = (markup: string, selector: string) => {
      const box = globalThis.document.createElement("div")
      box.innerHTML = markup
      const element = box.querySelector(selector)
      return [element?.textContent, element?.querySelectorAll("mark.next-run-invisible").length]
    }
    const deploy = (status: Record<string, unknown>, fields: Record<string, unknown> = {}) =>
      page(followingViews(view("deploy", status)), placed({ id: "deploy", ...fields }))

    it("marks each invisible character in its title, tab and line break too, and in its description, keeping its line breaks", () => {
      const shown = deploy({ _tag: "Idle" }, { title: odd("Deploy"), description: odd("Runs") })
      expect(drawn(shown, ".block-title")).toEqual([line("Deploy"), 4])
      expect(drawn(shown, ".block-description")).toEqual([prose("Runs"), 2])
    })

    it("marks each invisible character in a failure's message, in its own message for a status, and in a configuration error, as one line", () => {
      const failed = (error: Record<string, unknown>, fields?: Record<string, unknown>) =>
        drawn(deploy({ _tag: "Failed", error }, fields), ".block-status")
      expect(failed({ _tag: "TaskFailed", message: odd("tofu") })).toEqual([
        `Failed: ${prose("tofu")}`,
        2,
      ])
      expect(failed({ _tag: "PropError", prop: "env", message: odd("reads") })).toEqual([
        `Failed: \`env\` ${prose("reads")}`,
        2,
      ])
      const own = { props: { failMessage: odd("Not") }, messages: { failure: "failMessage" } }
      expect(failed({ _tag: "TaskFailed", message: "exit 1", exitCode: 1 }, own)).toEqual([
        prose("Not"),
        2,
      ])
      const misconfigured = framed(
        placed({
          _tag: "Misconfigured",
          id: "setup",
          errors: [
            {
              _tag: "ConfigError",
              code: "badProp",
              message: odd("set"),
              location: { file: RUNBOOK, span: SPAN },
            },
          ],
        }),
      )
      expect(drawn(misconfigured, '[aria-label="Configuration errors"] li')).toEqual([
        `Line 3: ${line("set")}`,
        4,
      ])
    })

    it("draws at most 1,000 marks of each, then says the rest isn't drawn", () => {
      // 100,000 characters, every other one invisible: 50,000 marks, were each drawn.
      const long = "a\u200B".repeat(50_000)
      const shown = deploy(
        { _tag: "Failed", error: { _tag: "TaskFailed", message: long } },
        { title: long, description: long },
      )
      const box = globalThis.document.createElement("div")
      box.innerHTML = shown
      expect(
        [".block-title", ".block-description", ".block-status"].map((selector) => {
          const element = box.querySelector(selector)
          return [
            element?.querySelectorAll("mark.next-run-invisible").length,
            element?.querySelector(".next-run-cut") !== null,
          ]
        }),
      ).toEqual([
        [1_000, true],
        [1_000, true],
        [1_000, true],
      ])
    })

    it("leaves no invisible character as it is anywhere on a page of the runbook's own text, in a text or an attribute", () => {
      const hostile = "x\u202Ey\u200Bz"
      const plain = (value: string): TreeNode => ({ type: "text", value })
      const blocks = [
        placed({ id: "deploy", title: hostile, description: hostile }),
        placed({
          _tag: "Misconfigured",
          id: "setup",
          title: hostile,
          errors: [
            {
              _tag: "ConfigError",
              code: "badProp",
              message: hostile,
              // Another file than the runbook, so the error says whose line it is.
              location: { file: `/work/demo/vars/${hostile}.yml`, span: SPAN },
            },
          ],
        }),
        placed({ id: "wait", title: hostile }),
        placed({ id: "form", class: "form", title: hostile }),
      ]
      const words: TreeNode[] = [
        { type: "heading", depth: 2, children: [plain(hostile)] },
        {
          type: "paragraph",
          children: [
            plain(hostile),
            { type: "inlineCode", value: hostile },
            {
              type: "link",
              url: `https://example.com/${hostile}`,
              title: hostile,
              children: [plain(hostile)],
            },
            { type: "link", url: `ftp://example.com/${hostile}`, children: [plain(hostile)] },
            { type: "image", url: `https://example.com/${hostile}`, alt: hostile },
            { type: "footnoteReference", identifier: "n", label: hostile },
          ],
        },
        { type: "code", value: hostile },
        { type: "html", value: hostile },
        {
          type: "mdxJsxFlowElement",
          name: "abbr",
          props: { title: hostile },
          children: [plain(hostile)],
        },
        { type: "footnoteDefinition", identifier: "n", label: hostile, children: [text(hostile)] },
      ]
      const box = globalThis.document.createElement("div")
      box.innerHTML = renderToStaticMarkup(
        <FollowingContext
          value={followingViews(
            view("deploy", { _tag: "Failed", error: { _tag: "TaskFailed", message: hostile } }),
            view("wait", {
              _tag: "Blocked",
              by: [
                { _tag: "WaitingFor", block: "form", capability: "values" },
                { _tag: "EmptyInput", block: "form", input: hostile },
              ],
            }),
            view(
              "form",
              { _tag: "NeedsInput", fields: [hostile] },
              { class: "form", actions: ["setValues"] },
            ),
          )}
        >
          <Markdown
            document={{
              tree: {
                type: "root",
                children: [
                  ...words,
                  ...blocks.map((_, index) => ({ type: "block", index, children: [] })),
                ],
              },
              blocks: blocks.map((block, index) => ({ ...block, index })),
            }}
            runbook={RUNBOOK}
            session={SESSION}
          />
        </FollowingContext>,
      )
      const texts: string[] = []
      const walker = globalThis.document.createTreeWalker(box, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode())
        texts.push(node.textContent ?? "")
      const attributes = Array.from(box.querySelectorAll("*"), (element) =>
        Array.from(element.attributes, (attribute) => `${attribute.name}=${attribute.value}`),
      ).flat()
      // Each surface drew the text, so the scan looks where it is.
      expect(box.querySelectorAll("mark.next-run-invisible").length).toBeGreaterThan(30)
      expect([...texts, ...attributes].filter((said) => INVISIBLE_CHARACTER.test(said))).toEqual([])
    })
  })

  it("gives a block with an id an anchor that a link to it scrolls to", () => {
    expect(framed(placed({ id: "setup" }))).toContain('id="runbook-block-setup"')
  })

  it("draws a task's markdown in its body", () => {
    expect(framed(placed({ id: "setup" }), text("Runs the setup."))).toContain(
      '<div class="block-body"><p>Runs the setup.</p></div>',
    )
  })

  it("draws a form block's markdown before the engine has sent its view", () => {
    expect(framed(placed({ id: "config", class: "form" }), text("Your settings."))).toContain(
      "Your settings.",
    )
  })

  /** A credential block "cloud" whose view the engine sends with `fields`, drawn under "Sign in first." */
  const credentialShown = (fields: Record<string, unknown>) =>
    renderToStaticMarkup(
      <FollowingContext
        value={followingViews(
          view("cloud", { _tag: "Done", outcome: "success" }, { class: "credential", ...fields }),
        )}
      >
        <Markdown
          document={{
            tree: {
              type: "root",
              children: [{ type: "block", index: 0, children: [text("Sign in first.")] }],
            },
            blocks: [placed({ id: "cloud", class: "credential" })],
          }}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </FollowingContext>,
    )

  it("draws a credential block with the common auth view under its markdown, and its outputs, with no status line", () => {
    const ready = credentialShown({
      credential: {
        _tag: "Ready",
        identity: { principal: "dev@example.com", kind: "user", method: "token", targets: {} },
        source: "env",
      },
      outputs: { region: { _tag: "Shown", value: "eu-west-1" } },
    })
    expect(ready).toMatch(/Sign in first\..*Signed in\..*dev@example\.com.*eu-west-1/)
    expect(ready).not.toContain('<p class="block-status">Done</p>')
    // With no state yet, the frame says the status.
    expect(credentialShown({})).toContain('<p class="block-status">Done</p>')
  })

  // The engine lists the actions a block's state takes in its view (`credentialActions`), and the auth
  // view draws Check again only for a listed CheckAgain. Fails if the frame hands the auth view none.
  it("draws a credential block's Check again only while its view lists CheckAgain", () => {
    const unavailable = {
      _tag: "Unavailable",
      error: { _tag: "CredentialError", kind: "toolMissing", message: "Install the cloud CLI." },
    }
    expect(
      credentialShown({ credential: unavailable, credentialActions: ["CheckAgain"] }),
    ).toContain("Check again")
    expect(credentialShown({ credential: unavailable })).not.toContain("Check again")
    expect(
      credentialShown({ credential: unavailable, credentialActions: ["SignOut"] }),
    ).not.toContain("Check again")
  })

  it("draws a closed source view at a task's foot for each script file it names, as today's, and none for a block that names none", () => {
    const shown = framed(
      placed({ id: "greet", scriptFiles: ["greet.sh", "lib/util.sh"] }),
      text("Greets."),
    )
    expect(shown).toContain(
      '<div class="block-body"><p>Greets.</p></div><div class="block-foot"><section class="source-view" aria-label="Source of greet.sh">',
    )
    expect(shown).toContain('<section class="source-view" aria-label="Source of lib/util.sh">')
    expect(shown.match(/class="source-view"/g)).toHaveLength(2)
    expect(shown.match(/<\/svg>View Source Code<\/button>/g)).toHaveLength(2)
    // An inline script is in the block's props, and has no source view.
    const inline = framed(placed({ id: "greet", props: { command: "echo hi" } }))
    expect(inline).not.toContain("source-view")
  })

  it("draws a display block's markdown, with no status and no step", () => {
    const shown = framed(placed({ class: "display", step: false }), text("Read this first."))
    expect(shown).toContain("Read this first.")
    expect(shown).not.toContain("can&#x27;t show")
  })

  it("gives a view the window's one-line drawing: each invisible character, tab and line break a mark", () => {
    const Named: View<Schema.Json, Schema.Json, Schema.Json> = ({ oneLine }) => (
      <p className="named">{oneLine("a\u202Eb\tc\nd")}</p>
    )
    const shown = renderToStaticMarkup(
      <ViewsContext value={{ Example: Named }}>
        <Markdown
          document={{
            tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
            blocks: [placed({ class: "display", step: false, props: {} })],
          }}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </ViewsContext>,
    )
    const named = shown.match(/<p class="named">.*?<\/p>/)?.[0] ?? ""
    expect(named).not.toMatch(/[\u202E\t\n]/u)
    expect(named.replace(/<[^>]+>/g, "")).toBe("aU+202EbU+0009cU+000Ad")
    expect(named.match(/<mark class="next-run-invisible"/g)).toHaveLength(3)
  })

  /** The page with one display block drawn by a view that shows its props, or nothing. */
  const displayed = (block: DocumentBlock) => {
    const Note: View<Schema.Json, Schema.Json, Schema.Json> = ({ props, children }) =>
      props === "gone" ? null : (
        <div className="note">
          {JSON.stringify(props)} {children}
        </div>
      )
    return renderToStaticMarkup(
      <ViewsContext value={{ Example: Note }}>
        <Markdown
          document={{
            tree: {
              type: "root",
              children: [{ type: "block", index: 0, children: [text("Its markdown.")] }],
            },
            blocks: [block],
          }}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </ViewsContext>,
    )
  }

  it("lets a display block's view draw all of it: the frame draws no header and no description around it", () => {
    const shown = displayed(
      placed({
        id: "careful",
        class: "display",
        step: false,
        title: "Careful",
        description: "Read this.",
        props: { title: "Careful" },
      }),
    )
    expect(shown).toContain('<section class="block-bare"')
    expect(shown).toContain('id="runbook-block-careful"')
    expect(shown).toContain(
      '<div class="note">{&quot;title&quot;:&quot;Careful&quot;} <p>Its markdown.</p></div>',
    )
    expect(shown).not.toContain("block-header")
    expect(shown).not.toContain("Read this.")
    // A view that draws nothing leaves only the bare frame: `block-bare` has no box (app.css styles `block`), so it takes no room.
    const gone = displayed(
      placed({ class: "display", step: false, title: "Careful", props: "gone" }),
    )
    expect(gone).not.toContain("Careful")
    expect(gone).not.toContain("Its markdown.")
  })

  it("draws a chooser's block with the view for its class, which the map holds under its name and class", () => {
    const named =
      (name: string): View<Schema.Json, Schema.Json, Schema.Json> =>
      ({ props }) => <div className={name}>{JSON.stringify(props)}</div>
    const drawnWith = (block: DocumentBlock) =>
      renderToStaticMarkup(
        <ViewsContext
          value={{
            Example: named("own"),
            "Example display": named("variant"),
            "Example form": named("form"),
          }}
        >
          <Markdown
            document={{
              tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
              blocks: [block],
            }}
            runbook={RUNBOOK}
            session={SESSION}
          />
        </ViewsContext>,
      )
    const shown = drawnWith(placed({ class: "display", step: false, props: { a: 1 } }))
    expect(shown).toContain('<div class="variant">{&quot;a&quot;:1}</div>')
    expect(shown).not.toContain('class="own"')
    // A block of a class the map has no key for is drawn by the view under its name.
    expect(drawnWith(placed({ props: { a: 1 } }))).toContain('<div class="own">')
  })

  it("draws a misconfigured display block in the frame: its header, its description, its errors, and its markdown under them", () => {
    const shown = displayed(
      placed({
        _tag: "Misconfigured",
        class: "display",
        title: "Careful",
        description: "Read this.",
        errors: [
          {
            _tag: "ConfigError",
            code: "badProp",
            message: "the `type` prop of <Example>: unknown",
            location: { file: RUNBOOK, span: SPAN },
          },
        ],
      }),
    )
    expect(shown).toContain('<section class="block"')
    expect(shown).toContain('<span class="block-title">Careful</span>')
    expect(shown).toContain('<p class="block-description">Read this.</p>')
    expect(shown).toContain("Line 3: the `type` prop of &lt;Example&gt;: unknown")
    // Only its props are wrong: what is written inside it shows, as today's chapter's does.
    expect(shown).toContain("</ul><p>Its markdown.</p></section>")
    expect(shown).not.toContain('class="note"')
  })

  it("gives a view what the person hid in its own runbook, and asks to hide a key there", () => {
    const asked: string[] = []
    const Hides: View<Schema.Json, Schema.Json, Schema.Json> = ({ hidden }) => {
      hidden.hide("billing")
      return <p>{`welcome ${hidden.has("welcome")}, intro ${hidden.has("intro")}`}</p>
    }
    const following: Following = {
      ...followingViews(),
      settings: makeSettingsStore(
        Schema.decodeUnknownSync(Settings)({
          ...SETTINGS,
          hiddenInRunbooks: [
            { runbook: "/work/other/runbook.mdx", keys: ["intro"] },
            { runbook: RUNBOOK, keys: ["welcome"] },
          ],
        }),
      ),
      hide: (key) => Effect.sync(() => asked.push(key)),
    }
    const shown = renderToStaticMarkup(
      <ViewsContext value={{ Example: Hides }}>
        <FollowingContext value={following}>
          <Markdown
            document={{
              tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
              blocks: [placed({ class: "display", step: false, props: {} })],
            }}
            runbook={RUNBOOK}
            session={SESSION}
          />
        </FollowingContext>
      </ViewsContext>,
    )
    expect(shown).toContain("<p>welcome true, intro false</p>")
    expect(asked).toEqual(["billing"])
  })
})

describe("a block's id", () => {
  /** The clipboard the window writes to: jsdom has none. Each write takes `answer`. */
  const clipboardOf = (answer: () => Promise<void> = () => Promise.resolve()) => {
    const written: string[] = []
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: (copied: string) => {
          written.push(copied)
          return answer()
        },
      },
      configurable: true,
    })
    return written
  }
  afterEach(() => {
    Reflect.deleteProperty(navigator, "clipboard")
  })
  /** `block` framed in the page, the window following no views. */
  const shown = (block: DocumentBlock) =>
    render(
      <FollowingContext value={followingViews()}>
        <Markdown
          document={{
            tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
            blocks: [block],
          }}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </FollowingContext>,
    )
  const CHECK_GIT = placed({ id: "check_git", idAsWritten: "check-git", title: "Check Git" })
  const badge = () => screen.getByRole("button", { name: "Copy block ID" })
  /** Waits past the time a pointer must rest on the badge before it opens. */
  const rest = () =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, 400)
    })

  it("shows a small ID at the block's top right, which names the id as written, and no step mark or tag", () => {
    shown(CHECK_GIT)
    expect(badge().textContent).toBe("ID")
    expect(badge().getAttribute("aria-description")).toBe("check-git")
    expect(screen.queryByText("<Example>")).toBeNull()
    expect(screen.queryByRole("img", { name: /^Step:/ })).toBeNull()
    expect(screen.queryByText("check_git")).toBeNull()
  })

  it("shows a block's id where it was written as the engine keeps it, and none for a block with no id", () => {
    shown(placed({ id: "plain" }))
    expect(badge().getAttribute("aria-description")).toBe("plain")
    cleanup()
    shown(placed({ class: "form", step: true }))
    expect(screen.queryByRole("button", { name: "Copy block ID" })).toBeNull()
  })

  it("opens to the id as written and a copy icon once the pointer rests on it, not as it passes over, and closes when it leaves", async () => {
    const user = userEvent.setup()
    shown(CHECK_GIT)
    await user.hover(badge())
    await user.unhover(badge())
    await rest()
    expect(badge().textContent).toBe("ID")
    await user.hover(badge())
    await rest()
    expect(badge().textContent).toBe("IDcheck-git")
    expect(badge().querySelector(".lucide-copy")).not.toBeNull()
    await user.unhover(badge())
    expect(badge().textContent).toBe("ID")
  })

  it("opens at once on keyboard focus", async () => {
    const user = userEvent.setup()
    shown(CHECK_GIT)
    await user.tab()
    expect(document.activeElement).toBe(badge())
    expect(badge().textContent).toBe("IDcheck-git")
  })

  it("copies the id as written on a click, and says so with a check mark", async () => {
    const user = userEvent.setup()
    const written = clipboardOf()
    shown(CHECK_GIT)
    await user.click(badge())
    expect(written).toEqual(["check-git"])
    const copied = await screen.findByRole("button", { name: "Copied block ID" })
    expect(copied.textContent).toBe("IDcheck-git")
    expect(copied.querySelector(".lucide-check")).not.toBeNull()
  })

  it("says the id was not copied when the clipboard refuses it", async () => {
    const user = userEvent.setup()
    clipboardOf(() => Promise.reject(new Error("Clipboard is busy.")))
    shown(CHECK_GIT)
    await user.click(badge())
    expect(
      await screen.findByRole("button", { name: "Block ID not copied: Clipboard is busy." }),
    ).toBeDefined()
  })
})

/** View data that waits for `by`, as the engine sends it. */
const waitingOn = (by: ReadonlyArray<unknown>) => {
  const viewData = Schema.decodeUnknownSync(ViewDataView)({ _tag: "Waiting", by })
  if (viewData._tag !== "Waiting") throw new Error("not waiting view data")
  return viewData
}

/** A block's view as the engine sends it, for `following`. */
/** When a log's lines were taken. */
const LOGGED_AT = DateTime.makeUnsafe("2026-12-03T22:00:14Z")

const view = (
  block: string,
  status: Record<string, unknown>,
  fields: Record<string, unknown> = {},
) =>
  Schema.decodeUnknownSync(BlockView)({
    block,
    tag: "Example",
    class: "task",
    status,
    actions: [],
    outputs: {},
    ...fields,
  })

/**
 * GitClone's question about its folder, as the engine shows it, but for its
 * subject, the subject's label and its asker.
 */
const FOLDER_QUESTION = {
  heading: "Local path already exists",
  message:
    "The local path is not empty. Delete it and clone? Any changes you've made to files in this directory will be lost. Use existing keeps it as it is.",
  choices: [
    { key: "delete", label: "Delete & Clone", personOnly: true, destructive: true },
    {
      key: "use",
      label: "Use existing",
      does: "If the folder it makes is already there, it uses that folder as it is, and doesn't make it again.",
    },
  ],
} as const

/** A form's field, as the engine sends it. */
const REGION = {
  name: "region",
  type: "string",
  description: { type: "root", children: [] },
  required: true,
  sensitive: false,
  validations: [],
  reviewed: false,
  linkedDefault: false,
  unresolved: [],
}

/** The utilities the rules of app.css for `selector` apply, each rule's body in turn. */
const appliedBy = (selector: string): string => {
  const css = readFileSync(new URL("./app.css", import.meta.url), "utf8")
  const bodies = css
    .split(`  ${selector} {`)
    .slice(1)
    .map((rest) => rest.slice(0, rest.indexOf("}")))
  if (bodies.length === 0) throw new Error(`app.css has no rule for ${selector}`)
  return bodies.join("")
}

/** The window following a session the engine holds `views` of, as `follow` would show it. */
const followingViews = (...views: BlockView[]): Following => {
  const live = makeLiveStore()
  live.set({ blocks: new Map(views.map((shown) => [shown.block, shown])) })
  return {
    live,
    settings: makeSettingsStore(undefined),
    trusting: makeTrustingStore(),
    reloading: makeReloadingStore(),
    scriptFiles: NO_SCRIPT_FILES,
    nextFiles: NO_NEXT_FILES,
    sessionFolder: NO_SESSION_FOLDER,
    act: () => Effect.succeed(undefined),
    enterOutput: () => Effect.succeed(undefined),
    markDone: () => Effect.succeed(undefined),
    enter: () => Effect.succeed({ said: undefined, sequence: undefined }),
    resolve: () => Effect.succeed(undefined),
    trust: () => Effect.void,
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
}

/** The page with `blocks` in it, in order, the window following `following`. */
const page = (following: Following, ...blocks: DocumentBlock[]) =>
  renderToStaticMarkup(
    <FollowingContext value={following}>
      <Markdown
        document={{
          tree: {
            type: "root",
            children: blocks.map((_, index) => ({ type: "block", index, children: [] })),
          },
          blocks: blocks.map((block, index) => ({ ...block, index })),
        }}
        runbook={RUNBOOK}
        session={SESSION}
      />
    </FollowingContext>,
  )

describe("a block's frame, as the engine has the block", () => {
  it("says nothing of its status while it is ready, or while a field it needs is empty, as today's: the field says that", () => {
    for (const status of [
      { _tag: "Idle" },
      { _tag: "NeedsInput", fields: ["aws_region", "apiToken"] },
    ]) {
      const shown = page(followingViews(view("setup", status)), placed({ id: "setup" }))
      expect(shown).toContain(`data-status="${status._tag}"`)
      expect(shown).not.toContain('class="block-status"')
    }
  })

  it.each([
    [{ _tag: "Running" }, "Running..."],
    [{ _tag: "Done", outcome: "success" }, "Done"],
    [{ _tag: "Done", outcome: "warning" }, "Done, with warnings"],
    [
      { _tag: "Done", outcome: "warning", exitCode: 2 },
      "Done, with warnings: exit code 2 keeps the outputs, and the blocks after it can run.",
    ],
    [
      {
        _tag: "Failed",
        error: { _tag: "TaskFailed", message: "The script exited with code 3.", exitCode: 3 },
      },
      "Failed: The script exited with code 3.",
    ],
    [
      { _tag: "Failed", error: { _tag: "TaskFailed", message: "tofu was not found" } },
      "Failed: tofu was not found",
    ],
    [{ _tag: "Failed", error: { _tag: "TaskCancelled" } }, "Cancelled"],
    [
      { _tag: "Failed", error: { _tag: "TaskTimedOut", afterMillis: 90_000 } },
      "Timed out after 90 seconds",
    ],
    [
      { _tag: "Failed", error: { _tag: "PropError", prop: "path", message: "names no file" } },
      "Failed: `path` names no file",
    ],
    [
      { _tag: "Failed", error: { _tag: "TaskBlocked", by: ["build", "test"] } },
      "Failed: it was blocked by build, test",
    ],
    [
      {
        _tag: "Failed",
        error: {
          _tag: "PathOutsideRoot",
          root: "working",
          path: "../x",
          message: "../x is outside the working folder",
        },
      },
      "Failed: ../x is outside the working folder",
    ],
    [
      {
        _tag: "Failed",
        error: { _tag: "CredentialError", kind: "expired", message: "The session expired." },
      },
      "Failed: The session expired.",
    ],
    [{ _tag: "Misconfigured" }, "Its configuration has errors, so it doesn&#x27;t run."],
  ])("shows the status %j as %s", (status, shown) => {
    expect(page(followingViews(view("setup", status)), placed({ id: "setup" }))).toContain(
      `<p class="block-status">${shown}</p>`,
    )
  })

  it("says its block's own word for a run done with a pass, and keeps the frame's for a warning", () => {
    const labels = { run: "Generate", running: "Generating", again: "Update", done: "Up to date" }
    const said = (outcome: string) =>
      /<p class="block-status">(.*?)<\/p>/.exec(
        page(
          followingViews(view("setup", { _tag: "Done", outcome }, { labels })),
          placed({ id: "setup" }),
        ),
      )?.[1]
    expect([said("success"), said("warning")]).toEqual(["Up to date", "Done, with warnings"])
  })

  // A cancelled rerun of a done block is no longer done, and nothing is known
  // of what it changed.
  it("says a block cancelled after a done run still gives that run's outputs to the blocks that read it, and may have changed things", () => {
    const cancelled = { _tag: "Failed", error: { _tag: "TaskCancelled" } }
    const shown = (fields: Record<string, unknown>) =>
      /<p class="block-status">(.*?)<\/p>/.exec(
        page(followingViews(view("setup", cancelled, fields)), placed({ id: "setup" })),
      )?.[1]
    expect([shown({ keptOutputs: true }), shown({})]).toEqual([
      "Cancelled. Blocks that read this one still use its earlier outputs, and the cancelled run may have changed things.",
      "Cancelled",
    ])
  })

  describe("for a task that names its messages", () => {
    const MESSAGES = {
      success: "successMessage",
      warning: "warnMessage",
      failure: "failMessage",
      running: "runningMessage",
    }
    const PROPS = {
      command: "deploy",
      successMessage: "Deployed",
      warnMessage: "Deployed, with a warning",
      failMessage: "Not deployed: see the log",
      runningMessage: "Deploying",
    }
    const deploy = (fields: Record<string, unknown> = {}) =>
      placed({ id: "deploy", props: PROPS, messages: MESSAGES, ...fields })
    const statusOf = (status: Record<string, unknown>, block: DocumentBlock = deploy()) =>
      /<p class="block-status">(.*?)<\/p>/.exec(
        page(followingViews(view("deploy", status)), block),
      )?.[1]

    it("says its message for its status in place of the frame's words, as today's Command and Check do", () => {
      expect(
        [
          { _tag: "Running" },
          { _tag: "Done", outcome: "success" },
          { _tag: "Done", outcome: "warning" },
          {
            _tag: "Failed",
            error: { _tag: "TaskFailed", message: "The script exited with code 1.", exitCode: 1 },
          },
          { _tag: "Idle" },
          { _tag: "NeedsInput", fields: ["region"] },
          { _tag: "Misconfigured" },
        ].map((status) => statusOf(status)),
      ).toEqual([
        "Deploying",
        "Deployed",
        "Deployed, with a warning",
        "Not deployed: see the log",
        undefined,
        undefined,
        "Its configuration has errors, so it doesn&#x27;t run.",
      ])
    })

    it("keeps the frame's words for a failure its script's exit code didn't make: a cancel, a time limit, Runbooks' own", () => {
      expect(
        [
          { _tag: "TaskCancelled" },
          { _tag: "TaskTimedOut", afterMillis: 90_000 },
          { _tag: "TaskFailed", message: "Runbooks could not write the script: ENOSPC." },
          { _tag: "PropError", prop: "env", message: "reads no field" },
        ].map((error) => statusOf({ _tag: "Failed", error })),
      ).toEqual([
        "Cancelled",
        "Timed out after 90 seconds",
        "Failed: Runbooks could not write the script: ENOSPC.",
        "Failed: `env` reads no field",
      ])
    })

    it("keeps the frame's words where the author wrote no message, or an empty one, or the block names none", () => {
      const done = { _tag: "Done", outcome: "success" }
      expect(statusOf(done, deploy({ props: { command: "deploy" } }))).toBe("Done")
      expect(statusOf(done, deploy({ props: { ...PROPS, successMessage: " " } }))).toBe("Done")
      expect(statusOf(done, deploy({ messages: { failure: "failMessage" } }))).toBe("Done")
      expect(statusOf(done, placed({ id: "deploy", props: PROPS }))).toBe("Done")
      expect(statusOf({ _tag: "Running" }, deploy({ messages: {} }))).toBe("Running...")
    })

    it("draws a message as markdown from its tree, filled as the engine sent it, and as written before", () => {
      const plain = (value: string): TreeNode => ({ type: "text", value })
      const paragraph = (...children: ReadonlyArray<TreeNode>): TreeNode => ({
        type: "root",
        children: [{ type: "paragraph", children }],
      })
      const strong = (value: string): TreeNode => ({ type: "strong", children: [plain(value)] })
      const written = deploy({
        props: { ...PROPS, successMessage: "Deployed **{{ .inputs.name }}**" },
        markdown: { successMessage: paragraph(plain("Deployed "), strong("{{ .inputs.name }}")) },
      })
      const done = view("deploy", { _tag: "Done", outcome: "success" })
      expect(page(followingViews(done), written)).toContain(
        '<p class="block-status">Deployed <strong>{{ .inputs.name }}</strong></p>',
      )
      const live = makeLiveStore()
      live.set({
        blocks: new Map([["deploy", done]]),
        shown: new Map<number, ShownView>([
          [
            0,
            {
              index: 0,
              props: { ...PROPS, successMessage: "Deployed **web** with <redacted>" },
              markdown: {
                successMessage: paragraph(
                  plain("Deployed "),
                  strong("web"),
                  plain(" with <redacted>"),
                ),
              },
            },
          ],
        ]),
      })
      expect(page({ ...followingViews(), live }, written)).toContain(
        '<p class="block-status">Deployed <strong>web</strong> with &lt;redacted&gt;</p>',
      )
    })
  })

  it("shows no status for a block the engine has not sent yet, or one with no lifecycle", () => {
    expect(page(followingViews(), placed({ id: "setup" }))).not.toContain("block-status")
    expect(page(followingViews(), placed({ class: "display", step: false }))).not.toContain(
      "block-status",
    )
  })

  it("tints its frame by the status, and heads it with the status's icon: its kind's, a spinner, a tick, a warning or a cross", () => {
    // The icons the head may draw, by the class lucide gives each (as frame.tsx imports it).
    const icons = [
      "square-terminal",
      "key-round",
      "loader-2",
      "check-circle",
      "alert-triangle",
      "x-circle",
    ]
    // The stylesheet tints a frame and its icon by `data-status` and `data-outcome` (app.css).
    const marked = (kind: "task" | "credential", status?: Record<string, unknown>) => {
      const box = globalThis.document.createElement("div")
      box.innerHTML = page(
        followingViews(...(status === undefined ? [] : [view("setup", status, { class: kind })])),
        placed({
          id: "setup",
          class: kind,
          ...(kind === "task" ? { icon: "square-terminal" } : {}),
        }),
      )
      const frame = box.querySelector("section")
      const icon = frame?.querySelector(":scope > header > svg")
      return {
        status: frame?.getAttribute("data-status") ?? undefined,
        outcome: frame?.getAttribute("data-outcome") ?? undefined,
        icon: icons.filter((name) => icon?.classList.contains(`lucide-${name}`)),
      }
    }
    expect([
      marked("task"),
      marked("task", { _tag: "Idle" }),
      marked("task", { _tag: "Blocked", by: [{ _tag: "Untrusted" }] }),
      marked("task", { _tag: "NeedsInput", fields: ["region"] }),
      marked("task", { _tag: "Running" }),
      marked("task", { _tag: "Done", outcome: "success" }),
      marked("task", { _tag: "Done", outcome: "warning" }),
      marked("task", { _tag: "Failed", error: { _tag: "TaskCancelled" } }),
      marked("task", { _tag: "Misconfigured" }),
      marked("credential", { _tag: "Idle" }),
      marked("credential", { _tag: "Done", outcome: "warning" }),
    ]).toEqual([
      { status: undefined, outcome: undefined, icon: ["square-terminal"] },
      { status: "Idle", outcome: undefined, icon: ["square-terminal"] },
      { status: "Blocked", outcome: undefined, icon: ["square-terminal"] },
      { status: "NeedsInput", outcome: undefined, icon: ["square-terminal"] },
      { status: "Running", outcome: undefined, icon: ["loader-2"] },
      { status: "Done", outcome: "success", icon: ["check-circle"] },
      { status: "Done", outcome: "warning", icon: ["alert-triangle"] },
      { status: "Failed", outcome: undefined, icon: ["x-circle"] },
      { status: "Misconfigured", outcome: undefined, icon: ["x-circle"] },
      { status: "Idle", outcome: undefined, icon: ["key-round"] },
      { status: "Done", outcome: "warning", icon: ["alert-triangle"] },
    ])
  })

  it("draws the picture its task's block names while it hasn't run, by lucide's name for it, as a tab draws that name", () => {
    const pictured = (icon: string) => {
      const box = globalThis.document.createElement("div")
      box.innerHTML = page(
        followingViews(view("setup", { _tag: "Idle" })),
        placed({ id: "setup", icon }),
      )
      return [...(box.querySelector(":scope section > header > svg")?.classList ?? [])].filter(
        (name) => name !== "lucide" && name !== "block-icon",
      )[0]
    }
    const names = [
      "square-terminal",
      "terminal",
      "circle-question-mark",
      "git-branch",
      "git-pull-request",
      "flag",
      "package-check",
      "cloud",
    ]
    expect(names.map(pictured)).toEqual(names.map((name) => `lucide-${name}`))
  })

  it("draws no picture column for a task whose block names no picture, whatever its status, as today's Template", () => {
    for (const status of [
      { _tag: "Idle" },
      { _tag: "Running" },
      { _tag: "Done", outcome: "success" },
      { _tag: "Failed", error: { _tag: "TaskCancelled" } },
    ]) {
      const box = globalThis.document.createElement("div")
      box.innerHTML = page(
        followingViews(view("render", status)),
        placed({ id: "render", title: "Render" }),
      )
      expect(box.querySelector("section > header")?.innerHTML).toBe(
        '<span class="block-title">Render</span>',
      )
    }
  })

  it("says it waits for trust, and links each block it waits for, which scrolls to it", () => {
    const shown = page(
      followingViews(
        view("deploy", {
          _tag: "Blocked",
          by: [
            { _tag: "Untrusted" },
            { _tag: "WaitingFor", block: "build", capability: "run" },
            { _tag: "WaitingFor", block: "config", capability: "values" },
          ],
        }),
      ),
      placed({ id: "deploy" }),
      placed({ id: "build" }),
      placed({ id: "config", class: "form" }),
    )
    expect(shown).toContain("Waiting for you to trust this runbook.")
    expect(shown).toContain("Waiting for:")
    expect(shown).toContain(
      '<a href="#runbook-block-build" class="block-link">build</a> to run successfully',
    )
    // A form it waits on that says no field it needs: the form, linked.
    expect(shown).toContain("Waiting for input values:")
    expect(shown).toContain(
      '<li><a href="#runbook-block-config" class="block-link">config</a></li>',
    )
  })

  it("draws a task's log bar at its foot, under its icon column, before any run, as today's, and none for a task that runs no process, as today's Template, unless its run wrote lines", () => {
    const foot = (block: DocumentBlock, status: Record<string, unknown>, fields = {}) => {
      const box = globalThis.document.createElement("div")
      box.innerHTML = page(followingViews(view(block.id ?? "", status, fields)), block)
      return box.querySelector("section > .block-foot")
    }
    const script = placed({ id: "greet", effects: ["process"], icon: "square-terminal" })
    const ready = foot(script, { _tag: "Idle" })
    expect(ready?.parentElement?.lastElementChild).toBe(ready ?? null)
    expect(ready?.querySelector(".block-logs-bar button")?.textContent).toBe("View Logs")
    expect(ready?.querySelector(".block-logs-bar button")?.getAttribute("aria-expanded")).toBe(
      "false",
    )
    const done = { _tag: "Done", outcome: "success" }
    const template = placed({ id: "render", effects: ["files"] })
    const silent = { run: "run-1", offset: 0, total: 0, lines: [] }
    expect(foot(template, done, { log: silent })?.querySelector(".block-logs") ?? null).toBeNull()
    expect(foot(template, { _tag: "Idle" })?.querySelector(".block-logs") ?? null).toBeNull()
    const skipped = {
      stream: "stderr",
      text: "Runbooks did not write a: a symbolic link.",
      at: LOGGED_AT,
    }
    const warned = { run: "run-1", offset: 0, total: 1, lines: [skipped] }
    expect(foot(template, done, { log: warned })?.querySelector(".block-logs")).not.toBeNull()
  })

  it("says what a task waits for at its buttons, under its body, as today's", () => {
    const box = globalThis.document.createElement("div")
    box.innerHTML = page(
      followingViews(
        view(
          "deploy",
          { _tag: "Blocked", by: [{ _tag: "WaitingFor", block: "build", capability: "run" }] },
          { actions: [] },
        ),
      ),
      placed({ id: "deploy", effects: ["process"] }),
      placed({ id: "build" }),
    )
    const waiting = box.querySelector("#runbook-block-deploy .block-blockers")
    expect(waiting?.parentElement?.className).toBe("block-body")
    expect(waiting?.nextElementSibling?.className).toBe("block-actions")
  })

  it("names the fields a task waits for by their labels, in the form that holds them, and says to fill them in, as today's", () => {
    const shown = page(
      followingViews(
        view("deploy", {
          _tag: "Blocked",
          by: [
            { _tag: "WaitingFor", block: "project", capability: "values" },
            { _tag: "EmptyInput", block: "config", input: "id" },
            { _tag: "EmptyInput", block: "config", input: "tags.env" },
          ],
        }),
        view(
          "project",
          { _tag: "NeedsInput", fields: ["project_name", "author"] },
          { class: "form", actions: ["setValues"] },
        ),
      ),
      placed({ id: "deploy" }),
      placed({ id: "project", class: "form" }),
      placed({ id: "config", class: "form" }),
    )
    const box = globalThis.document.createElement("div")
    box.innerHTML = shown
    const waiting = box.querySelector("#runbook-block-deploy .block-blockers")
    expect(
      Array.from(waiting?.querySelectorAll("p, li") ?? [], (line) => line.textContent),
    ).toEqual([
      "Waiting for input values:",
      "Project Name, Author in project",
      // An empty field a template reads, by its label too, a map's key after it.
      "ID in config",
      "Tags.env in config",
      "Fill them in to run this block.",
    ])
    expect(shown).toContain(
      '<code>Project Name</code>, <code>Author</code> in <a href="#runbook-block-project" class="block-link">project</a>',
    )
  })

  it("marks each invisible character in a field it waits for, as the frame marks other author text", () => {
    const box = globalThis.document.createElement("div")
    box.innerHTML = page(
      followingViews(
        view("deploy", {
          _tag: "Blocked",
          by: [
            { _tag: "WaitingFor", block: "project", capability: "values" },
            { _tag: "EmptyInput", block: "config", input: "tags\u200B\u200B.env" },
          ],
        }),
        view(
          "project",
          { _tag: "NeedsInput", fields: ["region\u202Ename"] },
          { class: "form", actions: ["setValues"] },
        ),
      ),
      placed({ id: "deploy" }),
      placed({ id: "project", class: "form" }),
      placed({ id: "config", class: "form" }),
    )
    const names = Array.from(
      box.querySelectorAll("#runbook-block-deploy .block-blockers li > code"),
      (code) => [code.textContent, code.querySelectorAll("mark.next-run-invisible").length],
    )
    expect(names).toEqual([
      ["RegionU+202Ename", 1],
      ["TagsU+200B ×2.env", 1],
    ])
  })

  it("draws at most 1,000 marks of a field it waits for, then says the rest isn't drawn", () => {
    const long = "a\u200B".repeat(50_000)
    const box = globalThis.document.createElement("div")
    box.innerHTML = page(
      followingViews(
        view("deploy", {
          _tag: "Blocked",
          by: [
            { _tag: "WaitingFor", block: "project", capability: "values" },
            { _tag: "EmptyInput", block: "config", input: long },
          ],
        }),
        view(
          "project",
          { _tag: "NeedsInput", fields: [long] },
          { class: "form", actions: ["setValues"] },
        ),
      ),
      placed({ id: "deploy" }),
      placed({ id: "project", class: "form" }),
      placed({ id: "config", class: "form" }),
    )
    const names = Array.from(
      box.querySelectorAll("#runbook-block-deploy .block-blockers li > code"),
      (code) => [
        code.querySelectorAll("mark.next-run-invisible").length,
        code.querySelector(".next-run-cut") !== null,
      ],
    )
    expect(names).toEqual([
      [1_000, true],
      [1_000, true],
    ])
  })

  it("names each running block it waits for, and says which of the two runs alone", () => {
    const shown = page(
      followingViews(
        view("deploy", {
          _tag: "Blocked",
          by: [
            { _tag: "Exclusive", block: "migrate", runsAlone: "running" },
            { _tag: "Exclusive", block: "build", runsAlone: "waiting" },
          ],
        }),
      ),
      placed({ id: "deploy" }),
      placed({ id: "migrate" }),
      placed({ id: "build" }),
    )
    expect(shown).toContain("Waiting for:")
    expect(shown).toContain(
      '<a href="#runbook-block-migrate" class="block-link">migrate</a> to finish: it runs alone',
    )
    expect(shown).toContain(
      '<a href="#runbook-block-build" class="block-link">build</a> to finish: this block runs alone',
    )
  })

  it("names the sign-in whose tenant it cannot reach, as a link, and which tenant and why, from the sign-in's row", () => {
    const row = (role: string, status: string, more: Record<string, unknown> = {}) => ({
      role,
      id: `t-${role}`,
      status,
      ...more,
    })
    const shown = page(
      followingViews(
        view("deploy", {
          _tag: "Blocked",
          by: [
            { _tag: "TenantUnreachable", block: "azure", role: "billing" },
            { _tag: "TenantUnreachable", block: "azure", role: "audit" },
            { _tag: "TenantUnreachable", block: "azure", role: "denied" },
            { _tag: "TenantUnreachable", block: "azure", role: "nowhere" },
          ],
        }),
        view(
          "azure",
          { _tag: "Done", outcome: "success" },
          {
            class: "credential",
            credential: {
              _tag: "Ready",
              identity: { principal: "me", kind: "user", method: "cli", targets: {} },
              source: "cli",
              reach: [
                row("billing", "needsMfa", { label: "Billing" }),
                row("audit", "needsSignIn"),
                row("denied", "noAccess"),
              ],
            },
          },
        ),
      ),
      placed({ id: "deploy" }),
      placed({ id: "azure", class: "credential" }),
    )
    const link = '<a href="#runbook-block-azure" class="block-link">azure</a>'
    expect(shown).toContain(`${link} to reach the Billing tenant, which needs MFA`)
    expect(shown).toContain(`${link} to reach the audit tenant, which needs a sign-in`)
    expect(shown).toContain(
      `${link} to reach the denied tenant, which the sign-in has no access to`,
    )
    // A role its row no longer lists is named alone.
    expect(shown).toContain(`${link} to reach the nowhere tenant`)
  })

  it("offers Cancel for each block it waits for that the engine offers a cancel, cancels that block, and says the answer", async () => {
    const user = userEvent.setup()
    const asked: string[] = []
    const views = followingViews(
      view("consumer", {
        _tag: "Blocked",
        by: [
          { _tag: "WaitingFor", block: "producer", capability: "run" },
          { _tag: "Exclusive", block: "alone", runsAlone: "running" },
          { _tag: "WaitingFor", block: "build", capability: "run" },
          { _tag: "WaitingFor", block: "config", capability: "values" },
        ],
      }),
      view("producer", { _tag: "Running" }, { actions: ["cancel", "reset"] }),
      view("alone", { _tag: "Running" }, { actions: ["cancel", "reset"] }),
      view("build", { _tag: "Idle" }, { actions: ["run"] }),
      view("config", { _tag: "Idle" }, { class: "form", actions: ["run", "setValues"] }),
    )
    const blocks = [
      placed({ id: "consumer" }),
      placed({ id: "producer" }),
      placed({ id: "alone" }),
      placed({ id: "build" }),
      placed({ id: "config", class: "form" }),
    ]
    render(
      <FollowingContext
        value={{
          ...views,
          act: (block, request) =>
            Effect.sync(() => {
              asked.push(`${request._tag} ${block}`)
              return "It wasn't running, so nothing was cancelled."
            }),
        }}
      >
        <Markdown
          document={{
            tree: {
              type: "root",
              children: blocks.map((_, index) => ({ type: "block", index, children: [] })),
            },
            blocks: blocks.map((block, index) => ({ ...block, index })),
          }}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </FollowingContext>,
    )
    const consumer = document.getElementById("runbook-block-consumer")
    if (consumer === null) throw new Error("The page drew no frame for consumer.")
    const waiting = Array.from(consumer.querySelectorAll(".block-blockers li"), (li) => [
      li.querySelector(".block-link")?.textContent,
      li.querySelector("button")?.textContent,
    ])
    // The values it waits for first, as today's "Waiting for input values".
    expect(waiting).toEqual([
      ["config", undefined],
      ["producer", "Cancel producer"],
      ["alone", "Cancel alone"],
      ["build", undefined],
    ])
    await user.click(screen.getByRole("button", { name: "Cancel producer" }))
    expect(asked).toEqual(["CancelBlock producer"])
    expect(consumer.querySelector(".block-said")?.textContent).toBe(
      "It wasn't running, so nothing was cancelled.",
    )
  })

  it("leaves what the engine says of a typed target to the auth view, at its field, and says nothing of it", async () => {
    const user = userEvent.setup()
    const asked: unknown[] = []
    const refusal = "That is not a GitLab host, such as gitlab.example.com."
    render(
      <FollowingContext
        value={{
          ...followingViews(
            view(
              "git",
              { _tag: "Running" },
              {
                class: "credential",
                actions: ["credential"],
                credential: {
                  _tag: "ChoosingTarget",
                  level: {
                    name: "host",
                    label: "Host",
                    chosen: "beforeSignIn",
                    typed: { label: "Other instance…", placeholder: "gitlab.example.com" },
                  },
                  options: [{ id: "https://gitlab.com", name: "gitlab.com" }],
                  chosen: {},
                },
              },
            ),
          ),
          act: (block, request) =>
            Effect.sync(() => {
              asked.push([block, request])
              return refusal
            }),
        }}
      >
        <Markdown
          document={{
            tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
            blocks: [placed({ id: "git", class: "credential" })],
          }}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </FollowingContext>,
    )
    await user.click(screen.getByRole("button", { name: "Other instance…" }))
    await user.type(screen.getByRole("textbox", { name: "Host" }), "not a host{Enter}")
    expect((await screen.findByRole("alert")).textContent).toBe(refusal)
    expect(asked).toEqual([
      [
        "git",
        {
          _tag: "ActOnCredential",
          action: { _tag: "ChooseTarget", level: "host", id: "not a host" },
        },
      ],
    ])
    expect(document.querySelector(".block-said")).toBeNull()
    // A listed one's answer the frame says, as before.
    await user.click(screen.getByRole("button", { name: "gitlab.com (https://gitlab.com)" }))
    expect(document.querySelector(".block-said")?.textContent).toBe(refusal)
  })

  it("offers no Cancel for a block it waits for in instruction mode, where it runs nothing", () => {
    const shown = page(
      inInstructionMode(
        followingViews(
          view(
            "config",
            {
              _tag: "Blocked",
              by: [{ _tag: "WaitingFor", block: "producer", capability: "run" }],
            },
            { class: "form" },
          ),
          view("producer", { _tag: "Running" }, { actions: ["cancel", "reset"] }),
        ),
      ),
      placed({ id: "config", class: "form" }),
      placed({ id: "producer" }),
    )
    expect(shown).toContain(
      '<a href="#runbook-block-producer" class="block-link">producer</a> to run successfully',
    )
    expect(shown).not.toContain("Cancel producer")
  })

  it("says a run failed for an expired login in the engine's words, and links to the block to sign in again at", () => {
    const shown = page(
      followingViews(
        view("clone", {
          _tag: "Failed",
          error: {
            _tag: "TaskFailed",
            message:
              "The login at git has expired or is about to. Sign in again there, then run this block again.",
            credential: { block: "git", kind: "expired" },
          },
        }),
      ),
      placed({ id: "clone" }),
      placed({ id: "git", class: "credential" }),
    )
    expect(shown).toContain(
      '<p class="block-status">Failed: The login at git has expired or is about to. Sign in again there, then run this block again. It relies on <a href="#runbook-block-git" class="block-link">git</a>.</p>',
    )
  })

  it("says the run's words for any other credential failure, then links to the block it relies on", () => {
    const shown = page(
      followingViews(
        view("clone", {
          _tag: "Failed",
          error: {
            _tag: "TaskFailed",
            message: "git could not give the run its git credential: git is no longer signed in.",
            credential: { block: "git", kind: "notSignedIn" },
          },
        }),
      ),
      placed({ id: "clone" }),
      placed({ id: "git", class: "credential" }),
    )
    expect(shown).toContain(
      '<p class="block-status">Failed: git could not give the run its git credential: git is no longer signed in. It relies on <a href="#runbook-block-git" class="block-link">git</a>.</p>',
    )
  })

  it("names a block it waits for as text when the page draws no frame for it", () => {
    const shown = page(
      followingViews(
        view("deploy", {
          _tag: "Blocked",
          by: [{ _tag: "WaitingFor", block: "gone", capability: "run" }],
        }),
      ),
      placed({ id: "deploy" }),
    )
    expect(shown).toContain('<code class="block-link">gone</code> to run successfully')
  })

  it("scrolls a block's frame to the middle of the window", () => {
    const scrolled: Array<[string, ScrollIntoViewOptions]> = []
    scrollToBlock(
      {
        getElementById: (id) => ({ scrollIntoView: (options) => scrolled.push([id, options]) }),
      },
      "build",
    )
    expect(scrolled).toEqual([["runbook-block-build", { behavior: "smooth", block: "center" }]])
  })

  it("goes to the block a link names, clicked or by Enter: scrolls its frame to the middle, and leaves focus on the link", async () => {
    const user = userEvent.setup()
    // Each on the prototype that has it, so that putting it back leaves no copy that hides it.
    const element = globalThis.window.Element.prototype
    const html = globalThis.window.HTMLElement.prototype
    const ownScroll = element.scrollIntoView
    const ownFocus = html.focus
    const moves: Array<readonly [string, string, unknown]> = []
    element.scrollIntoView = function (this: Element, options?: unknown) {
      moves.push(["scroll", this.id, options])
    }
    html.focus = function (this: HTMLElement, options?: FocusOptions) {
      if (this.id.startsWith("runbook-block-")) moves.push(["focus", this.id, options])
      ownFocus.call(this, options)
    }
    try {
      render(
        <FollowingContext
          value={followingViews(
            view("config", {
              _tag: "Blocked",
              by: [{ _tag: "WaitingFor", block: "producer", capability: "run" }],
            }),
            view("producer", { _tag: "Idle" }),
          )}
        >
          <Markdown
            document={{
              tree: {
                type: "root",
                children: [0, 1].map((index) => ({ type: "block", index, children: [] })),
              },
              blocks: [placed({ id: "config" }), placed({ id: "producer", index: 1 })],
            }}
            runbook={RUNBOOK}
            session={SESSION}
          />
        </FollowingContext>,
      )
      const frame = globalThis.document.getElementById("runbook-block-producer")
      const link = screen.getByRole("link", { name: "producer" })
      const went: Array<readonly [string, string, unknown]> = [
        ["scroll", "runbook-block-producer", { behavior: "smooth", block: "center" }],
      ]
      await user.click(link)
      expect(moves).toEqual(went)
      expect(globalThis.document.activeElement).toBe(link)
      expect(frame?.hasAttribute("tabindex")).toBe(false)
      moves.length = 0
      await user.keyboard("{Enter}")
      expect(moves).toEqual(went)
      expect(globalThis.document.activeElement).toBe(link)
    } finally {
      element.scrollIntoView = ownScroll
      html.focus = ownFocus
    }
  })

  it("focuses the frame a link asked to focus goes to, which takes focus from a script alone until focus leaves it", async () => {
    const user = userEvent.setup()
    const element = globalThis.window.Element.prototype
    const ownScroll = element.scrollIntoView
    element.scrollIntoView = () => {}
    const frame = globalThis.document.createElement("section")
    frame.id = "runbook-block-producer"
    const inside = globalThis.document.createElement("p")
    inside.textContent = "Produces it."
    frame.append(inside)
    // A frame of a block whose view makes it focusable keeps that.
    const own = globalThis.document.createElement("section")
    own.id = "runbook-block-own"
    own.tabIndex = 0
    globalThis.document.body.append(frame, own)
    try {
      render(
        <>
          <BlockLink block="producer" onPage={new Set(["producer"])} focus />
          <BlockLink block="own" onPage={new Set(["own"])} focus />
          <button type="button">Elsewhere</button>
        </>,
      )
      await user.click(screen.getByRole("link", { name: "producer" }))
      expect(globalThis.document.activeElement).toBe(frame)
      // A Tab passes it by.
      expect(frame.getAttribute("tabindex")).toBe("-1")
      await user.click(screen.getByRole("button", { name: "Elsewhere" }))
      expect(frame.hasAttribute("tabindex")).toBe(false)
      // A click inside it now focuses nothing of it.
      await user.click(inside)
      expect(globalThis.document.activeElement).not.toBe(frame)
      screen.getByRole("link", { name: "producer" }).focus()
      await user.keyboard("{Enter}")
      expect(globalThis.document.activeElement).toBe(frame)
      await user.click(screen.getByRole("link", { name: "own" }))
      expect(globalThis.document.activeElement).toBe(own)
      await user.click(screen.getByRole("button", { name: "Elsewhere" }))
      expect(own.getAttribute("tabindex")).toBe("0")
    } finally {
      element.scrollIntoView = ownScroll
      frame.remove()
      own.remove()
    }
  })

  it("draws a link as its caller asks, what it shows, its classes, its title and its name, and as text so when the page draws no frame", () => {
    const drawn = (onPage: ReadonlySet<string>) =>
      renderToStaticMarkup(
        <BlockLink
          block="producer"
          onPage={onPage}
          className="chip"
          title="Go to it."
          label="Waits"
        >
          <b>out</b>
        </BlockLink>,
      )
    expect(drawn(new Set(["producer"]))).toBe(
      '<a href="#runbook-block-producer" class="chip" title="Go to it." aria-label="Waits"><b>out</b></a>',
    )
    expect(drawn(new Set())).toBe('<code class="chip" title="Go to it."><b>out</b></code>')
  })

  it("folds a done task or credential block that asks to, to its header", () => {
    const done = { _tag: "Done", outcome: "success" }
    for (const kind of ["task", "credential"]) {
      const shown = page(
        followingViews(view("setup", done, { class: kind })),
        placed({ id: "setup", class: kind, autoCollapse: true, description: "Sets it up." }),
      )
      expect(shown).toContain('data-folded="true"')
      expect(shown).toContain('aria-expanded="false"')
      expect(shown).toContain('aria-description="setup">ID</button>')
      expect(shown).not.toContain("Sets it up.")
    }
  })

  // The fold button's
  // click failed no test.
  it("opens a folded block on Open, folds it on Fold, and folds it again each time it is done", async () => {
    const user = userEvent.setup()
    const done = view("setup", { _tag: "Done", outcome: "success" })
    const live = makeLiveStore()
    live.set({ blocks: new Map([["setup", done]]) })
    const block = placed({ id: "setup", autoCollapse: true, description: "Sets it up." })
    render(
      <FollowingContext value={{ ...followingViews(), live }}>
        <Markdown
          document={{
            tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
            blocks: [block],
          }}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </FollowingContext>,
    )
    const shown = () => {
      const frame = screen.getByRole("region", { name: "<Example> block" })
      return {
        folded: frame.dataset["folded"],
        button: screen.queryByRole("button", { name: /^(Open|Fold)$/ })?.textContent,
        described: frame.textContent?.includes("Sets it up."),
      }
    }
    const folded = { folded: "true", button: "Open", described: false }
    expect(shown()).toEqual(folded)
    await user.click(screen.getByRole("button", { name: "Open" }))
    expect(shown()).toEqual({ folded: "false", button: "Fold", described: true })
    await user.click(screen.getByRole("button", { name: "Fold" }))
    expect(shown()).toEqual(folded)
    // Opened, then run again: it folds when it is done again.
    await user.click(screen.getByRole("button", { name: "Open" }))
    inReact(() => live.set({ blocks: new Map([["setup", view("setup", { _tag: "Running" })]]) }))
    expect(shown()).toEqual({ folded: "false", button: undefined, described: true })
    inReact(() => live.set({ blocks: new Map([["setup", done]]) }))
    expect(shown()).toEqual(folded)
  })

  it("drops the line it said of a refused request once the block starts over, and keeps it while the block stays idle", async () => {
    const user = userEvent.setup()
    const refusal = "It didn't reset: the block was running."
    const live = makeLiveStore()
    const set = (status: Record<string, unknown>, actions: string[]) =>
      inReact(() =>
        live.set({
          blocks: new Map([["setup", view("setup", status, { actions, labels: RESETTABLE })]]),
        }),
      )
    set({ _tag: "Done", outcome: "warning" }, ["reset"])
    render(
      <FollowingContext value={{ ...followingViews(), live, act: () => Effect.succeed(refusal) }}>
        <Markdown
          document={{
            tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
            blocks: [placed({ id: "setup" })],
          }}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </FollowingContext>,
    )
    const said = () => globalThis.document.querySelector(".block-said")?.textContent
    await user.click(screen.getByRole("button", { name: "Reset" }))
    expect(said()).toBe(refusal)
    // A reload starts the block over: what it said of the run before is no longer so.
    set({ _tag: "Idle" }, ["run"])
    expect(said()).toBeUndefined()
    // A refusal said while the block is idle stays while it does.
    await user.click(screen.getByRole("button", { name: "Run" }))
    expect(said()).toBe(refusal)
    set({ _tag: "Idle" }, ["run"])
    expect(said()).toBe(refusal)
  })

  it("says each notice the engine posted under the block's description, its heading over its message, as a warning, oldest first, and announces each", async () => {
    const notices = [
      {
        heading: "This block's repository is gone",
        message:
          "The repository at /work/infra is gone: there is no folder there. Clone it again, or select another checkout.",
      },
      {
        heading: "The run used the PATH from before",
        message:
          "Runbooks couldn't read PATH again from your login shell: /bin/zsh didn't finish within 10 seconds.",
      },
    ] as const
    render(
      <FollowingContext
        value={followingViews(
          view("repo", { _tag: "Failed", error: { _tag: "TaskCancelled" } }, { notices }),
        )}
      >
        <Markdown
          document={{
            tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
            blocks: [placed({ id: "repo", description: "Clones it." })],
          }}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </FollowingContext>,
    )
    for (const notice of notices) {
      const said = screen.getByRole("region", { name: notice.heading })
      expect(said.className).toBe("block-notice")
      expect(said.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true")
      expect([...said.querySelectorAll("p")].map((line) => line.textContent)).toEqual([
        notice.heading,
        notice.message,
      ])
    }
    // Under the block's description, oldest first, over its status.
    const frame = screen.getByRole("region", { name: "<Example> block" })
    const said = frame.textContent ?? ""
    expect(said.indexOf("Clones it.")).toBeLessThan(said.indexOf(notices[0].heading))
    expect(said.indexOf(notices[0].message)).toBeLessThan(said.indexOf(notices[1].heading))
    expect(said.indexOf(notices[1].message)).toBeLessThan(said.indexOf("Cancelled"))
    // A status region of its own, drawn empty, then given the notice's words, so a reader announces them.
    expect(await announced()).toEqual(notices.map(({ heading, message }) => [heading, message]))
  })

  it("says nothing under a block whose view has no notices", () => {
    const shown = page(followingViews(view("repo", { _tag: "Idle" })), placed({ id: "repo" }))
    expect(shown).not.toContain("block-notice")
  })

  it("does not fold a block that is not done, one that doesn't ask to, or a form", () => {
    const shown = (fields: Record<string, unknown>, status: Record<string, unknown>) =>
      page(followingViews(view("setup", status, fields)), placed({ id: "setup", ...fields }))
    const done = { _tag: "Done", outcome: "success" }
    expect(shown({ autoCollapse: true }, { _tag: "Running" })).not.toContain('data-folded="true"')
    expect(shown({}, done)).not.toContain('data-folded="true"')
    expect(shown({ autoCollapse: false }, done)).not.toContain('data-folded="true"')
    expect(shown({ autoCollapse: true, class: "form" }, done)).not.toContain('data-folded="true"')
  })

  it("does not fold a done block while an agent's Update of it waits for the person, who approves the changes it shows", () => {
    const done = { _tag: "Done", outcome: "success" }
    const asking = (approval: Record<string, unknown>) =>
      page(
        followingViews(
          view("setup", done, { approval: { block: "setup", approval: "a-1", ...approval } }),
        ),
        placed({ id: "setup", autoCollapse: true }),
      )
    expect(
      asking({ action: "run", nextFilesVersion: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }),
    ).not.toContain('data-folded="true"')
    expect(asking({ action: "run" })).toContain('data-folded="true"')
  })

  it("draws each block's title and description, and a display block's props, as the engine filled them, and as written where it filled none", () => {
    const Toy: View<Schema.Json, Schema.Json, Schema.Json> = ({ props }) => (
      <div className="toy">{JSON.stringify(props)}</div>
    )
    const live = makeLiveStore()
    live.set({
      blocks: new Map(
        [view("ship", { _tag: "Idle" }), view("plain", { _tag: "Idle" })].map((v) => [v.block, v]),
      ),
      shown: new Map([
        [0, { index: 0, props: { kind: "Hi Ada" } }],
        [1, { index: 1, title: "Ship /out", description: "Key <redacted>" }],
      ]),
    })
    const following = { ...followingViews(), live }
    const shown = renderToStaticMarkup(
      <ViewsContext value={{ Note: Toy }}>
        <FollowingContext value={following}>
          <Markdown
            document={{
              tree: {
                type: "root",
                children: [0, 1, 2].map((index) => ({ type: "block", index, children: [] })),
              },
              blocks: [
                placed({
                  block: "Note",
                  class: "display",
                  step: false,
                  props: { kind: "Hi {{ .inputs.name }}" },
                }),
                placed({
                  index: 1,
                  id: "ship",
                  title: "Ship {{ .outputs.build.path }}",
                  description: "Key {{ .outputs.keys.secret }}",
                }),
                placed({ index: 2, id: "plain", title: "Plain {{.Names}}", description: "As is" }),
              ],
            }}
            runbook={RUNBOOK}
            session={SESSION}
          />
        </FollowingContext>
      </ViewsContext>,
    )
    expect(shown).toContain('<div class="toy">{&quot;kind&quot;:&quot;Hi Ada&quot;}</div>')
    expect(shown).toContain('<span class="block-title">Ship /out</span>')
    expect(shown).toContain('<p class="block-description">Key &lt;redacted&gt;</p>')
    expect(shown).toContain('<span class="block-title">Plain {{.Names}}</span>')
    expect(shown).toContain('<p class="block-description">As is</p>')
    expect(shown).not.toContain(".outputs")
  })

  it("draws a description's markdown as the tree the engine sent, the filled one in place of the written one, and its text where there is no tree", () => {
    const tree = (bold: string): TreeNode => ({
      type: "root",
      children: [
        {
          type: "paragraph",
          children: [
            { type: "strong", children: [{ type: "text", value: bold }] },
            { type: "text", value: " and " },
            { type: "inlineCode", value: "code" },
          ],
        },
      ],
    })
    const withShown = (
      shown: Record<string, unknown> | undefined,
      block: Record<string, unknown>,
    ) => {
      const live = makeLiveStore()
      live.set({
        blocks: new Map([["setup", view("setup", { _tag: "Idle" })]]),
        shown: new Map(shown === undefined ? [] : [[0, { index: 0, ...shown }]]),
      })
      return page({ ...followingViews(), live }, placed({ id: "setup", ...block }))
    }
    const written = { description: "**Bold** and `code`", descriptionTree: tree("Bold") }
    expect(withShown(undefined, written)).toContain(
      '<p class="block-description"><strong>Bold</strong> and <code>code</code></p>',
    )
    // The filled description is the one drawn; one with no tree of its own is its text, never the written tree.
    expect(
      withShown({ description: "**Ada** and `x`", descriptionTree: tree("Ada") }, written),
    ).toContain('<p class="block-description"><strong>Ada</strong> and <code>code</code></p>')
    expect(withShown({ description: "**Ada** and `x`" }, written)).toContain(
      '<p class="block-description">**Ada** and `x`</p>',
    )
    expect(withShown(undefined, { description: "**Bold**" })).toContain(
      '<p class="block-description">**Bold**</p>',
    )
  })

  it("gives a display block's and a form's view the values the engine sent it, and none to another", () => {
    const Toy: View<Schema.Json, Schema.Json, Schema.Json> = ({ props, values }) => (
      <div className="toy">{JSON.stringify([props, values ?? "none"])}</div>
    )
    const live = makeLiveStore()
    live.set({
      blocks: new Map(
        [view("where", { _tag: "NeedsInput", fields: ["region"] })].map((v) => [v.block, v]),
      ),
      shown: new Map([
        [0, { index: 0, values: { greeting: "hi", token: "<redacted>" } }],
        [2, { index: 2, values: { greeting: "hello" } }],
      ]),
    })
    const following = { ...followingViews(), live }
    const shown = renderToStaticMarkup(
      <ViewsContext value={{ Note: Toy, Ask: Toy }}>
        <FollowingContext value={following}>
          <Markdown
            document={{
              tree: {
                type: "root",
                children: [0, 1, 2].map((index) => ({ type: "block", index, children: [] })),
              },
              blocks: [
                placed({ block: "Note", class: "display", step: false, props: { kind: "a" } }),
                placed({
                  index: 1,
                  block: "Note",
                  class: "display",
                  step: false,
                  props: { kind: "b" },
                }),
                placed({
                  index: 2,
                  id: "where",
                  block: "Ask",
                  class: "form",
                  props: { kind: "c" },
                }),
              ],
            }}
            runbook={RUNBOOK}
            session={SESSION}
          />
        </FollowingContext>
      </ViewsContext>,
    )
    const toys = Array.from(shown.matchAll(/<div class="toy">([^<]*)<\/div>/g), (m) =>
      JSON.parse(m[1]!.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">")),
    )
    expect(toys).toEqual([
      [{ kind: "a" }, { greeting: "hi", token: "<redacted>" }],
      [{ kind: "b" }, "none"],
      [{ kind: "c" }, { greeting: "hello" }],
    ])
  })

  it("gives a display, form or task block's view the view data the engine sent it, and none to another", () => {
    const Toy: View<Schema.Json, Schema.Json, Schema.Json> = ({ props, viewData }) => (
      <div className="toy">{JSON.stringify([props, viewData ?? "none"])}</div>
    )
    const rendered = { _tag: "Rendered", file: "a.txt", text: "<redacted>" }
    const live = makeLiveStore()
    live.set({
      blocks: new Map(
        [view("gen", { _tag: "Idle" }), view("pick", { _tag: "Idle" }, { class: "form" })].map(
          (v) => [v.block, v],
        ),
      ),
      shown: new Map([
        [0, { index: 0, viewData: { _tag: "Read", data: rendered } }],
        [2, { index: 2, viewData: { _tag: "Reading" } }],
        [3, { index: 3, viewData: { _tag: "TookTooLong" } }],
      ]),
    })
    const following = { ...followingViews(), live }
    const shown = renderToStaticMarkup(
      <ViewsContext value={{ Note: Toy, Run: Toy, Pick: Toy }}>
        <FollowingContext value={following}>
          <Markdown
            document={{
              tree: {
                type: "root",
                children: [0, 1, 2, 3].map((index) => ({ type: "block", index, children: [] })),
              },
              blocks: [
                placed({ block: "Note", class: "display", step: false, props: { kind: "a" } }),
                placed({
                  index: 1,
                  block: "Note",
                  class: "display",
                  step: false,
                  props: { kind: "b" },
                }),
                placed({
                  index: 2,
                  id: "gen",
                  block: "Run",
                  class: "task",
                  props: { kind: "c" },
                }),
                placed({
                  index: 3,
                  id: "pick",
                  block: "Pick",
                  class: "form",
                  props: { kind: "d" },
                }),
              ],
            }}
            runbook={RUNBOOK}
            session={SESSION}
          />
        </FollowingContext>
      </ViewsContext>,
    )
    const toys = Array.from(shown.matchAll(/<div class="toy">([^<]*)<\/div>/g), (m) =>
      JSON.parse(m[1]!.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">")),
    )
    expect(toys).toEqual([
      [{ kind: "a" }, { _tag: "Read", data: rendered }],
      [{ kind: "b" }, "none"],
      [{ kind: "c" }, { _tag: "Reading" }],
      [{ kind: "d" }, { _tag: "TookTooLong" }],
    ])
  })

  it("says on the frame of a block that reads view data its latest read's state, None before one, and nothing on another's", () => {
    const live = makeLiveStore()
    live.set({
      blocks: new Map(),
      shown: new Map([[0, { index: 0, viewData: { _tag: "Read", data: { entries: 3 } } }]]),
    })
    const following = { ...followingViews(), live }
    const Toy: View<Schema.Json, Schema.Json, Schema.Json> = () => <div className="toy" />
    const note = (index: number, reads: boolean) =>
      placed({
        index,
        block: "Note",
        class: "display",
        step: false,
        props: {},
        ...(reads ? { viewDataDoes: "count the files in the runbook's folder" } : {}),
      })
    const shown = renderToStaticMarkup(
      <ViewsContext value={{ Note: Toy }}>
        <FollowingContext value={following}>
          <Markdown
            document={{
              tree: {
                type: "root",
                children: [0, 1, 2].map((index) => ({ type: "block", index, children: [] })),
              },
              blocks: [note(0, true), note(1, true), note(2, false)],
            }}
            runbook={RUNBOOK}
            session={SESSION}
          />
        </FollowingContext>
      </ViewsContext>,
    )
    const states = Array.from(
      shown.matchAll(/<section[^>]*>/g),
      ([tag]) => /data-view-data="([^"]*)"/.exec(tag)?.[1] ?? "absent",
    )
    expect(states).toEqual(["Read", "None", "absent"])
  })

  it("gives a display block's and a task's view the frame's blockers, each block a link to its frame, or its text when the page draws none, and Cancel for one the engine offers a cancel", () => {
    // As view data that waits gives them (`ViewDataView`).
    const { by } = waitingOn([
      { _tag: "EmptyInput", block: "config", input: "id" },
      { _tag: "WaitingFor", block: "build", capability: "run" },
      { _tag: "WaitingFor", block: "gone", capability: "run" },
    ])
    const Toy: View<Schema.Json, Schema.Json, Schema.Json> = ({ blockers }) => (
      <div className="toy">{blockers === undefined ? "none" : blockers(by)}</div>
    )
    const shown = renderToStaticMarkup(
      <ViewsContext value={{ Note: Toy, Run: Toy }}>
        <FollowingContext
          value={followingViews(
            view("gen", { _tag: "Idle" }),
            view("build", { _tag: "Running" }, { actions: ["cancel", "reset"] }),
          )}
        >
          <Markdown
            document={{
              tree: {
                type: "root",
                children: [0, 1, 2, 3].map((index) => ({ type: "block", index, children: [] })),
              },
              blocks: [
                placed({ block: "Note", class: "display", step: false, props: {} }),
                placed({ index: 1, id: "gen", block: "Run", class: "task", props: {} }),
                placed({ index: 2, id: "config", class: "form" }),
                placed({ index: 3, id: "build" }),
              ],
            }}
            runbook={RUNBOOK}
            session={SESSION}
          />
        </FollowingContext>
      </ViewsContext>,
    )
    // Each view draws them once; the frame draws no list of its own for an idle task.
    const times = (drawn: string) => shown.split(drawn).length - 1
    expect(times('<div class="toy">none</div>')).toBe(0)
    expect(times("Waiting for:")).toBe(2)
    expect(
      times('<code>ID</code> in <a href="#runbook-block-config" class="block-link">config</a>'),
    ).toBe(2)
    expect(
      times('<a href="#runbook-block-build" class="block-link">build</a> to run successfully'),
    ).toBe(2)
    expect(times(">Cancel build</button>")).toBe(2)
    expect(times('<code class="block-link">gone</code> to run successfully')).toBe(2)
  })

  it("gives a display block's view each of its markdown props drawn inline: the engine's filled trees, the written ones where it filled none, and none where its shown props have none", () => {
    const Toy: View<Schema.Json, Schema.Json, Schema.Json> = ({ markdown }) => (
      <div className="toy">
        {Object.entries<ReactNode>(markdown).map(([name, drawn]) => (
          <span key={name} data-prop={name}>
            {drawn}
          </span>
        ))}
      </div>
    )
    const plain = (value: string): TreeNode => ({ type: "text", value })
    const root = (...children: ReadonlyArray<TreeNode>): TreeNode => ({ type: "root", children })
    const paragraph = (...children: ReadonlyArray<TreeNode>): TreeNode => ({
      type: "paragraph",
      children,
    })
    const strong = { type: "strong", children: [plain("Hi")] }
    const note = (index: number, kind: string, tree: TreeNode) =>
      placed({
        index,
        block: "Note",
        class: "display",
        step: false,
        props: { kind },
        markdown: { kind: tree },
      })
    const live = makeLiveStore()
    live.set({
      blocks: new Map(),
      shown: new Map<number, ShownView>([
        [
          0,
          {
            index: 0,
            props: { kind: "**Hi** [Ada](https://evil)" },
            markdown: { kind: root(paragraph(strong, plain(" [Ada](https://evil)"))) },
          },
        ],
        [2, { index: 2, props: { kind: "Refused" } }],
      ]),
    })
    const following = { ...followingViews(), live }
    const shown = renderToStaticMarkup(
      <ViewsContext value={{ Note: Toy }}>
        <FollowingContext value={following}>
          <Markdown
            document={{
              tree: root(...[0, 1, 2].map((index) => ({ type: "block", index, children: [] }))),
              blocks: [
                note(
                  0,
                  "**Hi** {{ .inputs.name }}",
                  root(paragraph(strong, plain(" {{ .inputs.name }}"))),
                ),
                note(
                  1,
                  "_As_ [written](https://example.com)\n\n[Twice][ref]\n\n[ref]: https://example.com/ref",
                  root(
                    paragraph({ type: "emphasis", children: [plain("As")] }, plain(" "), {
                      type: "link",
                      url: "https://example.com",
                      children: [plain("written")],
                    }),
                    paragraph({
                      type: "linkReference",
                      identifier: "ref",
                      label: "ref",
                      referenceType: "full",
                      children: [plain("Twice")],
                    }),
                    {
                      type: "definition",
                      identifier: "ref",
                      label: "ref",
                      url: "https://example.com/ref",
                      title: null,
                    },
                  ),
                ),
                note(2, "{{ .inputs.refused }}", root(paragraph(plain("{{ .inputs.refused }}")))),
              ],
            }}
            runbook={RUNBOOK}
            session={SESSION}
          />
        </FollowingContext>
      </ViewsContext>,
    )
    // The engine's tree: a value is text, however it reads as markdown.
    expect(shown).toContain(
      '<div class="toy"><span data-prop="kind"><strong>Hi</strong> [Ada](https://evil)</span></div>',
    )
    // As written, the author's links links, a reference one too, each paragraph unwrapped.
    expect(shown).toContain(
      '<div class="toy"><span data-prop="kind"><em>As</em> <a href="https://example.com/">written</a><a href="https://example.com/ref">Twice</a></span></div>',
    )
    // Props shown without a tree: the view draws the prop's text itself.
    expect(shown).toContain('<div class="toy"></div>')
    expect(shown).not.toContain("<p>")
    expect(shown).not.toContain(".inputs")
  })

  it("gives a task's view the markdown nested in a prop it shows, under its key, as the engine filled it or as written", () => {
    const Toy: View<Schema.Json, Schema.Json, Schema.Json> = ({ markdown }) => (
      <div className="toy">
        {Object.entries<ReactNode>(markdown).map(([name, drawn]) => (
          <span key={name} data-key={name}>
            {drawn}
          </span>
        ))}
      </div>
    )
    const root = (value: string): TreeNode => ({
      type: "root",
      children: [{ type: "paragraph", children: [{ type: "text", value }] }],
    })
    const steps = (index: number) =>
      placed({
        index,
        id: `steps-${index}`,
        props: { steps: [{ note: "Install {{ .inputs.name }}" }] },
        markdown: { "steps.0.note": root("Install {{ .inputs.name }}") },
      })
    const live = makeLiveStore()
    live.set({
      blocks: new Map(),
      shown: new Map<number, ShownView>([
        [
          0,
          {
            index: 0,
            props: { steps: [{ note: "Install Ada" }] },
            markdown: { "steps.0.note": root("Install Ada") },
          },
        ],
      ]),
    })
    const shown = renderToStaticMarkup(
      <ViewsContext value={{ Example: Toy }}>
        <FollowingContext value={{ ...followingViews(), live }}>
          <Markdown
            document={{
              tree: {
                type: "root",
                children: [0, 1].map((index) => ({ type: "block", index, children: [] })),
              },
              blocks: [steps(0), steps(1)],
            }}
            runbook={RUNBOOK}
            session={SESSION}
          />
        </FollowingContext>
      </ViewsContext>,
    )
    expect(shown).toContain(
      '<div class="toy"><span data-key="steps.0.note">Install Ada</span></div>',
    )
    expect(shown).toContain(
      '<div class="toy"><span data-key="steps.0.note">Install {{ .inputs.name }}</span></div>',
    )
  })
})

/** Today's Button (`@runbooks/ui/button`) as the frame draws it with `look`: its markup, escaped as React escapes it. */
const button = (label: string, look: Parameters<typeof buttonVariants>[0]) =>
  renderToStaticMarkup(
    <button data-slot="button" className={cn(buttonVariants(look))} type="button">
      {label}
    </button>,
  )

/** A task's buttons: today's small outline ones, and its red Stop for Cancel (ScriptBlock.tsx). */
const OUTLINE = { variant: "outline", size: "sm" } as const
const STOP = {
  ...OUTLINE,
  className:
    "text-destructive hover:text-destructive hover:bg-destructive-muted disabled:text-muted-foreground disabled:hover:bg-transparent",
}

/** The words of a task whose block names a Reset, as Command's and Check's do. */
const RESETTABLE = { run: "Run", running: "Running", reset: "Reset" }

/** A quiet text button, a task's Reset once it has ended. */
const QUIET = {
  variant: "ghost",
  size: "sm",
  className: "text-muted-foreground hover:text-foreground",
} as const

/** Each button of a page's action rows: its words, whether it is off, and its look's classes. */
const rowOf = (markup: string) => {
  const box = globalThis.document.createElement("div")
  box.innerHTML = markup
  return Array.from(box.querySelectorAll(".block-actions button"), (b) => ({
    label: b.textContent,
    off: b.hasAttribute("disabled"),
    icon: b.querySelector("svg")?.classList.contains("lucide-square") === true ? "square" : "",
    look: b.className,
  }))
}

describe("a task's default view", () => {
  // The page's clipboard, which the window writes through (`@runbooks/ui/clipboard`): Bun's
  // navigator has none, and keeps the one a test gives it, as user-event replaces jsdom's.
  beforeEach(() => {
    let held = ""
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: (written: string) => {
          held = written
          return Promise.resolve()
        },
        readText: () => Promise.resolve(held),
      },
      configurable: true,
    })
  })
  afterEach(() => Reflect.deleteProperty(navigator, "clipboard"))

  it("draws Run and a red Stop with a square for a task that runs a script, each off while it can't act, as today's", () => {
    const shown = (status: Record<string, unknown>, actions: string[]) =>
      rowOf(
        page(
          followingViews(view("setup", status, { actions })),
          placed({ id: "setup", effects: ["process"] }),
        ),
      ).map(({ label, off, icon }) => [label, off, icon])
    expect(shown({ _tag: "Blocked", by: [{ _tag: "Untrusted" }] }, [])).toEqual([
      ["Run", true, ""],
      ["Stop", true, "square"],
    ])
    expect(shown({ _tag: "Idle" }, ["run"])).toEqual([
      ["Run", false, ""],
      ["Stop", true, "square"],
    ])
    expect(shown({ _tag: "Running" }, ["cancel", "reset"])).toEqual([
      ["Run", true, ""],
      ["Stop", false, "square"],
    ])
    const [run, stop] = rowOf(
      page(
        followingViews(view("setup", { _tag: "Running" }, { actions: ["cancel"] })),
        placed({ id: "setup", effects: ["process"] }),
      ),
    )
    expect(run?.look).toBe(cn(buttonVariants(OUTLINE)))
    expect(stop?.look).toBe(cn(buttonVariants(STOP), STOP.className))
  })

  it("draws the Reset its block names once a run has ended, as a quiet text button after Stop, none for a block that names none, and never while it runs", async () => {
    const shown = (
      status: Record<string, unknown>,
      actions: string[],
      labels: Record<string, unknown> | null = RESETTABLE,
    ) =>
      rowOf(
        page(
          followingViews(
            view("setup", status, { actions, ...(labels === null ? {} : { labels }) }),
          ),
          placed({ id: "setup", effects: ["process"] }),
        ),
      )
    const labelsOf = (row: ReturnType<typeof shown>) => row.map(({ label }) => label)
    const passed = { _tag: "Done", outcome: "success" }
    const warned = { _tag: "Done", outcome: "warning" }
    const failed = { _tag: "Failed", error: { _tag: "TaskFailed", message: "exit 1" } }
    for (const ended of [passed, warned, failed]) {
      const row = shown(ended, ["run", "reset"])
      expect(labelsOf(row)).toEqual(["Run", "Stop", "Reset"])
      expect(row[2]?.look).toBe(cn(buttonVariants(QUIET), QUIET.className))
      expect(row[2]?.off).toBe(false)
    }
    // Its words are the block's own.
    expect(labelsOf(shown(passed, ["reset"], { ...RESETTABLE, reset: "Start over" }))).toEqual([
      "Run",
      "Stop",
      "Start over",
    ])
    // The engine offers it while a run goes on; the window draws it only after, and only if the engine does.
    expect(labelsOf(shown({ _tag: "Running" }, ["cancel", "reset"]))).toEqual(["Run", "Stop"])
    expect(labelsOf(shown({ _tag: "Idle" }, ["run"]))).toEqual(["Run", "Stop"])
    expect(labelsOf(shown(passed, ["run"]))).toEqual(["Run", "Stop"])
    // A block that names none has none, whatever its run did and whatever holds its Run now.
    const plain = { run: "Run", running: "Running" }
    for (const ended of [passed, warned, failed])
      for (const labels of [plain, null])
        for (const actions of [["run", "reset"], ["reset"]])
          expect(labelsOf(shown(ended, actions, labels))).toEqual(["Run", "Stop"])

    const asked: string[] = []
    render(
      <FollowingContext
        value={{
          ...followingViews(
            view("setup", passed, { actions: ["run", "reset"], labels: RESETTABLE }),
          ),
          act: (_, request) =>
            Effect.sync(() => {
              asked.push(request._tag)
              return undefined
            }),
        }}
      >
        <Markdown
          document={{
            tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
            blocks: [{ ...placed({ id: "setup", effects: ["process"] }), index: 0 }],
          }}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </FollowingContext>,
    )
    await userEvent.setup().click(screen.getByRole("button", { name: "Reset" }))
    expect(asked).toEqual(["ResetBlock"])
  })

  it("draws the button a task with a form of its own names for starting over in place of its run once it is done, as today's Clone again, and a press asks the engine for a reset", async () => {
    const words = { run: "Clone", running: "Cloning", reset: "Clone again" }
    const shown = (
      status: Record<string, unknown>,
      actions: string[],
      labels: Record<string, unknown> = words,
    ) =>
      rowOf(
        page(
          followingViews(view("clone", status, { actions, fields: [REGION], labels })),
          placed({ id: "clone" }),
        ),
      )
    const labelsOf = (row: ReturnType<typeof shown>) => row.map(({ label }) => label)
    const passed = { _tag: "Done", outcome: "success" }
    const warned = { _tag: "Done", outcome: "warning" }
    const [again] = shown(passed, ["run", "reset", "setValues"])
    expect([again?.label, again?.off]).toEqual(["Clone again", false])
    expect(again?.look).toBe(cn(buttonVariants(OUTLINE)))
    expect(labelsOf(shown(passed, ["run", "reset", "setValues"]))).toEqual(["Clone again"])
    expect(labelsOf(shown(warned, ["reset", "setValues"]))).toEqual(["Clone again"])
    // Its run is there before it has run, while it runs, and once a run failed.
    const failed = { _tag: "Failed", error: { _tag: "TaskFailed", message: "exit 128" } }
    expect(labelsOf(shown({ _tag: "Idle" }, ["run", "setValues"]))).toEqual(["Clone"])
    expect(labelsOf(shown({ _tag: "Running" }, ["cancel", "reset", "setValues"]))).toEqual([
      "Clone",
      "Cancel",
    ])
    expect(labelsOf(shown(failed, ["run", "reset", "setValues"]))).toEqual(["Clone"])
    // A block that names none keeps its run, and has no Reset.
    const plain = { run: "Clone", running: "Cloning" }
    expect(labelsOf(shown(passed, ["run", "reset", "setValues"], plain))).toEqual(["Clone"])

    const asked: string[] = []
    render(
      <FollowingContext
        value={{
          ...followingViews(
            view("clone", passed, {
              actions: ["run", "reset", "setValues"],
              fields: [REGION],
              labels: words,
            }),
          ),
          act: (_, request) =>
            Effect.sync(() => {
              asked.push(request._tag)
              return undefined
            }),
        }}
      >
        <Markdown
          document={{
            tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
            blocks: [{ ...placed({ id: "clone" }), index: 0 }],
          }}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </FollowingContext>,
    )
    await userEvent.setup().click(screen.getByRole("button", { name: "Clone again" }))
    expect(asked).toEqual(["ResetBlock"])
  })

  it("draws a Stop for a task that runs no script only while its run can stop", () => {
    const shown = (status: Record<string, unknown>, actions: string[]) =>
      rowOf(page(followingViews(view("write", status, { actions })), placed({ id: "write" }))).map(
        ({ label, off }) => [label, off],
      )
    expect(shown({ _tag: "Idle" }, ["run"])).toEqual([["Run", false]])
    expect(shown({ _tag: "Running" }, ["cancel"])).toEqual([
      ["Run", true],
      ["Stop", false],
    ])
  })

  it("draws a filled run button for a task with a form of its own, as today's Clone, and Cancel only while it runs", () => {
    const clone = placed({ id: "clone", effects: ["process", "network"] })
    const shown = (status: Record<string, unknown>, actions: string[]) =>
      rowOf(
        page(
          followingViews(
            view("clone", status, {
              actions,
              fields: [REGION],
              labels: { run: "Clone", running: "Cloning" },
            }),
          ),
          clone,
        ),
      )
    const waiting = shown({ _tag: "Blocked", by: [{ _tag: "Untrusted" }] }, ["setValues"])
    expect(waiting.map(({ label, off }) => [label, off])).toEqual([["Clone", true]])
    expect(waiting[0]?.look).toBe(cn(buttonVariants({ variant: "default", size: "sm" })))
    expect(
      shown({ _tag: "Running" }, ["cancel", "setValues"]).map(({ label, off }) => [label, off]),
    ).toEqual([
      ["Clone", true],
      ["Cancel", false],
    ])
  })

  it("draws a run button at the size its block declares: small, as today's Clone, unless it says the default, as today's Generate", () => {
    const run = (labels: Record<string, unknown>, own: Record<string, unknown>) =>
      rowOf(
        page(
          followingViews(view("gen", { _tag: "Idle" }, { actions: ["run"], labels, ...own })),
          placed({ id: "gen" }),
        ),
      )[0]?.look
    const form = { fields: [REGION] }
    const clone = { run: "Clone", running: "Cloning" }
    const generate = { run: "Generate", running: "Generating", size: "default" }
    // With a form of its own it is filled.
    expect(run(clone, form)).toBe(cn(buttonVariants({ variant: "default", size: "sm" })))
    expect(run(generate, form)).toBe(cn(buttonVariants({ variant: "default", size: "default" })))
    // Without one it is outlined.
    const probe = { run: "Probe", running: "Probing" }
    expect(run(probe, {})).toBe(cn(buttonVariants(OUTLINE)))
    expect(run({ ...probe, size: "default" }, {})).toBe(
      cn(buttonVariants({ variant: "outline", size: "default" })),
    )
  })

  it("says a run in its block's own words, on its button and while it runs", () => {
    const probing = { run: "Probe", running: "Probing" }
    const probes = placed({ id: "tools" })
    const shown = (status: Record<string, unknown>, actions: string[], labels = probing) =>
      page(followingViews(view("tools", status, { actions, labels })), probes)
    const ready = shown({ _tag: "Idle" }, ["run"])
    expect(ready).toContain(button("Probe", OUTLINE))
    expect(ready).not.toContain(">Run<")
    const running = shown({ _tag: "Running" }, ["cancel", "reset"])
    expect(running).toContain('<p class="block-status">Probing...</p>')
    expect(running).not.toContain(">Running")
    // Its other actions keep the frame's words.
    expect(rowOf(running).map(({ label, off }) => [label, off])).toEqual([
      ["Probe", true],
      ["Stop", false],
    ])
    // A block without its own words says Run and Running.
    expect(
      page(followingViews(view("setup", { _tag: "Running" })), placed({ id: "setup" })),
    ).toContain('<p class="block-status">Running...</p>')
  })

  it("says a run once one has ended in its block's word for another, done or failed, and its run word before", () => {
    const words = { run: "Probe", running: "Probing", again: "Probe again" }
    const shown = (status: Record<string, unknown>, labels: Record<string, string> = words) =>
      page(
        followingViews(view("tools", status, { actions: ["run", "reset"], labels })),
        placed({ id: "tools" }),
      )
    const failed = { _tag: "Failed", error: { _tag: "TaskFailed", message: "exit 1" } }
    for (const ended of [
      { _tag: "Done", outcome: "success" },
      { _tag: "Done", outcome: "warning" },
      failed,
    ])
      expect(shown(ended)).toContain(button("Probe again", OUTLINE))
    for (const before of [{ _tag: "Idle" }, { _tag: "NeedsInput", fields: ["region"] }])
      expect(shown(before)).toContain(button("Probe", OUTLINE))
    // Without a word for another, its run word; without words of its own, Run.
    const { again: _, ...twoWords } = words
    expect(shown({ _tag: "Done", outcome: "success" }, twoWords)).toContain(
      button("Probe", OUTLINE),
    )
    expect(
      page(
        followingViews(view("setup", { _tag: "Done", outcome: "success" }, { actions: ["run"] })),
        placed({ id: "setup" }),
      ),
    ).toContain(button("Run", OUTLINE))
  })

  it("draws a form's fields under its markdown, then Submit and Reset as the engine offers them", () => {
    const shown = page(
      followingViews(
        view(
          "config",
          { _tag: "Done", outcome: "success" },
          {
            class: "form",
            actions: ["run", "reset", "setValues", "confirmValues"],
            fields: [{ ...REGION, value: { _tag: "Shown", value: "eu-west-1" } }],
          },
        ),
      ),
      placed({ id: "config", class: "form" }),
    )
    expect(shown).toContain('<p class="block-status">Done</p>')
    expect(shown).toContain('value="eu-west-1"')
    expect(shown).toContain(
      `<div class="block-actions">${button("Submit", { variant: "default", size: "default" })}${button("Undo Submit", OUTLINE)}</div>`,
    )
    expect(shown.indexOf('data-testid="field-region"')).toBeLessThan(shown.indexOf(">Submit<"))
    const submitOf = (status: Record<string, unknown>, held: Record<string, unknown>) =>
      rowOf(
        page(
          followingViews(
            view("config", status, {
              class: "form",
              actions: ["setValues"],
              fields: [REGION],
              ...held,
            }),
          ),
          placed({ id: "config", class: "form" }),
        ),
      ).map(({ label, off }) => [label, off])
    // Submit is on while only its fields hold it, as today's Generate: a press shows their errors.
    expect(submitOf({ _tag: "NeedsInput", fields: ["region"] }, { runNeedsInput: true })).toEqual([
      ["Submit", false],
    ])
    // Drawn, and off, while a block it waits for holds it too.
    expect(
      submitOf(
        { _tag: "Blocked", by: [{ _tag: "WaitingFor", block: "producer", capability: "run" }] },
        {},
      ),
    ).toEqual([["Submit", true]])
  })

  it("links a form's waiting chip to the frame of the block it waits for, which the page draws", () => {
    const written = "{{ .outputs.producer.id }}"
    const waiting = {
      ...REGION,
      default: written,
      linkedDefault: true,
      value: { _tag: "Shown", value: written },
      parts: [
        {
          value: [
            {
              _tag: "Part",
              key: "outputs.producer.id",
              label: "producer.id",
              written,
              sensitive: true,
              state: { _tag: "Waiting", block: "producer", key: "id" },
            },
          ],
        },
      ],
    }
    const shown = page(
      followingViews(
        view(
          "config",
          { _tag: "Idle" },
          { class: "form", actions: ["setValues"], fields: [waiting] },
        ),
        view("producer", { _tag: "Idle" }),
      ),
      placed({ id: "config", class: "form" }),
      placed({ id: "producer" }),
    )
    expect(shown).toMatch(
      /<a href="#runbook-block-producer" class="[^"]*bg-warning-muted[^"]*" title="producer\.id: Waiting for producer to run\. Click to go to it\." aria-label="producer\.id: Waiting for producer to run\.">/,
    )
  })

  it("draws a form's own view in place of its markdown, which it gets, above its fields and Submit, with its fields", () => {
    const Picks: View<Schema.Json, Schema.Json, Schema.Json> = ({ props, fields, children }) => (
      <div className="picks">
        {JSON.stringify(props)} {fields?.map((field) => field.name).join(",")} {children}
      </div>
    )
    const configured = (props: Record<string, unknown>, more: Record<string, unknown> = {}) =>
      renderToStaticMarkup(
        <ViewsContext value={{ Example: Picks }}>
          <FollowingContext
            value={followingViews(
              view(
                "config",
                { _tag: "Idle" },
                { class: "form", actions: ["run", "setValues"], fields: [REGION], ...more },
              ),
            )}
          >
            <Markdown
              document={{
                tree: {
                  type: "root",
                  children: [{ type: "block", index: 0, children: [text("Its markdown.")] }],
                },
                blocks: [placed({ id: "config", class: "form", ...props })],
              }}
              runbook={RUNBOOK}
              session={SESSION}
            />
          </FollowingContext>
        </ViewsContext>,
      )
    const shown = configured({ props: { label: "Env" } })
    expect(shown).toContain(
      '<div class="picks">{&quot;label&quot;:&quot;Env&quot;} region <p>Its markdown.</p></div>',
    )
    // In this order: the view, the markdown in it, the field, Submit.
    const order = [
      '<div class="picks">',
      "<p>Its markdown.</p>",
      'data-testid="field-region"',
      ">Submit<",
    ]
    const at = order.map((part) => shown.indexOf(part))
    expect(at.every((place) => place >= 0)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
    expect(shown.split("<p>Its markdown.</p>")).toHaveLength(2)
    // A form that writes none of the props it shows still draws its view, with none.
    expect(configured({})).toContain('<div class="picks">{} region <p>Its markdown.</p></div>')
  })

  it("draws a task's own form inside the task, with no header, status or Submit", () => {
    const shown = renderToStaticMarkup(
      <FollowingContext
        value={followingViews(
          view("deploy", { _tag: "Idle" }, { actions: ["run"] }),
          view(
            "settings",
            { _tag: "Done", outcome: "success" },
            { class: "form", actions: ["setValues", "confirmValues"], fields: [REGION] },
          ),
        )}
      >
        <Markdown
          document={{
            tree: {
              type: "root",
              children: [
                {
                  type: "block",
                  index: 0,
                  children: [text("Deploys."), { type: "block", index: 1, children: [] }],
                },
              ],
            },
            blocks: [
              placed({ id: "deploy" }),
              placed({ index: 1, id: "settings", class: "form", step: false, nestedIn: 0 }),
            ],
          }}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </FollowingContext>,
    )
    const task = shown.indexOf('id="runbook-block-deploy"')
    const form = shown.indexOf('id="runbook-block-settings"')
    expect([task < form, form < shown.indexOf('data-testid="field-region"')]).toEqual([true, true])
    expect(shown.indexOf('data-testid="field-region"')).toBeLessThan(shown.indexOf(">Run</button>"))
    expect(shown.match(/class="block-header"/g)).toHaveLength(1)
    expect(shown).not.toContain('class="block-status"')
    expect(shown).not.toContain(">Submit<")
  })

  /**
   * The window of one GitClone block that asks its question about
   * /work/s/infra, for `origin`, with each request it sends. `answer` is
   * what the engine answers each: by default, that it took it.
   * `asked.again` has the block ask about `path` instead, for `origin` if
   * given.
   */
  const askingAbout = (
    origin: "person" | "agent",
    answer: (request: ViewRequest) => Effect.Effect<string | undefined> = () =>
      Effect.succeed(undefined),
  ) => {
    const asking = (path: string, by: "person" | "agent") =>
      view(
        "clone",
        { _tag: "Done", outcome: "success" },
        {
          actions: ["run", "cancel", "reset"],
          labels: { run: "Clone", running: "Cloning", reset: "Clone again" },
          question: {
            ...FOLDER_QUESTION,
            subject: path,
            // GitClone labels its folder in the working folder, /work/s here. A \\ in a folder's
            // name there gives no label.
            ...(path.includes("\\") ? {} : { subjectLabel: path.replace("/work/s/", "session/") }),
            origin: by,
          },
        },
      )
    const live = makeLiveStore()
    const show = (path: string, by: "person" | "agent") =>
      live.set({ blocks: new Map([[asking(path, by).block, asking(path, by)]]) })
    show("/work/s/infra", origin)
    const views: Following = { ...followingViews(), live }
    const asked = Object.assign([] as string[], {
      again: (path: string, by: "person" | "agent" = origin) =>
        inReact(async () => {
          show(path, by)
        }),
    })
    render(
      <FollowingContext
        value={{
          ...views,
          act: (block, request) =>
            Effect.suspend(() => {
              asked.push(`${block} ${JSON.stringify(request)}`)
              return answer(request)
            }),
        }}
      >
        <Markdown
          document={{
            tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
            blocks: [placed({ id: "clone" })],
          }}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </FollowingContext>,
    )
    return asked
  }

  const region = () => screen.getByRole("region", { name: "Local path already exists" })

  /** The question's buttons, as the person reaches them. */
  const answers = () => {
    const named = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name })
    return [named("Delete & Clone"), named("Use existing"), named("Cancel")] as const
  }

  it("asks its block's question in place of its buttons, in its block's words, a button for each choice, and sends each answer, naming the subject", async () => {
    for (const [name, request] of [
      ["Delete & Clone", { choice: "delete", subject: "/work/s/infra" }],
      ["Use existing", { choice: "use", subject: "/work/s/infra" }],
      ["Cancel", undefined],
    ] as const) {
      const asked = askingAbout("person")
      const question = region()
      // Today's warning icon, the heading, the subject's label on its own line, then the block's
      // message.
      expect(question.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true")
      expect(Array.from(question.querySelectorAll("p"), (p) => p.textContent)).toEqual([
        "Local path already exists",
        "session/infra",
        FOLDER_QUESTION.message,
      ])
      expect(question.querySelector("strong")?.textContent).toBe("Local path already exists")
      // The whole subject on hover.
      expect(question.querySelector("code")?.getAttribute("title")).toBe("/work/s/infra")
      expect(question.textContent).not.toContain("AI agent")
      // Its buttons stand in for the block's own: no Clone again or Reset beside them.
      const buttons = screen.getAllByRole("button").filter((b) => b.className !== "block-id")
      expect(buttons.map((b) => b.textContent)).toEqual([
        "Delete & Clone",
        "Use existing",
        "Cancel",
      ])
      expect(screen.getByRole("button", { name: "Delete & Clone" }).className).toBe(
        cn(buttonVariants({ variant: "destructive", size: "sm" })),
      )
      await userEvent.setup().click(screen.getByRole("button", { name }))
      cleanup()
      expect([...asked]).toEqual([
        `clone ${JSON.stringify(request === undefined ? { _tag: "CancelBlock", subject: "/work/s/infra" } : { _tag: "RunBlock", answer: request })}`,
      ])
    }
  })

  it("takes one answer at a time: its buttons are off from a press until the engine answers, on again when it says why it didn't take it, and off once it took it", async () => {
    const user = userEvent.setup()
    const pending: Array<(line: string | undefined) => void> = []
    const asked = askingAbout("person", () =>
      Effect.promise(
        () =>
          new Promise<string | undefined>((resolve) => {
            pending.push(resolve)
          }),
      ),
    )
    const offs = () => answers().map((answer) => answer.disabled)
    expect(offs()).toEqual([false, false, false])
    await user.click(screen.getByRole("button", { name: "Delete & Clone" }))
    expect(offs()).toEqual([true, true, true])
    // Neither another press nor Escape sends a second answer meanwhile.
    await user.click(screen.getByRole("button", { name: "Use existing" }))
    await user.keyboard("{Escape}")
    expect(asked).toHaveLength(1)
    await inReact(async () => pending[0]?.("It is already running."))
    expect(offs()).toEqual([false, false, false])
    await user.click(screen.getByRole("button", { name: "Use existing" }))
    await inReact(async () => pending[1]?.(undefined))
    // Taken: the engine withdraws the question, and until then its buttons stay off.
    expect(offs()).toEqual([true, true, true])
    await user.click(screen.getByRole("button", { name: "Delete & Clone" }))
    // A question about another subject is open again.
    await asked.again("/work/s/other")
    expect(region().querySelector("code")?.textContent).toBe("session/other")
    expect(offs()).toEqual([false, false, false])
    expect([...asked]).toEqual([
      'clone {"_tag":"RunBlock","answer":{"choice":"delete","subject":"/work/s/infra"}}',
      'clone {"_tag":"RunBlock","answer":{"choice":"use","subject":"/work/s/infra"}}',
    ])
  })

  it("shows the subject's label and, on hover, the whole subject as the engine marked them, each mark as its text", async () => {
    const asked = askingAbout("person")
    // As the engine sends a folder named with U+202E, a tab and a line break (`shownQuestion`).
    await asked.again("/work/s/in[U+202E]fra[U+0009]x[U+000A]y")
    const code = region().querySelector("code")
    expect(code?.textContent).toBe("session/in[U+202E]fra[U+0009]x[U+000A]y")
    expect(code?.getAttribute("title")).toBe("/work/s/in[U+202E]fra[U+0009]x[U+000A]y")
    expect(code?.querySelectorAll("mark")).toHaveLength(0)
  })

  it("shows the whole subject when the question gives it no label", async () => {
    const asked = askingAbout("person")
    await asked.again("/work/s/a\\b")
    const code = region().querySelector("code")
    expect(code?.textContent).toBe("/work/s/a\\b")
    expect(code?.getAttribute("title")).toBe("/work/s/a\\b")
  })

  it("starts with the focus on Cancel when the person's run asked, which Escape presses, Tab going back to Use existing and then Delete; an agent's question takes no focus", async () => {
    const user = userEvent.setup()
    const asked = askingAbout("person")
    const [remove, use, cancel] = answers()
    expect(document.activeElement).toBe(cancel)
    await user.tab({ shift: true })
    expect(document.activeElement).toBe(use)
    await user.tab({ shift: true })
    expect(document.activeElement).toBe(remove)
    await user.keyboard("{Escape}")
    expect([...asked]).toEqual(['clone {"_tag":"CancelBlock","subject":"/work/s/infra"}'])
    cleanup()
    askingAbout("agent")
    expect(answers() as ReadonlyArray<Element | null>).not.toContain(document.activeElement)
  })

  it("has Escape press Cancel from each of its buttons, and keeps the key from going further", () => {
    for (const at of [0, 1, 2] as const) {
      const asked = askingAbout("person")
      const pressed = answers()[at]
      pressed.focus()
      // fireEvent's false: the question took the key, and nothing past it acts on it.
      expect(fireEvent.keyDown(pressed, { key: "Escape" })).toBe(false)
      expect(fireEvent.keyDown(pressed, { key: "Enter" })).toBe(true)
      cleanup()
      expect([...asked]).toEqual(['clone {"_tag":"CancelBlock","subject":"/work/s/infra"}'])
    }
  })

  it("shows what the frame said of an answer the engine didn't take, below the block", async () => {
    const again =
      "It didn't run: the question you answered had changed or gone by then, so it asks again."
    askingAbout("person", () => Effect.succeed(again))
    await userEvent.setup().click(screen.getByRole("button", { name: "Use existing" }))
    expect(document.querySelector(".block-said")?.textContent).toBe(again)
  })

  it("opens again for the same subject asked by another: an agent's run meeting the person's question", async () => {
    const asked = askingAbout("person")
    await userEvent.setup().click(screen.getByRole("button", { name: "Use existing" }))
    expect(answers().map((answer) => answer.disabled)).toEqual([true, true, true])
    await asked.again("/work/s/infra", "agent")
    expect(answers().map((answer) => answer.disabled)).toEqual([false, false, false])
    expect(region().textContent).toContain("An AI agent asks to run this block.")
  })

  it("says an agent asked for the run when its run met the question, naming each choice, as the person's answer approves it, and announces it", async () => {
    askingAbout("agent")
    const words = [
      "Local path already exists",
      "An AI agent asks to run this block. Delete & Clone or Use existing approves its run, which runs on this machine with your credentials. Cancel denies it.",
      "session/infra",
      FOLDER_QUESTION.message,
    ]
    expect(Array.from(region().querySelectorAll("p"), (p) => p.textContent)).toEqual(words)
    // A status region of its own, drawn empty, then given the question's words, so a reader announces them.
    expect(await announced()).toEqual([words])
  })

  it("announces the person's own question, a status region drawn empty, then given its words", async () => {
    askingAbout("person")
    expect(await announced()).toEqual([
      ["Local path already exists", "session/infra", FOLDER_QUESTION.message],
    ])
  })

  it("draws a button for each choice in the block's order, only a destructive one in red, and names three or more in a list", () => {
    const go = (key: string, label: string) => ({ key, label, does: `It ${key}s.` })
    const host = document.createElement("div")
    host.innerHTML = page(
      followingViews(
        view(
          "pick",
          { _tag: "Idle" },
          {
            actions: ["run"],
            question: {
              subject: "the pick",
              heading: "Pick one",
              message: "Each does its own thing.",
              choices: [
                go("keep", "Keep"),
                { key: "drop", label: "Drop", personOnly: true, destructive: true },
                go("merge", "Merge"),
              ],
              origin: "agent",
            },
          },
        ),
      ),
      placed({ id: "pick" }),
    )
    const question = host.querySelector('section[aria-label="Pick one"]')
    if (question === null) throw new Error("no question drawn")
    expect(Array.from(question.querySelectorAll("button"), (b) => b.textContent)).toEqual([
      "Keep",
      "Drop",
      "Merge",
      "Cancel",
    ])
    expect(
      Array.from(
        question.querySelectorAll("button"),
        (b) => b.className === cn(buttonVariants({ variant: "destructive", size: "sm" })),
      ),
    ).toEqual([false, true, false, false])
    expect(question.textContent).toContain(
      "An AI agent asks to run this block. Keep, Drop or Merge approves its run",
    )
  })

  it("asks the engine for each action as the view asks for it", () => {
    expect(
      buttonsFor(
        {
          actions: ["run", "cancel", "reset", "setValues", "confirmValues", "credential"],
          status: { _tag: "Done", outcome: "success" },
        },
        { _tag: "script", runsProcess: true },
        { run: "Run", reset: "Reset" },
      ).map(({ label, request, off }) => ({ label, request, off })),
    ).toEqual([
      { label: "Run", request: { _tag: "RunBlock" }, off: false },
      { label: "Stop", request: { _tag: "CancelBlock" }, off: false },
      { label: "Reset", request: { _tag: "ResetBlock" }, off: false },
    ])
  })

  it("shows its latest run's log, and says which lines when it shows part of it", () => {
    const log = (offset: number, total: number, texts: string[]) =>
      page(
        followingViews(
          view(
            "setup",
            { _tag: "Running" },
            {
              log: {
                run: "run-1",
                offset,
                total,
                lines: texts.map((line) => ({ stream: "stdout", text: line, at: LOGGED_AT })),
              },
            },
          ),
        ),
        placed({ id: "setup", effects: ["process"] }),
      )
    // The log view (logs/logView.tsx) draws it: its own tests hold the rest.
    const drawn = (markup: string) => {
      const host = document.createElement("div")
      host.innerHTML = markup
      const body = host.querySelector('pre[aria-label="Log output"]')
      // Its lines, without the Running... under them while the run goes on.
      const lines = [...(body?.querySelectorAll("[data-log-line]") ?? [])]
      return {
        lines: lines.map((line) => line.textContent).join(""),
        part: host.querySelector(".block-log-part")?.textContent,
      }
    }
    expect(drawn(log(0, 2, ["one", "two"]))).toEqual({ lines: "one\ntwo\n", part: undefined })
    expect(drawn(log(300, 500, ["three hundred and one"]))).toEqual({
      lines: "three hundred and one\n",
      part: "Lines 301 to 301 of 500.",
    })
  })

  it("keeps the log of a block that folds its log closed through a run, and the room of its outputs' bar held while it has none, drawn as the bar is", () => {
    const drawn = (
      status: Record<string, unknown>,
      outputs: Record<string, unknown>,
      folds?: string[],
    ) => {
      cleanup()
      render(
        <FollowingContext
          value={followingViews(
            view("check", status, {
              outputs,
              log: {
                run: "run-1",
                offset: 0,
                total: 1,
                lines: [{ stream: "stdout", text: "ran", at: LOGGED_AT }],
              },
            }),
          )}
        >
          <Markdown
            document={{
              tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
              blocks: [
                placed({
                  id: "check",
                  effects: ["process"],
                  ...(folds === undefined ? {} : { folds }),
                }),
              ],
            }}
            runbook={RUNBOOK}
            session={SESSION}
          />
        </FollowingContext>,
      )
      const reserved = globalThis.document.querySelector<HTMLElement>(
        '.block-outputs-box[aria-hidden="true"]',
      )
      return {
        logOpen: screen.getByRole("button", { name: "View Logs" }).getAttribute("aria-expanded"),
        // Out of sight, and its buttons out of the tab order.
        reserved:
          reserved !== null &&
          reserved.style.visibility === "hidden" &&
          reserved.hasAttribute("inert"),
        bars: screen.queryAllByRole("button", { name: /^View Outputs/ }).length,
        // Each element of the bar, whose height is the room: the held bar can't differ from the real one.
        bar: Array.from(globalThis.document.querySelectorAll(".block-outputs-bar *"), (element) =>
          [element.localName, element.getAttribute("class")].join("."),
        ),
      }
    }
    const shown = { region: { _tag: "Shown", value: "eu" } }
    // A running run opens its log, and a block with no outputs has no bar.
    expect(drawn({ _tag: "Running" }, {})).toEqual({
      logOpen: "true",
      reserved: false,
      bars: 0,
      bar: [],
    })
    // One that folds its log keeps it closed through the run, and holds the bar's room.
    const held = drawn({ _tag: "Running" }, {}, ["log"])
    expect(held).toMatchObject({ logOpen: "false", reserved: true, bars: 0 })
    // Its outputs, once it has them, take that room: the bar is real, and nothing is held.
    const real = drawn({ _tag: "Done", outcome: "success" }, shown, ["log"])
    expect(real).toMatchObject({ logOpen: "false", reserved: false, bars: 1 })
    // The held bar draws every part the real one does, Copy JSON among them, so it takes the same room.
    expect(held.bar).toEqual(real.bar)
    expect(held.bar.length).toBeGreaterThan(0)
  })

  it("holds the room of its status line, unseen, while a block that folds its log has none to draw, and draws it as it was for a block that doesn't", () => {
    const drawn = (status: Record<string, unknown>, folds?: string[]) => {
      cleanup()
      render(
        <FollowingContext value={followingViews(view("check", status))}>
          <Markdown
            document={{
              tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
              blocks: [placed({ id: "check", ...(folds === undefined ? {} : { folds }) })],
            }}
            runbook={RUNBOOK}
            session={SESSION}
          />
        </FollowingContext>,
      )
      // Each status line of the frame: its words, or "held" for the one drawn only for its room:
      // unseen, and holding a no-break space, since a plain space alone collapses to no height.
      return Array.from(
        globalThis.document.querySelectorAll<HTMLElement>(".block > .block-status"),
        (line) =>
          line.getAttribute("aria-hidden") === "true" &&
          line.style.visibility === "hidden" &&
          line.textContent === "\u00a0"
            ? "held"
            : line.textContent,
      )
    }
    const idle = { _tag: "Idle" }
    const blocked = {
      _tag: "Blocked",
      by: [{ _tag: "WaitingFor", block: "build", capability: "run" }],
    }
    // A block that holds its size has a line's room in every state that draws none.
    expect(drawn(idle, ["log"])).toEqual(["held"])
    expect(drawn(blocked, ["log"])).toEqual(["held"])
    expect(drawn({ _tag: "NeedsInput", fields: ["region"] }, ["log"])).toEqual(["held"])
    // Its run draws the line itself, in the room: one line, not two.
    expect(drawn({ _tag: "Running" }, ["log"])).toEqual(["Running..."])
    expect(drawn({ _tag: "Done", outcome: "success" }, ["log"])).toEqual(["Done"])
    const failed = { _tag: "Failed", error: { _tag: "TaskFailed", message: "Install jq." } }
    expect(drawn(failed, ["log"])).toEqual([expect.stringContaining("Install jq.")])
    // A block that folds no log, or no part, draws no line before a run, as today's.
    expect(drawn(idle)).toEqual([])
    expect(drawn(idle, ["outputs"])).toEqual([])
    expect(drawn(blocked)).toEqual([])
    expect(drawn({ _tag: "Running" })).toEqual(["Running..."])
  })

  it("opens a run's log when its first lines come, though the window never saw it running, and its prompt names the runbook", async () => {
    const live = makeLiveStore()
    live.set({ blocks: new Map([["setup", view("setup", { _tag: "Idle" })]]) })
    render(
      <FollowingContext value={{ ...followingViews(), live }}>
        <Markdown
          document={{
            tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
            blocks: [placed({ id: "setup", effects: ["process"] })],
          }}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </FollowingContext>,
    )
    // Before any run its bar is there, as today's, closed.
    expect(screen.getByRole("button", { name: "View Logs" }).getAttribute("aria-expanded")).toBe(
      "false",
    )
    const log = {
      run: "run-1",
      offset: 0,
      total: 1,
      lines: [{ stream: "stdout", text: "ran", at: LOGGED_AT }],
    }
    inReact(() =>
      live.set({
        blocks: new Map([["setup", view("setup", { _tag: "Done", outcome: "success" }, { log })]]),
      }),
    )
    expect(screen.getByRole("button", { name: "View Logs" }).getAttribute("aria-expanded")).toBe(
      "true",
    )
    expect(screen.getByRole("region", { name: "Log output" }).textContent).toBe("ran\n")
    await userEvent.setup().click(screen.getByRole("button", { name: "Copy prompt for LLM" }))
    expect(await navigator.clipboard.readText()).toStartWith(
      `Here are the logs for step \`setup\` of the Gruntwork Runbook ${RUNBOOK}:`,
    )
  })

  it("maximizes a log over the window, its backdrop outside the block's frame, which clips", async () => {
    const live = makeLiveStore()
    const log = {
      run: "run-1",
      offset: 0,
      total: 1,
      lines: [{ stream: "stdout", text: "ran", at: LOGGED_AT }],
    }
    live.set({
      blocks: new Map([["setup", view("setup", { _tag: "Done", outcome: "success" }, { log })]]),
    })
    render(
      <FollowingContext value={{ ...followingViews(), live }}>
        <Markdown
          document={{
            tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
            blocks: [placed({ id: "setup", effects: ["process"] })],
          }}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </FollowingContext>,
    )
    const maximize = screen.getByRole("button", { name: "Maximize logs" })
    // The frame clips what is drawn past its sides and bottom, a fixed child
    // of it included (frame.tsx's FRAME_LAYER).
    const frame = maximize.closest("section")
    expect(frame?.getAttribute("style")).toContain("clip-path")
    await userEvent.setup().click(maximize)
    const dialog = screen.getByRole("dialog", { name: "Logs \u2013 setup" })
    const backdrop = screen.getByTestId("maximized-log-backdrop")
    expect(frame?.contains(backdrop)).toBe(false)
    expect(frame?.contains(dialog)).toBe(false)
    // In Radix's portal: children of the page's body, the backdrop under the dialog.
    expect(backdrop.parentElement).toBe(document.body)
    expect(dialog.parentElement).toBe(document.body)
    expect(backdrop.compareDocumentPosition(dialog) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    )
  })

  it("titles a maximized log with the block's id as the author wrote it", async () => {
    const live = makeLiveStore()
    const log = {
      run: "run-1",
      offset: 0,
      total: 1,
      lines: [{ stream: "stdout", text: "ran", at: LOGGED_AT }],
    }
    live.set({
      blocks: new Map([["set_up", view("set_up", { _tag: "Done", outcome: "success" }, { log })]]),
    })
    render(
      <FollowingContext value={{ ...followingViews(), live }}>
        <Markdown
          document={{
            tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
            blocks: [placed({ id: "set_up", idAsWritten: "set-up", effects: ["process"] })],
          }}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </FollowingContext>,
    )
    await userEvent.setup().click(screen.getByRole("button", { name: "Maximize logs" }))
    expect(screen.getByRole("dialog", { name: "Logs \u2013 set-up" })).toBeDefined()
  })

  describe("its plan", () => {
    const counts = (fields: Record<string, number>) => ({
      add: 0,
      change: 0,
      destroy: 0,
      replace: 0,
      import: 0,
      forget: 0,
      move: 0,
      ...fields,
    })
    /** A unit that creates one resource. */
    const creates = (name: string) => ({
      name,
      planned: true,
      counts: counts({ add: 1 }),
      resources: [{ address: "terraform_data.this", action: "create", attributes: [] }],
      outputs: [],
    })
    /** live/app's lines, one in color, then live/db's; live/web has none. */
    const log = {
      run: "run-1",
      offset: 0,
      total: 3,
      lines: [
        "13:01:39 STDOUT [live/app] tofu: Plan: 1 to add, 0 to change, 0 to destroy.",
        "\u001b[32m13:01:39 STDOUT [live/app] tofu: Saved the plan to: tfplan\u001b[0m",
        "13:01:39 STDOUT [live/db] tofu: Plan: 1 to add, 0 to change, 0 to destroy.",
      ].map((written) => ({ stream: "stdout", text: written, at: LOGGED_AT })),
    }
    const plan = {
      summary: {
        units: [creates("live/app"), creates("live/web")],
        totals: counts({ add: 2 }),
      },
    }
    /** The task as its run left it, with what its view has of the run: its log, and its plan unless it wrote none. */
    const drawnWith = (left: { readonly log: typeof log; readonly plan?: typeof plan }) => {
      const live = makeLiveStore()
      live.set({
        blocks: new Map([["plan", view("plan", { _tag: "Done", outcome: "success" }, left)]]),
      })
      render(
        <FollowingContext value={{ ...followingViews(), live }}>
          <Markdown
            document={{
              tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
              blocks: [placed({ id: "plan", effects: ["process"] })],
            }}
            runbook={RUNBOOK}
            session={SESSION}
          />
        </FollowingContext>,
      )
    }
    const drawn = () => drawnWith({ log, plan })

    it("is first at its foot, above its log, once its run has written one", () => {
      drawn()
      const foot = document.querySelector(".block-foot")
      expect(foot?.firstElementChild?.getAttribute("data-testid")).toBe("view-plan")
      expect(foot?.querySelector(".block-logs")).not.toBeNull()
    })

    it("has no View Plan for a run that wrote no plan, and still draws its log", () => {
      drawnWith({ log })
      expect(document.querySelector(".block-logs")).not.toBeNull()
      expect(screen.queryByTestId("view-plan")).toBeNull()
      expect(screen.queryByText("View Plan")).toBeNull()
    })

    // app.css styles a mark for an invisible character inside the block's card
    // (`.block .next-run-invisible`), so the plan's has to be drawn in it.
    it("draws the marks of a unit's invisible characters inside the block's card", async () => {
      const hostile = { ...creates("live/a\u202eb"), counts: counts({ add: 1 }) }
      drawnWith({ log, plan: { summary: { units: [hostile], totals: counts({ add: 1 }) } } })
      const marks = [...document.querySelectorAll("mark.next-run-invisible")]
      expect(marks.map((mark) => mark.textContent)).toEqual(["U+202E"])
      for (const mark of marks) expect(mark.closest(".block")).not.toBeNull()
    })

    // app.css's `.block` draws a block's card, so Tailwind's `block` utility
    // on a bar's segment would draw it as one: padded, bordered, tinted.
    it("draws no part of its plan with the frame's `block` class", async () => {
      drawn()
      await userEvent.setup().click(screen.getByRole("button", { name: /^live\/app: / }))
      const panel = document.querySelector('[data-testid="view-plan"]')
      expect(panel?.querySelectorAll("[role=img] *").length).toBeGreaterThan(0)
      expect(
        [...(panel?.querySelectorAll(".block") ?? [])].map((part) => part.getAttribute("class")),
      ).toEqual([])
    })

    it("shows only a unit's lines in its log, colored ones too, from Show in logs", async () => {
      drawn()
      const user = userEvent.setup()
      await user.click(screen.getByRole("button", { name: /^live\/app: / }))
      await user.click(screen.getByRole("button", { name: "Show in logs" }))
      expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Find in logs" }).value).toBe(
        "[live/app]",
      )
      expect(screen.getByText("Showing 2 of 3 lines")).toBeDefined()
    })

    it("has no Show in logs for a unit its log doesn't tag", async () => {
      drawn()
      await userEvent.setup().click(screen.getByRole("button", { name: /^live\/web: / }))
      expect(screen.queryByRole("button", { name: "Show in logs" })).toBeNull()
    })
  })

  // Today's ScriptBlock sets `data-panel-tone` on its panels' wrapper, and
  // View Plan, View Outputs and View Source Code read it (bg-panel).
  it("tints its foot's panels by how its latest run ended, and not while it runs or before it has run", () => {
    const toneOf = (status: Record<string, unknown>) => {
      const markup = page(
        followingViews(
          view("setup", status, { outputs: { region: { _tag: "Shown", value: "x" } } }),
        ),
        placed({ id: "setup", effects: ["process"] }),
      )
      // The foot's tone, or "none": its class and no tone.
      const foot = /class="block-foot"(?: data-panel-tone="([a-z]+)")?/.exec(markup)
      return foot === null ? "no foot" : (foot[1] ?? "none")
    }
    expect(toneOf({ _tag: "Done", outcome: "success" })).toBe("success")
    expect(toneOf({ _tag: "Done", outcome: "warning", exitCode: 2 })).toBe("warn")
    expect(toneOf({ _tag: "Failed", error: { _tag: "TaskFailed", message: "no" } })).toBe("fail")
    for (const status of [{ _tag: "Idle" }, { _tag: "Running" }])
      expect(toneOf(status)).toBe("none")
  })

  it("gives every link to a block, a Waiting-for chip as an earlier run's, the chip's background over the prose's", () => {
    expect(appliedBy(".block a.block-link")).toContain(" bg-warning-muted")
  })

  it("draws a task's buttons under a rule, as today's script blocks do", () => {
    expect(appliedBy('.block[data-class="task"] > .block-body > .block-actions')).toContain(
      " border-t ",
    )
  })

  it("draws its outputs and its source's text on the panel's tint, in the panel's gray", () => {
    const applied = appliedBy
    // The outputs' list and its sticky head, which must match it, and the source's text.
    for (const body of [
      ".block .block-outputs-list",
      ".block .block-outputs-head",
      ".block .source-view-code",
    ]) {
      expect(applied(body)).toContain(" bg-panel ")
      expect(applied(body)).not.toContain("bg-muted")
    }
    for (const words of [
      ".block .block-outputs dd",
      ".block-output-copy",
      ".block .block-outputs-head",
    ]) {
      expect(applied(words)).toContain("text-panel-muted-foreground")
      expect(applied(words)).not.toContain("text-muted-foreground ")
    }
  })

  it("shows the outputs its latest run gave, each as text, and a hidden one as hidden", () => {
    const shown = (outputs: Record<string, unknown>) =>
      page(
        followingViews(view("setup", { _tag: "Done", outcome: "success" }, { outputs })),
        placed({ id: "setup" }),
      )
    const markup = shown({
      region: { _tag: "Shown", value: "us-east-1" },
      banner: { _tag: "Shown", value: "<b>bold</b>" },
      token: { _tag: "Hidden" },
    })
    // Each value as text, escaped, then its copy button; a hidden one masked.
    for (const part of [
      '<dl class="block-outputs" aria-label="Outputs"><dt>region</dt><dd><span class="block-output-value">us-east-1</span><button',
      '<dt>banner</dt><dd><span class="block-output-value">&lt;b&gt;bold&lt;/b&gt;</span><button',
      '<dt>token</dt><dd class="block-output-hidden" title="Sensitive value hidden"><span aria-hidden="true">••••••••</span><span class="sr-only">Sensitive value hidden</span></dd></dl>',
    ])
      expect(markup).toContain(part)
    expect(shown({})).not.toContain("Outputs")
  })

  /**
   * Draws `block` with `view`, its requests recorded in `asked` and none
   * answered, and reads the errors its fields show and the count under its
   * buttons.
   */
  const heldBy = (block: DocumentBlock, shown: BlockView) => {
    const asked: string[] = []
    render(
      <FollowingContext
        value={{
          ...followingViews(shown),
          act: (_, request) =>
            Effect.sync(() => {
              asked.push(request._tag)
              return undefined
            }),
        }}
      >
        <Markdown
          document={{
            tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
            blocks: [{ ...block, index: 0 }],
          }}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </FollowingContext>,
    )
    return {
      asked,
      errors: () =>
        Array.from(
          globalThis.document.querySelectorAll(".form-error"),
          (error) => error.textContent,
        ),
      count: () =>
        screen.queryByText(/above\. Please fix (it|them) before generating\.$/)?.textContent,
    }
  }
  const ZONE = { ...REGION, name: "zone", error: "Zone is required" }

  it("shows a form's field errors on a press of Submit while only they hold it, says how many, and asks the engine nothing, as today's Generate", async () => {
    const config = view(
      "config",
      { _tag: "NeedsInput", fields: ["region", "zone"] },
      {
        class: "form",
        actions: ["setValues", "confirmValues"],
        runNeedsInput: true,
        fields: [{ ...REGION, error: "Region is required" }, ZONE],
      },
    )
    const { asked, errors, count } = heldBy(placed({ id: "config", class: "form" }), config)
    expect([errors(), count()]).toEqual([[], undefined])
    await userEvent.setup().click(screen.getByRole("button", { name: "Submit" }))
    expect([errors(), count(), asked]).toEqual([
      ["Region is required", "Zone is required"],
      "There are 2 validation errors above. Please fix them before generating.",
      [],
    ])
  })

  it("says there is one error when one field holds a press, under a task's run that a field emptied since it was done", async () => {
    const clone = view(
      "clone",
      { _tag: "Done", outcome: "success" },
      {
        actions: ["reset", "setValues", "confirmValues"],
        runNeedsInput: true,
        fields: [{ ...REGION, error: "Region is required" }],
      },
    )
    const { asked, errors, count } = heldBy(placed({ id: "clone" }), clone)
    await userEvent.setup().click(screen.getByRole("button", { name: "Run" }))
    expect([errors(), count(), asked]).toEqual([
      ["Region is required"],
      "There is 1 validation error above. Please fix it before generating.",
      [],
    ])
  })

  it("holds every field's error back again once a form's submit is undone, a field the person left too", async () => {
    const user = userEvent.setup()
    const config = view(
      "config",
      { _tag: "Done", outcome: "success" },
      {
        class: "form",
        actions: ["reset", "setValues", "confirmValues"],
        runNeedsInput: true,
        fields: [{ ...REGION, error: "Region is required" }, ZONE],
      },
    )
    const { asked, errors, count } = heldBy(placed({ id: "config", class: "form" }), config)
    await user.click(screen.getByRole("textbox", { name: /^Region/ }))
    await user.click(globalThis.document.body)
    expect(errors()).toEqual(["Region is required"])
    await user.click(screen.getByRole("button", { name: "Undo Submit" }))
    expect([errors(), asked]).toEqual([[], ["ResetBlock"]])
    await user.click(screen.getByRole("button", { name: "Submit" }))
    expect(errors()).toEqual(["Region is required", "Zone is required"])
    await user.click(screen.getByRole("button", { name: "Undo Submit" }))
    expect([errors(), count(), asked]).toEqual([[], undefined, ["ResetBlock", "ResetBlock"]])
  })

  it("gives a form's Browse… the window's dialog, and enters the path picked in the field, sending it to the engine", async () => {
    const dialogs: Array<PathBrowse> = []
    const entered: Array<Readonly<Record<string, unknown>>> = []
    const config = view(
      "config",
      { _tag: "NeedsInput", fields: ["localCheckout"] },
      {
        class: "form",
        actions: ["setValues", "confirmValues"],
        runNeedsInput: true,
        fields: [
          { ...REGION, name: "localCheckout", browse: { kind: "folder", relativeTo: "working" } },
        ],
      },
    )
    render(
      <FollowingContext
        value={{
          ...followingViews(config),
          pickPath: (browse) =>
            Effect.sync(() => {
              dialogs.push(browse)
              return { _tag: "Picked", text: "infra-live" }
            }),
          // The engine takes the values and has not answered yet, so the box shows them as entered.
          enterOutput: () => Effect.succeed(undefined),
          markDone: () => Effect.succeed(undefined),
          enter: (_, values) =>
            Effect.sync(() => {
              entered.push(values)
            }).pipe(Effect.andThen(Effect.never)),
        }}
      >
        <Markdown
          document={{
            tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
            blocks: [{ ...placed({ id: "config", class: "form" }), index: 0 }],
          }}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </FollowingContext>,
    )
    await userEvent.setup().click(screen.getByRole("button", { name: "Browse for Local Checkout" }))
    expect(dialogs).toEqual([{ kind: "folder", relativeTo: "working" }])
    expect(
      (screen.getByRole("textbox", { name: /^Local Checkout/ }) as HTMLInputElement).value,
    ).toBe("infra-live")
    expect(entered).toEqual([{ localCheckout: "infra-live" }])
  })

  it("folds its form away once a run is done with a pass and findings, when its block folds the form, as today's GitClone gives way to its summary, and draws it otherwise", () => {
    const FOUND = { path: "/work/s1/infra" }
    const form = (
      folds: ReadonlyArray<string> | undefined,
      status: Record<string, unknown>,
      more: Record<string, unknown> = {},
    ) =>
      page(
        followingViews(
          view("repo", status, { actions: ["run", "reset"], fields: [REGION], ...more }),
        ),
        placed({ id: "repo", ...(folds === undefined ? {} : { folds }) }),
      ).includes('data-testid="field-region"')
    const PASS = { _tag: "Done", outcome: "success" }
    expect(form(["form"], PASS, { findings: FOUND })).toBe(false)
    expect(form(["form", "outputs"], PASS, { findings: FOUND })).toBe(false)
    // Nothing found to draw in its place, as a local checkout's run: the form stays.
    expect(form(["form"], PASS)).toBe(true)
    // Not a pass, a run that started from no folded form, or a block that folds no form: the form stays.
    expect(form(["form"], { _tag: "Done", outcome: "warning" }, { findings: FOUND })).toBe(true)
    expect(form(["form"], { _tag: "Running" })).toBe(true)
    expect(form(["form"], { _tag: "Idle" })).toBe(true)
    expect(form(["outputs"], PASS, { findings: FOUND })).toBe(true)
    expect(form(undefined, PASS, { findings: FOUND })).toBe(true)
  })

  it("keeps the form folded and the run button away through a run started from there, its view given the findings it folded for, and gives the form and the run back when a run ends with a warning or fails", () => {
    const FOUND = { path: "/work/s1/infra" }
    const live = makeLiveStore()
    const show = (status: Record<string, unknown>, more: Record<string, unknown> = {}) =>
      inReact(() =>
        live.set({
          blocks: new Map([
            [
              "repo",
              view("repo", status, {
                actions: status._tag === "Running" ? ["cancel"] : ["run", "setValues"],
                fields: [REGION],
                labels: { run: "Clone", running: "Cloning" },
                ...more,
              }),
            ],
          ]),
        }),
      )
    const given: Array<unknown> = []
    const Own: View<Schema.Json, Schema.Json, Schema.Json> = ({ findings }) => {
      given.push(findings)
      return null
    }
    show({ _tag: "Done", outcome: "success" }, { findings: FOUND })
    render(
      <ViewsContext value={{ Example: Own }}>
        <FollowingContext value={{ ...followingViews(), live }}>
          <Markdown
            document={{
              tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
              blocks: [placed({ id: "repo", folds: ["form"] })],
            }}
            runbook={RUNBOOK}
            session={SESSION}
          />
        </FollowingContext>
      </ViewsContext>,
    )
    const drawn = () => ({
      form: globalThis.document.querySelector('[data-testid="field-region"]') !== null,
      run: screen.queryByRole("button", { name: "Clone" }) !== null,
      cancel: screen.queryByRole("button", { name: "Cancel" }) !== null,
      given: given.at(-1),
    })
    // Done with a pass and findings: the view draws in the form's place, and nothing runs the hidden form.
    expect(drawn()).toEqual({ form: false, run: false, cancel: false, given: FOUND })
    // A run started from there, which the engine sends no findings for while it goes.
    show({ _tag: "Running" })
    expect(drawn()).toEqual({ form: false, run: false, cancel: true, given: FOUND })
    // It ends with them again: still folded, the view given the new run's.
    const AGAIN = { path: "/work/s1/infra-2" }
    show({ _tag: "Done", outcome: "success" }, { findings: AGAIN })
    expect(drawn()).toEqual({ form: false, run: false, cancel: false, given: AGAIN })
    // One that ends with a warning gives the form and its run back, whatever it found, which the
    // view is given as any run's.
    const WARNED = { path: "/work/s1/infra-3" }
    show({ _tag: "Running" })
    show({ _tag: "Done", outcome: "warning" }, { findings: WARNED })
    expect(drawn()).toEqual({ form: true, run: true, cancel: false, given: WARNED })
    // Folded again by a pass, one that fails does the same.
    show({ _tag: "Done", outcome: "success" }, { findings: AGAIN })
    expect(drawn()).toEqual({ form: false, run: false, cancel: false, given: AGAIN })
    show({ _tag: "Running" })
    show({ _tag: "Failed", error: { _tag: "TaskFailed", message: "no" } })
    expect(drawn()).toEqual({ form: true, run: true, cancel: false, given: undefined })
    // A run started from the form keeps it: nothing was folded for it.
    show({ _tag: "Running" })
    expect(drawn()).toEqual({ form: true, run: true, cancel: true, given: undefined })
  })

  it("starts its outputs folded when its block folds them, as today's GitClone's, and opens them from the bar", async () => {
    const done = (folds?: ReadonlyArray<string>) => {
      cleanup()
      render(
        <FollowingContext
          value={followingViews(
            view(
              "repo",
              { _tag: "Done", outcome: "success" },
              { outputs: { repo_name: { _tag: "Shown", value: "infra" } } },
            ),
          )}
        >
          <Markdown
            document={{
              tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
              blocks: [placed({ id: "repo", ...(folds === undefined ? {} : { folds }) })],
            }}
            runbook={RUNBOOK}
            session={SESSION}
          />
        </FollowingContext>,
      )
      return {
        bar: screen.getByRole("button", { name: "View Outputs (1)" }),
        outputs: document.querySelector<HTMLElement>('[aria-label="Outputs"]'),
      }
    }
    const folded = done(["form", "outputs"])
    expect(folded.bar.getAttribute("aria-expanded")).toBe("false")
    expect(folded.outputs?.hidden).toBe(true)
    await userEvent.setup().click(folded.bar)
    expect(folded.bar.getAttribute("aria-expanded")).toBe("true")
    expect(folded.outputs?.hidden).toBe(false)
    for (const open of [done(["form"]), done()]) {
      expect(open.bar.getAttribute("aria-expanded")).toBe("true")
      expect(open.outputs?.hidden).toBe(false)
    }
  })

  it("draws today's Name and Value over its outputs, and a value in the session's folder from `session`, its whole on hover and copied whole", async () => {
    const FOLDER = "/work/sessions/s1"
    // The session's folder, as the window has read it.
    const folder = { get: () => FOLDER, subscribe: () => () => undefined }
    render(
      <FollowingContext
        value={{
          ...followingViews(
            view(
              "repo",
              { _tag: "Done", outcome: "success" },
              {
                outputs: {
                  clone_path: { _tag: "Shown", value: `${FOLDER}/infra` },
                  elsewhere: { _tag: "Shown", value: "/Users/me/src/infra" },
                  repo_name: { _tag: "Shown", value: "infra" },
                },
              },
            ),
          ),
          sessionFolder: folder,
        }}
      >
        <Markdown
          document={{
            tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
            blocks: [placed({ id: "repo" })],
          }}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </FollowingContext>,
    )
    const box = document.querySelector<HTMLElement>(".block-outputs-box")
    const head = box?.querySelector<HTMLElement>(".block-outputs-head")
    expect([...(head?.children ?? [])].map((cell) => cell.textContent)).toEqual(["Name", "Value"])
    // A screen reader reads each name and value as the list says them, without the head.
    expect(head?.getAttribute("aria-hidden")).toBe("true")
    const values = [...document.querySelectorAll<HTMLElement>(".block-output-value")]
    expect(values.map((value) => [value.textContent, value.title])).toEqual([
      ["session/infra", `${FOLDER}/infra`],
      ["/Users/me/src/infra", ""],
      ["infra", ""],
    ])
    await userEvent.setup().click(screen.getByRole("button", { name: "Copy value of clone_path" }))
    expect(await navigator.clipboard.readText()).toBe(`${FOLDER}/infra`)
    // The head folds with the list.
    await userEvent.setup().click(screen.getByRole("button", { name: "View Outputs (3)" }))
    expect(head?.hidden).toBe(true)
  })

  it("lists what a block's own view set in a footer of outputs, as today's Iframe does, in place of its read-only fields and Submit", () => {
    const set = (name: string, value?: Record<string, unknown>) => ({
      ...REGION,
      name,
      readOnly: "view",
      ...(value === undefined ? {} : { value }),
    })
    const drawn = (status: Record<string, unknown>, fields: unknown[]) => {
      cleanup()
      render(
        <FollowingContext
          value={followingViews(
            view("pick", status, { class: "form", actions: ["setValues"], fields }),
          )}
        >
          <Markdown
            document={{
              tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
              blocks: [placed({ id: "pick", class: "form" })],
            }}
            runbook={RUNBOOK}
            session={SESSION}
          />
        </FollowingContext>,
      )
      return {
        outputs: screen.queryByRole("button", { name: /^View Outputs/ })?.textContent,
        submit: screen.queryByRole("button", { name: "Submit" }) !== null,
        boxes: screen.queryAllByRole("textbox").length,
        text: globalThis.document.body.textContent,
      }
    }
    const some = [
      set("region", { _tag: "Shown", value: "eu-west-1" }),
      set("token", { _tag: "Hidden" }),
      set("zone"),
    ]
    const needs = { _tag: "NeedsInput", fields: ["zone"] }
    const waiting = drawn(needs, some)
    expect([waiting.outputs, waiting.submit, waiting.boxes]).toEqual(["View Outputs (2)", false, 0])
    expect(waiting.text).toContain("eu-west-1")
    // Until the page sets one, nothing shows, and no empty field in its place.
    expect(drawn(needs, [set("region")])).toMatchObject({
      outputs: undefined,
      submit: false,
      boxes: 0,
    })
    // After a reload the block keeps its values but withdraws its outputs: the page set none of them since.
    expect(drawn({ _tag: "Idle" }, some)).toMatchObject({
      outputs: undefined,
      submit: false,
      boxes: 0,
    })
    expect(drawn({ _tag: "Done", outcome: "success" }, some).outputs).toBe("View Outputs (2)")
    // A form with a field a person types keeps its fields and its Submit.
    const typed = drawn(needs, [
      set("region", { _tag: "Shown", value: "eu" }),
      { ...REGION, name: "zone" },
    ])
    expect([typed.outputs, typed.submit]).toEqual([undefined, true])
  })

  it("draws its outputs as today's View Outputs: a bar with their count that folds them, Copy JSON with a hidden one redacted, and a copy button for each value shown", async () => {
    const done = view(
      "setup",
      { _tag: "Done", outcome: "success" },
      {
        outputs: {
          region: { _tag: "Shown", value: "us-east-1" },
          long: { _tag: "Shown", value: "x".repeat(120) },
          token: { _tag: "Hidden" },
        },
      },
    )
    render(
      <FollowingContext value={followingViews(done)}>
        <Markdown
          document={{
            tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
            blocks: [{ ...placed({ id: "setup" }), index: 0 }],
          }}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </FollowingContext>,
    )
    const user = userEvent.setup()
    const bar = screen.getByRole("button", { name: "View Outputs (3)" })
    // Open from the start, as today's are once a run gave some.
    expect(bar.getAttribute("aria-expanded")).toBe("true")
    const outputs = document.querySelector<HTMLElement>('[aria-label="Outputs"]')
    // A long value has the whole of it on hover; its text stays whole, which the stylesheet cuts.
    const long = screen.getByTitle("x".repeat(120))
    expect([long.className, long.textContent]).toEqual(["block-output-value", "x".repeat(120)])
    expect(screen.getByText("us-east-1").title).toBe("")
    // A copy button for each value the window has: none for the hidden one.
    expect(
      screen.getAllByRole("button", { name: /^Copy value of / }).map((b) => b.ariaLabel),
    ).toEqual(["Copy value of region", "Copy value of long"])
    await user.click(screen.getByRole("button", { name: "Copy value of long" }))
    expect(await navigator.clipboard.readText()).toBe("x".repeat(120))
    // Copy JSON: every output, a hidden one redacted, as today's.
    await user.click(screen.getByRole("button", { name: "Copy JSON" }))
    expect(JSON.parse(await navigator.clipboard.readText())).toEqual({
      region: "us-east-1",
      long: "x".repeat(120),
      token: "<redacted>",
    })
    // The bar folds them, and opens them again.
    await user.click(bar)
    expect(bar.getAttribute("aria-expanded")).toBe("false")
    expect(outputs?.hidden).toBe(true)
    await user.click(bar)
    expect(outputs?.hidden).toBe(false)
  })

  it("draws an output's invisible characters and line breaks as marks, in its text and its hover, and copies its characters whole", async () => {
    const [short, lines, long] = ["a\u202Eb", "one\u200Btwo\nthree", `c\u2066${"y".repeat(120)}`]
    render(
      <FollowingContext
        value={followingViews(
          view(
            "setup",
            { _tag: "Done", outcome: "success" },
            {
              outputs: {
                short: { _tag: "Shown", value: short },
                lines: { _tag: "Shown", value: lines },
                long: { _tag: "Shown", value: long },
              },
            },
          ),
        )}
      >
        <Markdown
          document={{
            tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
            blocks: [{ ...placed({ id: "setup" }), index: 0 }],
          }}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </FollowingContext>,
    )
    const values = [...document.querySelectorAll<HTMLElement>(".block-output-value")]
    expect(values.map((value) => value.textContent)).toEqual([
      "aU+202Eb",
      "oneU+200BtwoU+000Athree",
      `cU+2066${"y".repeat(120)}`,
    ])
    expect(values.map((value) => value.querySelectorAll("mark.next-run-invisible").length)).toEqual(
      [1, 2, 1],
    )
    // The hover of the long one says its marks too, never its characters.
    expect(values.map((value) => value.title)).toEqual(["", "", `c[U+2066]${"y".repeat(120)}`])
    expect(document.body.innerHTML).not.toMatch(/[\u202E\u200B\u2066]/u)
    // A copy puts the characters themselves on the clipboard: it is the value a script takes.
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: "Copy value of short" }))
    expect(await navigator.clipboard.readText()).toBe(short)
    await user.click(screen.getByRole("button", { name: "Copy value of long" }))
    expect(await navigator.clipboard.readText()).toBe(long)
  })

  describe("outputs from an earlier run (BlockView.fromEarlierRun)", () => {
    const WORDS = "From an earlier run: run again to refresh"
    // What hovering the badge says, as today's has it.
    const TITLE = "This was restored from an earlier run. What it describes may have changed since."
    const DONE = { _tag: "Done", outcome: "success" }
    const OUTPUTS = { subscription: { _tag: "Shown", value: "sub-old" } }
    const drawn = (fields: Record<string, unknown>) =>
      page(
        followingViews(view("setup", DONE, { outputs: OUTPUTS, ...fields })),
        placed({ id: "setup" }),
      )
    const times = (html: string, part: string) => html.split(part).length - 1

    it("says so under the block's status and on its outputs' bar, whatever else the block shows", () => {
      const html = drawn({ fromEarlierRun: true })
      expect(times(html, WORDS)).toBe(2)
      expect(times(html, `title="${TITLE}"`)).toBe(2)
      // Under the status line, in a place of its own.
      expect(html).toMatch(
        /<p class="block-status">Done<\/p><div class="block-earlier-run"><span class="earlier-run-badge"[^>]*>.*?From an earlier run/,
      )
      // On the bar that folds the outputs, beside their count.
      expect(html).toMatch(/View Outputs \(1\) <span class="earlier-run-badge"/)
    })

    it("says nothing of outputs a run of this session made", () => {
      expect(times(drawn({}), WORDS)).toBe(0)
      expect(drawn({})).not.toContain("earlier-run")
    })

    it("keeps the badge on the outputs' bar when the bar folds them", async () => {
      render(
        <FollowingContext
          value={followingViews(view("setup", DONE, { outputs: OUTPUTS, fromEarlierRun: true }))}
        >
          <Markdown
            document={{
              tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
              blocks: [{ ...placed({ id: "setup" }), index: 0 }],
            }}
            runbook={RUNBOOK}
            session={SESSION}
          />
        </FollowingContext>,
      )
      const user = userEvent.setup()
      const bar = screen.getByRole("button", { name: `View Outputs (1) ${WORDS}` })
      await user.click(bar)
      expect(bar.getAttribute("aria-expanded")).toBe("false")
      expect(bar.textContent).toContain(WORDS)
    })
  })

  it("draws a task's own view in place of its markdown, which it gets, with its props and status, and its run and log below", () => {
    const Toy: View<Schema.Json, Schema.Json, Schema.Json> = ({ props, status, children }) => (
      <div className="toy">
        {JSON.stringify(props)} {status?._tag} {children}
      </div>
    )
    const drawn = (
      Own: View<Schema.Json, Schema.Json, Schema.Json>,
      props: Record<string, unknown> = {},
      more: Record<string, unknown> = {},
    ) =>
      renderToStaticMarkup(
        <ViewsContext value={{ Example: Own }}>
          <FollowingContext
            value={followingViews(
              view(
                "setup",
                { _tag: "Done", outcome: "success" },
                {
                  actions: ["run", "reset"],
                  labels: RESETTABLE,
                  log: {
                    run: "run-1",
                    offset: 0,
                    total: 1,
                    lines: [{ stream: "stdout", text: "ran", at: LOGGED_AT }],
                  },
                  ...more,
                },
              ),
            )}
          >
            <Markdown
              document={{
                tree: {
                  type: "root",
                  children: [{ type: "block", index: 0, children: [text("Its markdown.")] }],
                },
                blocks: [placed({ id: "setup", effects: ["process"], ...props })],
              }}
              runbook={RUNBOOK}
              session={SESSION}
            />
          </FollowingContext>
        </ViewsContext>,
      )
    const shown = drawn(Toy, { props: { command: "echo hi" } })
    expect(shown).toContain(
      '<div class="toy">{&quot;command&quot;:&quot;echo hi&quot;} Done <p>Its markdown.</p></div>',
    )
    expect(shown.split("<p>Its markdown.</p>")).toHaveLength(2)
    // The task's default, below the view: its status, Run, Reset and log.
    expect(shown).toContain('<p class="block-status">Done</p>')
    const order = ['<div class="toy">', ">Run<", ">Reset<", ">View Logs<"]
    const at = order.map((part) => shown.indexOf(part))
    expect(at.every((place) => place >= 0)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
    // A task that writes none of the props it shows still draws its view, with none.
    expect(drawn(Toy)).toContain('<div class="toy">{} Done <p>Its markdown.</p></div>')
    // A view that draws no children hides them.
    expect(drawn(() => <div className="quiet" />)).not.toContain("Its markdown.")
    // A task's own form's fields are the frame's to draw, below the view, which gets them to read.
    const Fields: View<Schema.Json, Schema.Json, Schema.Json> = ({ fields }) => (
      <div className="fields">{String(fields?.length)}</div>
    )
    const withForm = drawn(Fields, {}, { fields: [REGION] })
    expect(withForm).toContain('<div class="fields">1</div>')
    expect(withForm).toContain('data-testid="field-region"')
    expect(drawn(Fields)).toContain('<div class="fields">undefined</div>')
    // What its latest run found, as the engine sent it, and none where it sent none.
    const Found: View<Schema.Json, Schema.Json, Schema.Json> = ({ findings }) => (
      <div className="found">{JSON.stringify(findings) ?? "none"}</div>
    )
    expect(drawn(Found, {}, { findings: { tools: ["git"] } })).toContain(
      '<div class="found">{&quot;tools&quot;:[&quot;git&quot;]}</div>',
    )
    expect(drawn(Found)).toContain('<div class="found">none</div>')
  })
})

describe("a block's show condition", () => {
  const FAILS = { _tag: "Result", block: "check_plan", endings: ["fail"] }
  const GITLAB = {
    _tag: "Output",
    block: "git_auth",
    key: "GIT_PROVIDER",
    values: ["gitlab"],
    negate: false,
    whenUnknown: "show",
  }
  /** `following`, with the engine's `shown` for each place. */
  const showing = (following: Following, shown: ReadonlyArray<ShownView>): Following => {
    const live = makeLiveStore()
    live.set({
      ...following.live.get(),
      shown: new Map(shown.map((each) => [each.index, each])),
    })
    return { ...following, live }
  }
  const sections = (markup: string) =>
    Array.from(markup.matchAll(/<section [^>]*>/g), ([tag]) => ({
      label: /aria-label="([^"]*)"/.exec(tag)?.[1],
      hidden: / hidden=""/.test(tag),
    }))

  it("draws a block the engine hides with the hidden attribute, keeping what it holds, and one it shows with none", () => {
    const shown = page(
      showing(
        followingViews(
          view("fix", { _tag: "Done", outcome: "success" }, { outputs: {} }),
          view("apply", { _tag: "Idle" }, { actions: ["run"] }),
        ),
        [{ index: 0, hidden: true }, { index: 1 }],
      ),
      placed({ id: "fix", showWhen: FAILS }),
      placed({ id: "apply", tag: "Other", showWhen: FAILS }),
    )
    expect(sections(shown)).toEqual([
      { label: "&lt;Example&gt; block", hidden: true },
      { label: "&lt;Other&gt; block", hidden: false },
    ])
    // Its state stays drawn, inside the hidden frame, for when it shows again.
    expect(shown).toContain('<p class="block-status">Done</p>')
    // Outside instruction mode, no block says its condition.
    expect(shown).not.toContain("block-condition")
  })

  it("names a block it hides, or one inside it, as text where a link to it would be, and links it again once it shows, or in instruction mode", () => {
    const views = followingViews(
      view("config", {
        _tag: "Blocked",
        by: [
          { _tag: "WaitingFor", block: "producer", capability: "run" },
          { _tag: "WaitingFor", block: "inner", capability: "run" },
        ],
      }),
      view("producer", { _tag: "Idle" }),
      view("inner", { _tag: "Idle" }),
    )
    const live = makeLiveStore()
    const hiding = (hidden: boolean) =>
      live.set({
        ...views.live.get(),
        shown: new Map([[1, hidden ? { index: 1, hidden: true as const } : { index: 1 }]]),
      })
    hiding(true)
    const document = {
      tree: {
        type: "root",
        children: [
          { type: "block", index: 0, children: [] },
          { type: "block", index: 1, children: [{ type: "block", index: 2, children: [] }] },
        ],
      },
      blocks: [
        placed({ id: "config" }),
        placed({ id: "producer", index: 1, showWhen: FAILS }),
        placed({ id: "inner", index: 2 }),
      ],
    }
    // What a link to a block goes to, as the frames and the page's notes have it.
    const Linked = () => <output>{[...useShownFrames(document)].join(" ")}</output>
    const drawn = (following: Following) => (
      <FollowingContext value={following}>
        <Markdown document={document} runbook={RUNBOOK} session={SESSION} />
        <Linked />
      </FollowingContext>
    )
    const { rerender } = render(drawn({ ...views, live }))
    const named = () =>
      Array.from(
        globalThis.document.querySelectorAll(".block-link"),
        (link) => `${link.tagName.toLowerCase()} ${link.textContent}`,
      )
    const linked = () => screen.getByRole("status").textContent
    expect(named()).toEqual(["code producer", "code inner"])
    expect(linked()).toBe("config")
    inReact(() => hiding(false))
    expect(named()).toEqual(["a producer", "a inner"])
    expect(linked()).toBe("config producer inner")
    inReact(() => hiding(true))
    expect(named()).toEqual(["code producer", "code inner"])
    // Instruction mode shows each block, so a link goes to each.
    rerender(drawn(inInstructionMode({ ...views, live })))
    expect(linked()).toBe("config producer inner")
  })

  it("hides nothing in instruction mode, and each block with a condition says it, a task under its header", () => {
    const shown = page(
      inInstructionMode(
        showing(
          followingViews(view("fix", { _tag: "Idle" }, { actions: ["run"], instruction: DEPLOY })),
          [
            { index: 0, hidden: true },
            { index: 1, hidden: true },
          ],
        ),
      ),
      placed({ id: "fix", title: "Fix it", showWhen: FAILS }),
      placed({
        class: "display",
        step: false,
        block: "Note",
        tag: "Note",
        props: {},
        showWhen: GITLAB,
      }),
    )
    expect(sections(shown).map((section) => section.hidden)).toEqual([false, false])
    expect(shown).toContain(
      'aria-description="fix">ID</button></div><p class="block-condition">Only when check_plan fails:</p>',
    )
    expect(shown).toContain(
      '<section class="block-bare" aria-label="&lt;Note&gt; block" data-folded="false" data-class="display" style="position:relative;z-index:1;clip-path:inset(0 calc(-1px * infinity) -4px);color:var(--fgColor-default);font-family:var(--fontStack-sansSerif);font-size:1rem;font-style:normal;font-weight:400;line-height:1.5;overflow-wrap:break-word;text-align:start;white-space:normal"><p class="block-condition">Only when git_auth.GIT_PROVIDER is &quot;gitlab&quot;:</p>',
    )
  })
})

describe("the window asking the engine for a block", () => {
  const asking = async (answer: unknown, request: ViewRequest) => {
    const main = fakeMain((tag) =>
      tag === "GetSession" || tag === "GetBlock" ? undefined : answer,
    )
    const said = await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(makeEngineClient(main.bridge), (engine) =>
          followingOf(engine, Schema.decodeSync(SessionId)(SESSION), {
            document: OPENED,
            settings: Schema.decodeUnknownSync(Settings)(SETTINGS),
          }).act(blockId("setup"), request),
        ),
      ).pipe(Effect.timeout("2 seconds")),
    )
    return { said, asked: main.asked }
  }

  it("sends the view's request for the frame's session and block", async () => {
    const { said, asked } = await asking({ _tag: "Started", run: "r-1" }, { _tag: "RunBlock" })
    expect(asked).toEqual([{ tag: "RunBlock", payload: { session: SESSION, block: "setup" } }])
    expect(said).toBeUndefined()
  })

  it("sends the person's answer to the block's question with the run", async () => {
    for (const choice of ["delete", "use"] as const) {
      const answer = { choice, subject: "/work/s/infra" }
      expect(
        (await asking({ _tag: "Started", run: "r-1" }, { _tag: "RunBlock", answer })).asked,
      ).toEqual([{ tag: "RunBlock", payload: { session: SESSION, block: "setup", answer } }])
    }
  })

  it("sends a Cancel for the block's question naming its subject", async () => {
    const { asked } = await asking("notAsked", { _tag: "CancelBlock", subject: "/work/s/infra" })
    expect(asked).toEqual([
      {
        tag: "CancelBlock",
        payload: { session: SESSION, block: "setup", subject: "/work/s/infra" },
      },
    ])
  })

  it("never sends a view's answer ahead, for a question no one saw: only a reply naming its subject", async () => {
    // @ts-expect-error A view's request has no answer sent ahead.
    const ahead: ViewRequest = { _tag: "RunBlock", answer: { choice: "use", ahead: true } }
    // @ts-expect-error Nor one that left out the subject.
    const subjectless: ViewRequest = { _tag: "RunBlock", answer: { choice: "use" } }
    for (const request of [ahead, subjectless]) {
      const { said, asked } = await asking({ _tag: "Started", run: "r-1" }, request)
      expect(asked).toEqual([])
      expect(said).toBeDefined()
    }
  })

  it("sends a run's version of the next run the frame drew, which the engine runs only while it is the block's", async () => {
    const version = Schema.decodeSync(NextRunVersion)("0123456789abcdef0123456789abcdef")
    const { asked } = await asking(
      { _tag: "Started", run: "r-1" },
      { _tag: "RunBlock", nextRunVersion: version },
    )
    expect(asked).toEqual([
      { tag: "RunBlock", payload: { session: SESSION, block: "setup", nextRunVersion: version } },
    ])
  })

  it.each([
    [
      { _tag: "Refused", reason: { _tag: "AlreadyRunning" } },
      { _tag: "RunBlock" },
      "It is already running.",
    ],
    // It passed, as a Finish with no final check, so a run would do nothing more.
    [
      { _tag: "Refused", reason: { _tag: "AlreadyDone" } },
      { _tag: "RunBlock" },
      "It is done already: reset it to run it again.",
    ],
    // Each field by its label, as the form shows it.
    [
      { _tag: "Refused", reason: { _tag: "NeedsInput", fields: ["aws_region", "apiToken"] } },
      { _tag: "RunBlock" },
      "It didn't run: it needs AWS Region, API Token.",
    ],
    [
      {
        _tag: "Refused",
        reason: { _tag: "NeedsReview", form: "config", fields: [], unreviewed: ["aws_region"] },
      },
      { _tag: "RunBlock" },
      "It didn't run: AWS Region in config are not reviewed.",
    ],
    // A field's name with its invisible characters marked, as the frame marks author text.
    [
      { _tag: "Refused", reason: { _tag: "NeedsInput", fields: ["region\u202Ename"] } },
      { _tag: "RunBlock" },
      "It didn't run: it needs Region[U+202E]name.",
    ],
    [
      {
        _tag: "Refused",
        reason: { _tag: "NeedsReview", form: "config", fields: [], unreviewed: ["tags\u200B"] },
      },
      { _tag: "RunBlock" },
      "It didn't run: Tags[U+200B] in config are not reviewed.",
    ],
    // It hid between the click and the run: its frame is hidden, until it shows again.
    [
      { _tag: "Refused", reason: { _tag: "Hidden" } },
      { _tag: "RunBlock" },
      "It didn't run: it was hidden by then.",
    ],
    // Its next run was renewed between what the person read and the run, changed or not.
    [
      { _tag: "Refused", reason: { _tag: "NextRunChanged" } },
      { _tag: "RunBlock" },
      "It didn't run: what it runs was drawn again before your click reached it. Read it, then run it again.",
    ],
    // The question the person answered stopped holding before the answer reached it.
    [
      { _tag: "Refused", reason: { _tag: "QuestionGone" } },
      { _tag: "RunBlock" },
      "It didn't run: the question it asked doesn't hold any more. Run it again.",
    ],
    // The block changed since the window drew its question.
    [
      { _tag: "Refused", reason: { _tag: "NotOffered", offered: ["use"] } },
      { _tag: "RunBlock", answer: { choice: "delete", subject: "/work/s/infra" } },
      "It didn't run: its question doesn't offer that answer any more. Run it again.",
    ],
    // The window replies to the question it shows: the engine took the answer for one sent ahead.
    [
      { _tag: "Refused", reason: { _tag: "ReplyOnly" } },
      { _tag: "RunBlock", answer: { choice: "seed", subject: "/work/s/infra" } },
      "It didn't run: that answer is taken only as a reply to the question that offers it. Run it again.",
    ],
    [
      { _tag: "AwaitingApproval", approval: "a-1" },
      { _tag: "RunBlock" },
      "It runs once you approve it.",
    ],
    // The block couldn't say in time whether the question the reply names still holds.
    [
      { _tag: "Refused", reason: { _tag: "QuestionUnchecked" } },
      { _tag: "RunBlock", answer: { choice: "use", subject: "/work/s/infra" } },
      "It didn't run: Runbooks couldn't tell in time whether its question still holds. Answer again.",
    ],
    // The block asks its question, in place of its buttons.
    [{ _tag: "Asked", subject: "/work/s/infra" }, { _tag: "RunBlock" }, undefined],
    // An answer about a subject the block no longer asked about: it asks again.
    [
      { _tag: "Asked", subject: "/work/s/infra" },
      { _tag: "RunBlock", answer: { choice: "delete", subject: "/work/s/infra" } },
      "It didn't run: the question you answered had changed or gone by then, so it asks again.",
    ],
    ["notRunning", { _tag: "CancelBlock" }, "It wasn't running, so nothing was cancelled."],
    // The question's Cancel came after another answer took the question.
    [
      "notAsked",
      { _tag: "CancelBlock", subject: "/work/s/infra" },
      "It no longer asked that question, so nothing was cancelled.",
    ],
    ["cancelled", { _tag: "CancelBlock", subject: "/work/s/infra" }, undefined],
    // A field's error shows on the field; a value not entered, here.
    [
      { errors: { region: "Region is required." }, rejected: {}, unreviewed: [] },
      { _tag: "SetValues", values: { region: "" } },
      undefined,
    ],
    [
      { errors: {}, rejected: { owner: "It is read-only." }, unreviewed: [] },
      { _tag: "SetValues", values: { owner: "me" } },
      "owner: It is read-only.",
    ],
    [
      { errors: {}, rejected: { "own\u202Eer": "It is read-only." }, unreviewed: [] },
      { _tag: "SetValues", values: { "own\u202Eer": "me" } },
      "own[U+202E]er: It is read-only.",
    ],
    [
      { _tag: "NotOffered", field: "id", value: "Nope", offered: ["Admin", "ReadOnly"] },
      { _tag: "ActOnCredential", action: { _tag: "ChooseTarget", level: "role", id: "Nope" } },
      "It doesn't offer Nope for its id. It offers: Admin, ReadOnly.",
    ],
    // A change of a Ready block's target waits for each run that uses its login: the block says which.
    [
      { _tag: "InUse", by: ["deploy"] },
      { _tag: "ActOnCredential", action: { _tag: "ChangeTarget", level: "tenant" } },
      "It can't change this login while deploy is running with it. Try again once it ends.",
    ],
    [
      { _tag: "InUse", by: ["plan", "apply"] },
      { _tag: "ActOnCredential", action: { _tag: "ChangeTarget", level: "tenant" } },
      "It can't change this login while plan, apply are running with it. Try again once they end.",
    ],
    // Typed at a level that takes it: the provider's words, which the auth view shows at its field.
    [
      {
        _tag: "NotOffered",
        field: "id",
        value: null,
        offered: ["https://gitlab.com"],
        message: "That is not a GitLab host, such as gitlab.example.com.",
      },
      {
        _tag: "ActOnCredential",
        action: { _tag: "ChooseTarget", level: "host", id: "not a host" },
      },
      "That is not a GitLab host, such as gitlab.example.com.",
    ],
  ] as const)("says what the engine answered %j", async (answer, request, line) => {
    expect((await asking(answer, request)).said).toBe(line)
  })

  it("gives what entering values says, and the last event the engine had logged once it entered them", async () => {
    const entering = (answer: unknown) => {
      const main = fakeMain((tag) =>
        tag === "GetSession" || tag === "GetBlock" ? undefined : answer,
      )
      return Effect.runPromise(
        Effect.scoped(
          Effect.flatMap(makeEngineClient(main.bridge), (engine) =>
            followingOf(engine, Schema.decodeSync(SessionId)(SESSION), {
              document: OPENED,
              settings: Schema.decodeUnknownSync(Settings)(SETTINGS),
            }).enter(blockId("config"), { owner: "me" }),
          ),
        ).pipe(Effect.timeout("2 seconds")),
      )
    }
    expect(
      await entering({
        errors: {},
        rejected: { owner: "It is read-only." },
        unreviewed: [],
        sequence: 7,
      }),
    ).toEqual({ said: "owner: It is read-only.", sequence: 7 })
    expect(
      await entering(fails({ _tag: "UnknownBlock", session: SESSION, block: "config" })),
    ).toEqual({
      said: "The engine has no block config in this runbook's session.",
      sequence: undefined,
    })
  })

  it("sends each request once the engine answered the one before, in the order asked", async () => {
    let answerValues = () => {}
    const answered: string[] = []
    const main = fakeMain((tag, payload) => {
      if (tag === "GetSession" || tag === "GetBlock") return undefined
      if (tag === "RunBlock") return { _tag: "Submitted" }
      if (tag === "ResolveApproval") return null
      const values = JSON.stringify(payload)
      // The first values wait until the test answers them.
      return answered.length > 0
        ? (answered.push(values), { errors: {}, rejected: {}, unreviewed: [] })
        : new Promise((done) => {
            answerValues = () => {
              answered.push(values)
              done({ errors: {}, rejected: {}, unreviewed: [] })
            }
          })
    })
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngineClient(main.bridge)
          const following = followingOf(engine, Schema.decodeSync(SessionId)(SESSION), {
            document: OPENED,
            settings: Schema.decodeUnknownSync(Settings)(SETTINGS),
          })
          const block = blockId("config")
          // A form's values (`enter`), and an answer to an agent's request, wait their turn with a view's requests.
          const asks = [
            following.act(block, { _tag: "SetValues", values: { region: "e" } }),
            following.enter(block, { region: "eu" }),
            following.act(block, { _tag: "RunBlock" }),
            following.resolve(block, Schema.decodeSync(ApprovalId)("a-1"), false),
          ]
          const all = yield* Effect.forkChild(Effect.all(asks, { concurrency: "unbounded" }))
          yield* Effect.sleep("50 millis")
          expect(main.asked.map(({ tag }) => tag)).toEqual(["SetValues"])
          answerValues()
          yield* Fiber.join(all)
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
    expect(main.asked.map(({ tag }) => tag)).toEqual([
      "SetValues",
      "SetValues",
      "RunBlock",
      "ResolveApproval",
    ])
    expect(answered.map((values) => JSON.parse(values).values.region)).toEqual(["e", "eu"])
  })

  it("answers an agent's request as the person, and says when the engine no longer holds it", async () => {
    const resolving = async (answer: unknown, approve: boolean) => {
      const main = fakeMain((tag) => (tag === "ResolveApproval" ? answer : undefined))
      const said = await Effect.runPromise(
        Effect.scoped(
          Effect.flatMap(makeEngineClient(main.bridge), (engine) =>
            followingOf(engine, Schema.decodeSync(SessionId)(SESSION), {
              document: OPENED,
              settings: Schema.decodeUnknownSync(Settings)(SETTINGS),
            }).resolve(blockId("setup"), Schema.decodeSync(ApprovalId)("a-1"), approve),
          ),
        ).pipe(Effect.timeout("2 seconds")),
      )
      return { said, asked: main.asked }
    }
    expect(await resolving(null, true)).toEqual({
      said: undefined,
      asked: [
        { tag: "ResolveApproval", payload: { session: SESSION, approval: "a-1", approve: true } },
      ],
    })
    expect((await resolving(null, false)).asked).toEqual([
      { tag: "ResolveApproval", payload: { session: SESSION, approval: "a-1", approve: false } },
    ])
    expect((await resolving(fails({ _tag: "UnknownApproval", approval: "a-1" }), true)).said).toBe(
      "The engine no longer holds the agent's request: it was answered or withdrawn.",
    )
    expect(
      (
        await resolving(
          fails({
            _tag: "Forbidden",
            command: "ResolveApproval",
            origin: "agent",
            reason: "personOnly",
          }),
          true,
        )
      ).said,
    ).toBe("The engine doesn't take that from this window.")
  })

  it("says the engine failed when the call dies, rather than saying nothing", async () => {
    const { said } = await asking(dies({ name: "Error", message: "the block's run threw" }), {
      _tag: "RunBlock",
    })
    expect(said).toBe("The engine failed: the block's run threw")
  })

  it("says what failed when the engine refuses the call", async () => {
    const main = fakeMain(() => fails({ _tag: "UnknownBlock", session: SESSION, block: "setup" }))
    const said = await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(makeEngineClient(main.bridge), (engine) =>
          followingOf(engine, Schema.decodeSync(SessionId)(SESSION), {
            document: OPENED,
            settings: Schema.decodeUnknownSync(Settings)(SETTINGS),
          }).act(blockId("setup"), { _tag: "ResetBlock" }),
        ),
      ).pipe(Effect.timeout("2 seconds")),
    )
    expect(said).toBe("The engine has no block setup in this runbook's session.")
  })
})

describe("a block's frame, following the engine", () => {
  /**
   * The form `config`, its one required field empty, drawn over an engine a
   * fake main serves. The person pastes a value into the field and presses
   * Submit before the engine answers the value. Then the engine answers it,
   * and has the form as `answered` from then, and a RunBlock answered `ran`.
   * Gives the commands main was asked before and after that answer, and
   * the field's errors and the frame's said line once the window has it.
   */
  const pressedBeforeTheAnswer = async (answered: Record<string, unknown>, ran: unknown) => {
    let config: Record<string, unknown> = {
      block: "config",
      tag: "Example",
      class: "form",
      status: { _tag: "NeedsInput", fields: ["region"] },
      actions: ["setValues", "confirmValues"],
      runNeedsInput: true,
      outputs: {},
      fields: [{ ...REGION, error: "Region is required" }],
      sequence: 2,
    }
    let answerValues = () => {}
    const main = fakeMain((tag) => {
      switch (tag) {
        case "GetSession":
          return {
            session: SESSION,
            name: "deploy",
            path: RUNBOOK,
            sequence: 2,
            trust: { trusted: true, hash: `sha256:${"0".repeat(64)}` },
            blocks: [config],
            shown: [],
            warnings: [],
          }
        case "GetBlock":
          return config
        case "GetDocument":
          return OPENED_JSON
        // The value waits until the test answers it.
        case "SetValues":
          return new Promise((done) => {
            answerValues = () => done({ errors: {}, rejected: {}, unreviewed: [], sequence: 3 })
          })
        case "RunBlock":
          return ran
        default:
          return undefined
      }
    })
    const user = userEvent.setup()
    const asked = () =>
      main.asked.map(({ tag }) => tag).filter((tag) => tag === "SetValues" || tag === "RunBlock")
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngineClient(main.bridge)
          const following = followingOf(engine, Schema.decodeSync(SessionId)(SESSION), {
            document: OPENED,
            settings: Schema.decodeUnknownSync(Settings)(SETTINGS),
          })
          yield* Effect.acquireRelease(Effect.sync(following.start), (stop) => Effect.sync(stop))
          const viewAt = (sequence: number) =>
            Effect.gen(function* () {
              while (following.live.get().blocks.get("config")?.sequence !== sequence)
                yield* Effect.sleep("5 millis")
            })
          yield* viewAt(2)
          render(
            <FollowingContext value={following}>
              <Markdown
                document={{
                  tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
                  blocks: [{ ...placed({ id: "config", class: "form" }), index: 0 }],
                }}
                runbook={RUNBOOK}
                session={SESSION}
              />
            </FollowingContext>,
          )
          yield* Effect.promise(async () => {
            await user.click(screen.getByRole("textbox", { name: /^region/i }))
            await user.paste("eu-west-1")
            await user.click(screen.getByRole("button", { name: "Submit" }))
          })
          const before = asked()
          // The answer, and what the window does with it, as React takes them.
          yield* Effect.promise(() =>
            inReact(async () => {
              config = { ...config, ...answered, sequence: 3 }
              answerValues()
              main.stream("Events", [
                {
                  session: SESSION,
                  sequence: 3,
                  at: "2026-12-04T12:00:00.000Z",
                  event: { _tag: "FieldsChanged", block: "config", fields: [] },
                },
              ])
              await Effect.runPromise(viewAt(3))
              // What the press does once the window has the answer.
              await Effect.runPromise(Effect.sleep("50 millis"))
            }),
          )
          return {
            before,
            after: asked(),
            errors: Array.from(
              globalThis.document.querySelectorAll(".form-error"),
              (error) => error.textContent,
            ),
            said: globalThis.document.querySelector(".block-said")?.textContent,
          }
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
  }

  it("submits a form whose last required value the person typed just before pressing Submit, once the engine has the value", async () => {
    const { before, after, errors } = await pressedBeforeTheAnswer(
      {
        status: { _tag: "Idle" },
        actions: ["setValues", "confirmValues", "run"],
        runNeedsInput: undefined,
        fields: [{ ...REGION, value: { _tag: "Shown", value: "eu-west-1" } }],
      },
      { _tag: "Submitted" },
    )
    // The press goes after the value, and only once the engine answered it.
    expect([before, after]).toEqual([["SetValues"], ["SetValues", "RunBlock"]])
    expect(errors).toEqual([])
  })

  it("shows the errors that still hold once the engine answers a value typed just before Submit, and submits nothing", async () => {
    const { after, errors } = await pressedBeforeTheAnswer(
      {
        fields: [
          {
            ...REGION,
            value: { _tag: "Shown", value: "eu-west-1" },
            error: "Region must be one of us-east-1, us-west-2",
          },
        ],
      },
      { _tag: "Refused", reason: { _tag: "NeedsInput", fields: ["region"] } },
    )
    expect(after.at(0)).toBe("SetValues")
    expect(errors).toEqual(["Region must be one of us-east-1, us-west-2"])
  })

  it("asks nothing for a Submit pressed once the window has the engine's view at its answer to every value typed, and counts the errors that hold; a press while the view is behind the latest answer goes to the engine", async () => {
    const INVALID = "Region must be one of us-east-1, us-west-2"
    let config: Record<string, unknown> = {
      block: "config",
      tag: "Example",
      class: "form",
      status: { _tag: "NeedsInput", fields: ["region"] },
      actions: ["setValues", "confirmValues"],
      runNeedsInput: true,
      outputs: {},
      fields: [{ ...REGION, error: "Region is required" }],
      sequence: 2,
    }
    // Each value waits until the test answers it, with the event it logs: 3, then 4.
    const answers: Array<() => void> = []
    let logged = 2
    const main = fakeMain((tag) => {
      switch (tag) {
        case "GetSession":
          return {
            session: SESSION,
            name: "deploy",
            path: RUNBOOK,
            sequence: 2,
            trust: { trusted: true, hash: `sha256:${"0".repeat(64)}` },
            blocks: [config],
            shown: [],
            warnings: [],
          }
        case "GetBlock":
          return config
        case "GetDocument":
          return OPENED_JSON
        case "SetValues": {
          logged += 1
          const sequence = logged
          return new Promise((done) => {
            answers.push(() => done({ errors: {}, rejected: {}, unreviewed: [], sequence }))
          })
        }
        case "RunBlock":
          return { _tag: "Refused", reason: { _tag: "NeedsInput", fields: ["region"] } }
        default:
          return undefined
      }
    })
    const user = userEvent.setup()
    const asked = () =>
      main.asked.map(({ tag }) => tag).filter((tag) => tag === "SetValues" || tag === "RunBlock")
    const count = () =>
      screen.queryByText(/above\. Please fix (it|them) before generating\.$/)?.textContent
    const steps = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngineClient(main.bridge)
          const following = followingOf(engine, Schema.decodeSync(SessionId)(SESSION), {
            document: OPENED,
            settings: Schema.decodeUnknownSync(Settings)(SETTINGS),
          })
          yield* Effect.acquireRelease(Effect.sync(following.start), (stop) => Effect.sync(stop))
          const viewAt = (sequence: number) =>
            Effect.gen(function* () {
              while (following.live.get().blocks.get("config")?.sequence !== sequence)
                yield* Effect.sleep("5 millis")
            })
          yield* viewAt(2)
          render(
            <FollowingContext value={following}>
              <Markdown
                document={{
                  tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
                  blocks: [{ ...placed({ id: "config", class: "form" }), index: 0 }],
                }}
                runbook={RUNBOOK}
                session={SESSION}
              />
            </FollowingContext>,
          )
          /** Types `more` after the field's value, and has the engine answer it. */
          const typed = (more: string) =>
            Effect.promise(async () => {
              await user.click(screen.getByRole("textbox", { name: /^region/i }))
              await user.paste(more)
              await inReact(async () => {
                answers.shift()?.()
                await Effect.runPromise(Effect.sleep("50 millis"))
              })
            })
          /** The view of the field holding `value`, still invalid, at the latest answer's event. */
          const viewed = (value: string) =>
            Effect.promise(() =>
              inReact(async () => {
                config = {
                  ...config,
                  fields: [{ ...REGION, value: { _tag: "Shown", value }, error: INVALID }],
                  sequence: logged,
                }
                main.stream("Events", [
                  {
                    session: SESSION,
                    sequence: logged,
                    at: "2026-12-04T12:00:00.000Z",
                    event: { _tag: "FieldsChanged", block: "config", fields: [] },
                  },
                ])
                await Effect.runPromise(viewAt(logged))
                await Effect.runPromise(Effect.sleep("50 millis"))
              }),
            )
          const pressed = Effect.promise(async () => {
            await user.click(screen.getByRole("button", { name: "Submit" }))
            await inReact(() => Effect.runPromise(Effect.sleep("50 millis")))
            return { asked: asked(), count: count() }
          })
          yield* typed("eu")
          yield* viewed("eu")
          // The engine answered "eu-west" at 4; the window's view is still the one at 3.
          yield* typed("-west")
          const behind = yield* pressed
          yield* viewed("eu-west")
          const atTheAnswer = yield* pressed
          return { behind, atTheAnswer }
        }),
      ).pipe(Effect.timeout("3 seconds")),
    )
    expect(steps).toEqual({
      behind: { asked: ["SetValues", "SetValues", "RunBlock"], count: undefined },
      atTheAnswer: {
        asked: ["SetValues", "SetValues", "RunBlock"],
        count: "There is 1 validation error above. Please fix it before generating.",
      },
    })
  })

  it("moves from Ready to Running to Done as the engine's events say, offering what each takes", async () => {
    let greet: Record<string, unknown> = {
      block: "greet",
      tag: "Example",
      class: "task",
      status: { _tag: "Idle" },
      actions: ["run"],
      outputs: {},
    }
    const main = fakeMain((tag) =>
      tag === "GetSession"
        ? {
            session: SESSION,
            name: "deploy",
            path: RUNBOOK,
            sequence: 2,
            trust: { trusted: true, hash: `sha256:${"0".repeat(64)}` },
            blocks: [greet],
            shown: [],
            warnings: [],
          }
        : tag === "GetBlock"
          ? greet
          : tag === "GetDocument"
            ? OPENED_JSON
            : undefined,
    )
    const shownAfter = (live: Live) => {
      const store = makeLiveStore()
      store.set(live)
      return page(
        {
          live: store,
          settings: makeSettingsStore(undefined),
          trusting: makeTrustingStore(),
          reloading: makeReloadingStore(),
          scriptFiles: NO_SCRIPT_FILES,
          nextFiles: NO_NEXT_FILES,
          sessionFolder: NO_SESSION_FOLDER,
          act: () => Effect.never,
          enterOutput: () => Effect.succeed(undefined),
          markDone: () => Effect.succeed(undefined),
          enter: () => Effect.succeed({ said: undefined, sequence: undefined }),
          resolve: () => Effect.succeed(undefined),
          trust: () => Effect.void,
          forgetTrust: () => Effect.void,
          reload: () => Effect.void,
          hide: () => Effect.void,
          notKept: makeNotKeptStore(),
          keepWidth: () => Effect.void,
          pickPath: () => Effect.succeed({ _tag: "Cancelled" }),
          previewMarkdown: () =>
            Effect.succeed({
              _tag: "Failed",
              said: "Couldn't preview: No engine answers previews.",
            }),
          lookup: () => Effect.succeed({ _tag: "Failed", said: "No engine answers lookups." }),
        },
        placed({ id: "greet" }),
      )
    }
    const seen: string[] = []
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngineClient(main.bridge)
          const shown = yield* Queue.unbounded<Live>()
          yield* Effect.forkScoped(
            follow(
              engine,
              Schema.decodeSync(SessionId)(SESSION),
              OPENED,
              makeSettingsStore(undefined),
              (live) => Queue.offerUnsafe(shown, live),
            ),
          )
          seen.push(shownAfter(yield* Queue.take(shown)))
          greet = { ...greet, status: { _tag: "Running" }, actions: ["cancel", "reset"] }
          main.stream("Events", [
            {
              session: SESSION,
              sequence: 3,
              at: "2026-11-26T12:00:00.000Z",
              event: { _tag: "BlockStatusChanged", block: "greet", status: { _tag: "Running" } },
            },
          ])
          seen.push(shownAfter(yield* Queue.take(shown)))
          greet = {
            ...greet,
            status: { _tag: "Done", outcome: "success" },
            actions: ["run", "reset"],
          }
          main.stream("Events", [
            {
              session: SESSION,
              sequence: 4,
              at: "2026-11-26T12:00:01.000Z",
              event: {
                _tag: "BlockStatusChanged",
                block: "greet",
                status: { _tag: "Done", outcome: "success" },
              },
            },
          ])
          seen.push(shownAfter(yield* Queue.take(shown)))
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
    const [ready, running, done] = seen
    expect(ready).toContain('data-status="Idle"')
    expect(ready).not.toContain('class="block-status"')
    expect(ready).toContain(">Run</button>")
    expect(running).toContain('<p class="block-status">Running...</p>')
    expect(running).toContain("Stop</button>")
    expect(done).toContain('<p class="block-status">Done</p>')
  })

  it("says the words a task's own field picks for its run once the engine says the field changed, reading the block again", async () => {
    // A task whose own field picks its words, as GitClone's source does: the engine sends them in its view.
    let ship: Record<string, unknown> = {
      block: "ship",
      tag: "Example",
      class: "task",
      status: { _tag: "Idle" },
      actions: ["run"],
      outputs: {},
      labels: { run: "Ship", running: "Shipping" },
    }
    const main = fakeMain((tag) =>
      tag === "GetSession"
        ? {
            session: SESSION,
            name: "deploy",
            path: RUNBOOK,
            sequence: 2,
            trust: { trusted: true, hash: `sha256:${"0".repeat(64)}` },
            blocks: [ship],
            shown: [],
            warnings: [],
          }
        : tag === "GetBlock"
          ? ship
          : tag === "GetDocument"
            ? OPENED_JSON
            : undefined,
    )
    const shownAfter = (live: Live) => {
      const store = makeLiveStore()
      store.set(live)
      return page({ ...followingViews(), live: store }, placed({ id: "ship" }))
    }
    const seen: string[] = []
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngineClient(main.bridge)
          const shown = yield* Queue.unbounded<Live>()
          yield* Effect.forkScoped(
            follow(
              engine,
              Schema.decodeSync(SessionId)(SESSION),
              OPENED,
              makeSettingsStore(undefined),
              (live) => Queue.offerUnsafe(shown, live),
            ),
          )
          seen.push(shownAfter(yield* Queue.take(shown)))
          // The person set the field: the engine logs the block's own FieldsChanged, and its view has new words.
          ship = { ...ship, labels: { run: "Use This One", running: "Using it" } }
          main.stream("Events", [
            {
              session: SESSION,
              sequence: 3,
              at: "2026-11-26T12:00:00.000Z",
              event: { _tag: "FieldsChanged", block: "ship", fields: [] },
            },
          ])
          seen.push(shownAfter(yield* Queue.take(shown)))
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
    const [before, after] = seen
    expect(before).toContain(">Ship</button>")
    expect(after).toContain(">Use This One</button>")
    expect(after).not.toContain(">Ship</button>")
    expect(main.asked.filter(({ tag }) => tag === "GetBlock")).toHaveLength(2)
  })
})

/** `following`, with instruction mode `on`. */
const inInstructionMode = (following: Following, on = true): Following => ({
  ...following,
  settings: makeSettingsStore(
    Schema.decodeUnknownSync(Settings)({ ...SETTINGS, instructionMode: on }),
  ),
})

const DEPLOY = [
  { kind: "text", markdown: "Run this command:" },
  { kind: "code", language: "bash", code: "tofu apply" },
]

describe("instruction mode", () => {
  it("shows a task's instruction in place of its view, each command to copy, and offers no Run", () => {
    const shown = page(
      inInstructionMode(
        followingViews(view("deploy", { _tag: "Idle" }, { actions: ["run"], instruction: DEPLOY })),
      ),
      placed({ id: "deploy" }),
    )
    expect(shown).toContain("<p>Run this command:</p>")
    expect(shown).toContain(
      '<pre class="block-command"><code class="language-bash">tofu apply</code></pre>',
    )
    expect(shown).not.toContain(">Run</button>")
    expect(shown).not.toContain("block-status")
  })

  it("offers no run in a task's own words either, nor says it runs", () => {
    const labels = { run: "Probe", running: "Probing" }
    const shown = (status: Record<string, unknown>) =>
      page(
        inInstructionMode(
          followingViews(view("tools", status, { actions: ["run"], instruction: DEPLOY, labels })),
        ),
        placed({ id: "tools" }),
      )
    expect(shown({ _tag: "Idle" })).not.toContain(">Probe</button>")
    expect(shown({ _tag: "Running" })).not.toContain("Probing")
  })

  it("draws a text step's markdown from its tree, and one with no tree as written", () => {
    const words = (value: string) => ({ type: "text", value })
    const shown = page(
      inInstructionMode(
        followingViews(
          view(
            "deploy",
            { _tag: "Idle" },
            {
              actions: ["run"],
              instruction: [
                {
                  kind: "text",
                  markdown: "Run **this** with `tofu`.",
                  tree: {
                    type: "root",
                    children: [
                      {
                        type: "paragraph",
                        children: [
                          words("Run "),
                          { type: "strong", children: [words("this")] },
                          words(" with "),
                          { type: "inlineCode", value: "tofu" },
                          words("."),
                        ],
                      },
                    ],
                  },
                },
                { kind: "text", markdown: "> > too **deep**" },
              ],
            },
          ),
        ),
      ),
      placed({ id: "deploy" }),
    )
    expect(shown).toContain("<p>Run <strong>this</strong> with <code>tofu</code>.</p>")
    expect(shown).not.toContain("**this**")
    expect(shown).toContain("<p>&gt; &gt; too **deep**</p>")
  })

  it("draws no source view, since the instruction shows the script", () => {
    const deploy = placed({ id: "deploy", scriptFiles: ["deploy.sh"] })
    const following = (on: boolean) =>
      inInstructionMode(
        followingViews(view("deploy", { _tag: "Idle" }, { actions: ["run"], instruction: DEPLOY })),
        on,
      )
    expect(page(following(true), deploy)).not.toContain("source-view")
    expect(page(following(false), deploy)).toContain('aria-label="Source of deploy.sh"')
  })

  it("shows the view as usual when it is off", () => {
    const shown = page(
      inInstructionMode(
        followingViews(view("deploy", { _tag: "Idle" }, { actions: ["run"], instruction: DEPLOY })),
        false,
      ),
      placed({ id: "deploy" }),
    )
    expect(shown).toContain(">Run</button>")
    expect(shown).not.toContain("tofu apply")
  })

  it("is the mode the window last read the session for, once it has, not the setting", () => {
    const deploy = view("deploy", { _tag: "Idle" }, { actions: ["run"], instruction: DEPLOY })
    const readFor = (instructionMode: boolean, setting: boolean) => {
      const following = inInstructionMode(followingViews(deploy), setting)
      const live = makeLiveStore()
      live.set({ ...following.live.get(), instructionMode })
      return page({ ...following, live }, placed({ id: "deploy" }))
    }
    const onInSettings = readFor(false, true)
    expect(onInSettings).toContain(">Run</button>")
    expect(onInSettings).not.toContain("tofu apply")
    const onAsRead = readFor(true, false)
    expect(onAsRead).toContain("tofu apply")
    expect(onAsRead).not.toContain(">Run</button>")
  })

  it("shows a credential block's instruction, its links as links, and a form as it is", () => {
    const shown = page(
      inInstructionMode(
        followingViews(
          view(
            "cloud",
            { _tag: "Idle" },
            {
              class: "credential",
              instruction: [
                { kind: "text", markdown: "Sign in to the account you use." },
                { kind: "link", label: "The cloud's console", url: "https://console.example.com/" },
                { kind: "link", label: "A local file", url: "file:///etc/passwd" },
              ],
            },
          ),
          view(
            "config",
            { _tag: "Idle" },
            { class: "form", actions: ["run", "setValues"], fields: [REGION] },
          ),
        ),
      ),
      placed({ id: "cloud", class: "credential" }),
      placed({ id: "config", class: "form" }),
    )
    expect(shown).toContain("<p>Sign in to the account you use.</p>")
    expect(shown).toContain('<a href="https://console.example.com/">The cloud&#x27;s console</a>')
    expect(shown).toContain("A local file (file:///etc/passwd)")
    expect(shown).not.toContain("this sign-in yet")
    // A form's fields, which the person fills in for the instructions, and nothing to run.
    expect(shown).toContain('data-testid="field-region"')
    expect(shown).not.toContain(">Submit</button>")
  })

  it("runs nothing, even when a view asks as it draws", () => {
    const asked: string[] = []
    const Asks: View<Schema.Json, Schema.Json, Schema.Json> = ({ act }) => {
      act({ _tag: "RunBlock" })
      return <p>A view that asks.</p>
    }
    const following = (on: boolean): Following => ({
      ...inInstructionMode(
        followingViews(view("deploy", { _tag: "Idle" }, { actions: ["run"], instruction: DEPLOY })),
        on,
      ),
      act: (block, request) => {
        asked.push(`${request._tag} ${block}`)
        return Effect.never
      },
    })
    const drawn = (on: boolean, block: DocumentBlock) =>
      renderToStaticMarkup(
        <ViewsContext value={{ Example: Asks }}>
          <FollowingContext value={following(on)}>
            <Markdown
              document={{
                tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
                blocks: [block],
              }}
              runbook={RUNBOOK}
              session={SESSION}
            />
          </FollowingContext>
        </ViewsContext>,
      )
    expect(drawn(true, placed({ id: "deploy", props: {} }))).not.toContain("A view that asks.")
    expect(
      drawn(true, placed({ id: "deploy", class: "display", step: false, props: {} })),
    ).toContain("A view that asks.")
    expect(asked).toEqual([])
    drawn(false, placed({ id: "deploy", props: {} }))
    expect(asked).toEqual(["RunBlock deploy"])
  })

  it("takes a form's values, which its instruction reads, while it runs nothing", () => {
    const asked: string[] = []
    const Enters: View<Schema.Json, Schema.Json, Schema.Json> = ({ act }) => {
      act({ _tag: "SetValues", values: { region: "us-east-1" } })
      act({ _tag: "ResetBlock" })
      return <p>A form.</p>
    }
    renderToStaticMarkup(
      <ViewsContext value={{ Example: Enters }}>
        <FollowingContext
          value={{
            ...inInstructionMode(
              followingViews(view("deploy", { _tag: "Idle" }, { class: "form", actions: [] })),
            ),
            act: (block, request) => {
              asked.push(`${request._tag} ${block}`)
              return Effect.never
            },
          }}
        >
          <Markdown
            document={{
              tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
              blocks: [placed({ id: "deploy", class: "form", step: true, props: {} })],
            }}
            runbook={RUNBOOK}
            session={SESSION}
          />
        </FollowingContext>
      </ViewsContext>,
    )
    expect(asked).toEqual(["SetValues deploy"])
  })

  /** The task `gen` in instruction mode, its own view `Own`, the engine having sent `shown` of it. */
  const instructedTask = (
    Own: View<Schema.Json, Schema.Json, Schema.Json>,
    shown: Omit<ShownView, "index"> | undefined,
    act: Following["act"] = () => Effect.never,
    sessionFolder: Following["sessionFolder"] = NO_SESSION_FOLDER,
  ) => {
    const following = inInstructionMode(
      followingViews(
        view(
          "gen",
          { _tag: "Idle" },
          {
            actions: ["run"],
            instruction: [{ kind: "text", markdown: "Save the file above as a.txt." }],
          },
        ),
      ),
    )
    const live = makeLiveStore()
    live.set({
      ...following.live.get(),
      shown: new Map(shown === undefined ? [] : [[0, { index: 0, ...shown }]]),
    })
    return renderToStaticMarkup(
      <ViewsContext value={{ Run: Own }}>
        <FollowingContext value={{ ...following, live, act, sessionFolder }}>
          <Markdown
            document={{
              tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
              blocks: [placed({ id: "gen", block: "Run", class: "task", props: {} })],
            }}
            runbook={RUNBOOK}
            session={SESSION}
          />
        </FollowingContext>
      </ViewsContext>,
    )
  }

  /** A task's own view that draws its view data, a file's text, and what it waits for. */
  const Previews: View<Schema.Json, Schema.Json, Schema.Json> = ({ viewData, blockers }) =>
    viewData === undefined ? (
      <p>No view data.</p>
    ) : (
      <div className="toy">
        {viewData._tag === "Read" ? JSON.stringify(viewData.data) : viewData._tag}
        {viewData._tag === "Waiting" ? blockers?.(viewData.by) : null}
      </div>
    )

  it("draws a task's own view with its view data above its instruction, as today's TemplateInline draws its file", () => {
    const shown = instructedTask(Previews, {
      viewData: { _tag: "Read", data: "name = edge" },
    })
    expect(shown).toContain('<div class="toy">&quot;name = edge&quot;</div>')
    expect(shown.indexOf("name = edge")).toBeLessThan(shown.indexOf("Save the file above"))
    expect(shown).not.toContain(">Run</button>")
    const waiting = instructedTask(Previews, {
      viewData: waitingOn([{ _tag: "WaitingFor", block: "gone", capability: "run" }]),
    })
    expect(waiting).toContain('<code class="block-link">gone</code> to run successfully')
  })

  it("sends nothing the view of a task with view data asks for but a form's values: no run, which is its Generate", () => {
    const asked: string[] = []
    const Asks: View<Schema.Json, Schema.Json, Schema.Json> = ({ act }) => {
      act({ _tag: "RunBlock" })
      act({ _tag: "ResetBlock" })
      act({ _tag: "CancelBlock" })
      act({ _tag: "SetValues", values: { name: "edge" } })
      return <p>A view that asks.</p>
    }
    const shown = instructedTask(Asks, { viewData: { _tag: "Reading" } }, (block, request) => {
      asked.push(`${request._tag} ${block}`)
      return Effect.never
    })
    expect(shown).toContain("A view that asks.")
    expect(asked).toEqual(["SetValues gen"])
  })

  it("draws no view of a task with no view data, only its instruction", () => {
    const shown = instructedTask(Previews, undefined)
    expect(shown).not.toContain("No view data.")
    expect(shown).toContain("Save the file above as a.txt.")
    const titled = instructedTask(Previews, { title: "Generate the file" })
    expect(titled).not.toContain("No view data.")
  })

  it("tells a block's own view whether the window is in instruction mode, a display's and a task's drawn above its instruction", () => {
    const Says: View<Schema.Json, Schema.Json, Schema.Json> = ({ instructionMode }) => (
      <p className="toy">{instructionMode ? "instruction mode" : "not instruction mode"}</p>
    )
    const display = (on: boolean) =>
      renderToStaticMarkup(
        <ViewsContext value={{ Example: Says }}>
          <FollowingContext value={inInstructionMode(followingViews(), on)}>
            <Markdown
              document={{
                tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
                blocks: [placed({ id: "deploy", class: "display", step: false, props: {} })],
              }}
              runbook={RUNBOOK}
              session={SESSION}
            />
          </FollowingContext>
        </ViewsContext>,
      )
    expect(display(true)).toContain('<p class="toy">instruction mode</p>')
    expect(display(false)).toContain('<p class="toy">not instruction mode</p>')
    expect(instructedTask(Says, { viewData: { _tag: "Read", data: "a" } })).toContain(
      '<p class="toy">instruction mode</p>',
    )
    const task = renderToStaticMarkup(
      <ViewsContext value={{ Run: Says }}>
        <FollowingContext value={followingViews(view("gen", { _tag: "Idle" }))}>
          <Markdown
            document={{
              tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
              blocks: [placed({ id: "gen", block: "Run", class: "task", props: {} })],
            }}
            runbook={RUNBOOK}
            session={SESSION}
          />
        </FollowingContext>
      </ViewsContext>,
    )
    expect(task).toContain('<p class="toy">not instruction mode</p>')
  })

  /** A view that says the session's folder it is told, or that it is told none. */
  const SaysFolder: View<Schema.Json, Schema.Json, Schema.Json> = ({ sessionFolder }) => (
    <p className="toy">{sessionFolder ?? "no folder yet"}</p>
  )
  const FOLDER = "/work/sessions/s1"
  const folderOf = (folder: string | undefined): Following["sessionFolder"] => ({
    get: () => folder,
    subscribe: () => () => undefined,
  })
  const toy = (said: string) => `<p class="toy">${said}</p>`
  /** `block`, drawn by `SaysFolder` as the `Own` view of its tag, in a window whose session folder is `folder`. */
  const drawnIn = (block: ReturnType<typeof placed>, tag: string, folder: string | undefined) =>
    renderToStaticMarkup(
      <ViewsContext value={{ [tag]: SaysFolder }}>
        <FollowingContext
          value={{
            ...followingViews(view("gen", { _tag: "Idle" })),
            sessionFolder: folderOf(folder),
          }}
        >
          <Markdown
            document={{
              tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
              blocks: [block],
            }}
            runbook={RUNBOOK}
            session={SESSION}
          />
        </FollowingContext>
      </ViewsContext>,
    )

  it("tells a task's own view the session's folder once the window has read it, and nothing before", () => {
    const task = placed({ id: "gen", block: "Run", class: "task", props: {} })
    expect(drawnIn(task, "Run", undefined)).toContain(toy("no folder yet"))
    expect(drawnIn(task, "Run", FOLDER)).toContain(toy(FOLDER))
  })

  it("tells a display block's own view, which is its whole body, the session's folder once the window has read it, and nothing before", () => {
    const display = placed({ id: "deploy", class: "display", step: false, props: {} })
    expect(drawnIn(display, "Example", undefined)).toContain(toy("no folder yet"))
    expect(drawnIn(display, "Example", FOLDER)).toContain(toy(FOLDER))
  })

  it("tells a task's own view in instruction mode the session's folder once the window has read it, and nothing before", () => {
    const data = { viewData: { _tag: "Read", data: "a" } } as const
    expect(instructedTask(SaysFolder, data)).toContain(toy("no folder yet"))
    expect(instructedTask(SaysFolder, data, undefined, folderOf(FOLDER))).toContain(toy(FOLDER))
  })

  it("sends no Cancel and no credential action a view asks for", () => {
    const asked: string[] = []
    const Asks: View<Schema.Json, Schema.Json, Schema.Json> = ({ act }) => {
      act({ _tag: "CancelBlock" })
      act({ _tag: "ActOnCredential", action: { _tag: "Confirm" } })
      return <p>A view that asks.</p>
    }
    // A display block's view draws in instruction mode, so it asks then too.
    const drawn = (on: boolean) =>
      renderToStaticMarkup(
        <ViewsContext value={{ Example: Asks }}>
          <FollowingContext
            value={{
              ...inInstructionMode(followingViews(), on),
              act: (block, request) => {
                asked.push(`${request._tag} ${block}`)
                return Effect.never
              },
            }}
          >
            <Markdown
              document={{
                tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
                blocks: [placed({ id: "deploy", class: "display", step: false, props: {} })],
              }}
              runbook={RUNBOOK}
              session={SESSION}
            />
          </FollowingContext>
        </ViewsContext>,
      )
    expect(drawn(true)).toContain("A view that asks.")
    expect(asked).toEqual([])
    drawn(false)
    expect(asked).toEqual(["CancelBlock deploy", "ActOnCredential deploy"])
  })

  it("keeps following the session when watching the settings fails", async () => {
    let deploy: Record<string, unknown> = {
      block: "deploy",
      tag: "Example",
      class: "task",
      status: { _tag: "Idle" },
      actions: ["run"],
      outputs: {},
      instruction: DEPLOY,
    }
    const main = fakeMain((tag) =>
      tag === "GetSession"
        ? {
            session: SESSION,
            name: "deploy",
            path: RUNBOOK,
            sequence: 2,
            trust: { trusted: true, hash: `sha256:${"0".repeat(64)}` },
            blocks: [deploy],
            shown: [],
            warnings: [],
          }
        : tag === "GetBlock"
          ? deploy
          : tag === "GetDocument"
            ? OPENED_JSON
            : undefined,
    )
    const statuses: Array<string | undefined> = []
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngineClient(main.bridge)
          const following = followingOf(engine, Schema.decodeSync(SessionId)(SESSION), {
            document: OPENED,
            settings: Schema.decodeUnknownSync(Settings)(SETTINGS),
          })
          const changes = yield* Queue.unbounded<void>()
          following.live.subscribe(() => Queue.offerUnsafe(changes, undefined))
          yield* Effect.acquireRelease(Effect.sync(following.start), (stop) => Effect.sync(stop))
          yield* Queue.take(changes)
          // deploy is a task's view, which has a status.
          const statusNow = () => {
            const now = following.live.get().blocks.get("deploy")
            return now?.class === "task" ? now.status._tag : undefined
          }
          statuses.push(statusNow())
          main.end("WatchSettings", dies({ name: "Error", message: "the settings file vanished" }))
          // The watch's defect arrives before the run starts.
          yield* Effect.sleep("50 millis")
          deploy = { ...deploy, status: { _tag: "Running" }, actions: ["cancel"] }
          main.stream("Events", [
            {
              session: SESSION,
              sequence: 3,
              at: "2026-11-26T12:00:00.000Z",
              event: { _tag: "BlockStatusChanged", block: "deploy", status: { _tag: "Running" } },
            },
          ])
          yield* Queue.take(changes)
          statuses.push(statusNow())
          expect(following.live.get().ended).toBeUndefined()
          expect(following.settings.get()?.instructionMode).toBe(false)
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
    expect(statuses).toEqual(["Idle", "Running"])
  })

  it("shows a change of the setting as the engine streams it, without a reload, once the window has read the session for it", async () => {
    const deploy = {
      block: "deploy",
      tag: "Example",
      class: "task",
      status: { _tag: "Idle" },
      actions: ["run"],
      outputs: {},
      instruction: DEPLOY,
    }
    const main = fakeMain((tag) =>
      tag === "GetSession"
        ? {
            session: SESSION,
            name: "deploy",
            path: RUNBOOK,
            trust: { trusted: true, hash: `sha256:${"0".repeat(64)}` },
            blocks: [deploy],
            shown: [],
            warnings: [],
          }
        : tag === "GetBlock"
          ? deploy
          : tag === "GetDocument"
            ? OPENED_JSON
            : undefined,
    )
    const shown: string[] = []
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* makeEngineClient(main.bridge)
          const following = followingOf(engine, Schema.decodeSync(SessionId)(SESSION), {
            document: OPENED,
            settings: Schema.decodeUnknownSync(Settings)(SETTINGS),
          })
          const changes = yield* Queue.unbounded<void>()
          following.live.subscribe(() => Queue.offerUnsafe(changes, undefined))
          yield* Effect.acquireRelease(Effect.sync(following.start), (stop) => Effect.sync(stop))
          yield* Queue.take(changes)
          shown.push(page(following, placed({ id: "deploy" })))
          main.stream("WatchSettings", [
            {
              settings: { ...SETTINGS, instructionMode: true },
              file: "/data/settings.json",
              problems: [],
            },
          ])
          yield* Queue.take(changes)
          shown.push(page(following, placed({ id: "deploy" })))
          main.stream("WatchSettings", [
            { settings: SETTINGS, file: "/data/settings.json", problems: [] },
          ])
          yield* Queue.take(changes)
          shown.push(page(following, placed({ id: "deploy" })))
        }),
      ).pipe(Effect.timeout("2 seconds")),
    )
    const [off, on, offAgain] = shown
    expect(off).toContain(">Run</button>")
    expect(on).toContain('<code class="language-bash">tofu apply</code>')
    expect(on).not.toContain(">Run</button>")
    expect(offAgain).toContain(">Run</button>")
  })
})

describe("a person's mark that a step is done, in instruction mode", () => {
  const deploy = (fields: Record<string, unknown> = {}, status: Record<string, unknown> = IDLE) =>
    view("deploy", status, { actions: ["run"], instruction: DEPLOY, ...fields })
  const IDLE = { _tag: "Idle" }
  /** How many times `shown` offers the mark. */
  const offers = (shown: string) => shown.split('aria-label="Mark as done: ').length - 1

  it("offers each progress step Mark as done first in its corner, a task, a sign-in and a form alike, and none out of instruction mode, on a misconfigured block, which is no step, or on a block with no id", () => {
    const shown = (on: boolean) =>
      page(
        inInstructionMode(
          followingViews(
            deploy(),
            view("cloud", IDLE, { class: "credential", instruction: [] }),
            view("config", IDLE, { class: "form", actions: ["setValues"], fields: [REGION] }),
          ),
          on,
        ),
        placed({ id: "deploy" }),
        placed({ id: "cloud", class: "credential" }),
        placed({ id: "config", class: "form" }),
        // Its errors in its place: no step.
        placed({
          _tag: "Misconfigured",
          id: "broken",
          errors: [
            {
              _tag: "ConfigError",
              code: "badProp",
              message: "set `command`",
              location: { file: RUNBOOK, span: SPAN },
            },
          ],
        }),
        placed({}),
      )
    const on = shown(true)
    expect(offers(on)).toBe(3)
    expect(on).toContain(
      '<div class="block-corner"><button type="button" class="block-mark" aria-pressed="false" aria-label="Mark as done: deploy">',
    )
    expect(on).toContain("Mark as done</button>")
    expect(on).not.toContain("data-completed")
    expect(offers(shown(false))).toBe(0)
  })

  it("shows a step marked done as Done, pressed, and green whatever its status, and out of instruction mode no mark at all", () => {
    const failed = { _tag: "Failed", error: { _tag: "TaskFailed", message: "tofu was not found" } }
    const shown = (on: boolean) =>
      page(
        inInstructionMode(followingViews(deploy({ markedDone: true }, failed)), on),
        placed({ id: "deploy" }),
      )
    const on = shown(true)
    expect(on).toContain('data-completed="true"')
    expect(on).toContain('aria-pressed="true" aria-label="Mark as done: deploy">')
    expect(on).toContain("Done</button>")
    const off = shown(false)
    expect(off).not.toContain("data-completed")
    expect(off).not.toContain("block-mark")
    // Green over its status's own tint, a failure's or a warning's.
    expect(appliedBy('.block[data-status][data-completed="true"]')).toContain(
      "border-success/30 bg-success-muted",
    )
    // Its words on that tint read at 4.5:1 in success-muted-foreground, and at 3.05:1 in success (theme.test.ts).
    const words = appliedBy('.block-mark[aria-pressed="true"]')
    expect(words).toContain("text-success-muted-foreground hover:text-success-muted-foreground")
    expect(words).not.toMatch(/(^|\s)(hover:)?text-success(\s|;|$)/)
  })

  it("names each step's mark by its title, or its id with none, with the words it shows in it, marked as one line and cut, pressed or not", () => {
    const labelOf = (title: string | undefined, fields: Record<string, unknown> = {}) => {
      const shown = page(
        inInstructionMode(followingViews(deploy(fields))),
        placed({ id: "deploy", ...(title === undefined ? {} : { title }) }),
      )
      return /class="block-mark"[^>]* aria-label="([^"]*)"/.exec(shown)?.[1]
    }
    expect(labelOf("Deploy the app")).toBe("Mark as done: Deploy the app")
    // Each step's name is its own, and it holds what the button shows, which a checkbox's name must: the pressed state says whether it is done.
    expect(labelOf("Deploy the app", { markedDone: true })).toBe("Mark as done: Deploy the app")
    expect(labelOf(undefined)).toBe("Mark as done: deploy")
    expect(labelOf("Deploy\u202E the\tapp")).toBe("Mark as done: Deploy[U+202E] the[U+0009]app")
    const cut = labelOf("x".repeat(500))
    expect(cut?.startsWith("Mark as done: xxx")).toBe(true)
    expect(cut?.endsWith("…")).toBe(true)
    expect(cut!.length).toBeLessThan(120)
  })

  it("folds a step that asks to once it is marked done, as a run's done does, with Open", () => {
    const shown = (fields: Record<string, unknown>) =>
      page(
        inInstructionMode(followingViews(deploy(fields))),
        placed({ id: "deploy", autoCollapse: true }),
      )
    const marked = shown({ markedDone: true })
    expect(marked).toContain('data-folded="true"')
    expect(marked).toContain(">Open</button>")
    expect(marked).not.toContain("tofu apply")
    const unmarked = shown({})
    expect(unmarked).toContain('data-folded="false"')
    expect(unmarked).toContain("tofu apply")
  })

  it("asks the engine, as the person, to mark the step done, then to take the mark off, and says why when it did not", async () => {
    const user = userEvent.setup()
    const asked: Array<readonly [string, boolean]> = []
    const live = makeLiveStore()
    let answer: string | undefined
    live.set({ blocks: new Map([["deploy", deploy()]]), instructionMode: true })
    render(
      <FollowingContext
        value={{
          ...followingViews(),
          live,
          markDone: (block, done) => {
            asked.push([block, done])
            return Effect.succeed(answer)
          },
        }}
      >
        <Markdown
          document={{
            tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
            blocks: [placed({ id: "deploy" })],
          }}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </FollowingContext>,
    )
    await user.click(screen.getByRole("button", { name: "Mark as done: deploy", pressed: false }))
    expect(asked).toEqual([["deploy", true]])
    // The engine's MarkedDoneChanged, as the window reads the block again.
    inReact(() =>
      live.set({ ...live.get(), blocks: new Map([["deploy", deploy({ markedDone: true })]]) }),
    )
    const frame = screen.getByRole("region", { name: "<Example> block" })
    expect(frame.dataset["completed"]).toBe("true")
    answer = "The engine no longer has this block."
    await user.click(screen.getByRole("button", { name: "Mark as done: deploy", pressed: true }))
    expect(asked).toEqual([
      ["deploy", true],
      ["deploy", false],
    ])
    expect(screen.getByRole("status").textContent).toBe(answer)
    expect(frame.dataset["completed"]).toBe("true")
  })

  it("says why the engine refused to take a mark off a step that folds once done, while it is folded", async () => {
    const user = userEvent.setup()
    const live = makeLiveStore()
    live.set({ blocks: new Map([["deploy", deploy({ markedDone: true })]]), instructionMode: true })
    const answer = "The engine no longer has this block."
    render(
      <FollowingContext
        value={{ ...followingViews(), live, markDone: () => Effect.succeed(answer) }}
      >
        <Markdown
          document={{
            tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
            blocks: [placed({ id: "deploy", autoCollapse: true })],
          }}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </FollowingContext>,
    )
    const frame = screen.getByRole("region", { name: "<Example> block" })
    expect(frame.dataset["folded"]).toBe("true")
    expect(screen.queryByRole("status")).toBeNull()
    await user.click(screen.getByRole("button", { name: "Mark as done: deploy", pressed: true }))
    expect(screen.getByRole("status").textContent).toBe(answer)
    // Still folded, and still marked: the engine refused.
    expect(frame.dataset["folded"]).toBe("true")
    expect(frame.dataset["completed"]).toBe("true")
  })

  describe("celebrating a Finish marked done", () => {
    // The library's one cannon, which the celebration makes once and fires twice for each celebration (`celebrate.ts`).
    const bursts: unknown[] = []
    const cannon = Object.assign(
      (options: unknown) => {
        bursts.push(options)
        return Promise.resolve(null)
      },
      { reset: () => {} },
    )
    // Set while the file is read, before any test: the celebration keeps the cannon it first makes.
    const creating = spyOn(confetti, "create").mockReturnValue(
      cannon as unknown as ReturnType<typeof confetti.create>,
    )
    afterAll(() => creating.mockRestore())
    beforeEach(() => {
      bursts.length = 0
    })
    /** How many times the window has celebrated since the test began. */
    const celebrations = () => bursts.length / 2

    const FINISH_AND_DEPLOY = [
      placed({ id: "finish", finishesSession: true }),
      placed({ id: "deploy" }),
    ]
    /** The window's views of the two blocks, each marked done as the engine holds them. */
    const viewsOf = (marked: ReadonlyArray<string>) =>
      new Map(
        ["finish", "deploy"].map((id) => [
          id,
          view(
            id,
            { _tag: "Idle" },
            {
              actions: ["run"],
              instruction: DEPLOY,
              ...(marked.includes(id) ? { markedDone: true } : {}),
            },
          ),
        ]),
      )
    const draw = (
      live: Following["live"],
      markDone: Following["markDone"],
      blocks: ReadonlyArray<DocumentBlock> = FINISH_AND_DEPLOY,
    ) =>
      render(
        <FollowingContext value={{ ...followingViews(), live, markDone }}>
          <Markdown
            document={{
              tree: {
                type: "root",
                children: blocks.map((_, index) => ({ type: "block", index, children: [] })),
              },
              blocks: blocks.map((block, index) => ({ ...block, index })),
            }}
            runbook={RUNBOOK}
            session={SESSION}
          />
        </FollowingContext>,
      )

    it("celebrates once as the engine takes the mark, however many times it was asked, and for nothing else: not a refusal, an unmark, another step or a draw again", async () => {
      const user = userEvent.setup()
      const live = makeLiveStore()
      const asked: string[] = []
      let answer: string | undefined
      live.set({ blocks: viewsOf([]), instructionMode: true })
      draw(live, (block, done) => {
        asked.push(`${block} ${done}`)
        return Effect.succeed(answer)
      })
      const engineHolds = (marked: ReadonlyArray<string>) =>
        inReact(() => live.set({ ...live.get(), blocks: viewsOf(marked) }))
      const marks = () => screen.getAllByRole("button", { name: /^Mark as done: / })

      // Asked twice before the view changed: the engine does nothing the second time, and it is one celebration.
      await user.dblClick(marks()[0]!)
      expect(asked).toEqual(["finish true", "finish true"])
      expect(celebrations()).toBe(0)
      engineHolds(["finish"])
      expect(celebrations()).toBe(1)
      // The view drawn again, as it is when anything else about the session changes.
      engineHolds(["finish"])
      engineHolds(["finish"])
      expect(celebrations()).toBe(1)

      // The mark taken off.
      await user.click(marks()[0]!)
      expect(asked.at(-1)).toBe("finish false")
      engineHolds([])
      expect(celebrations()).toBe(1)

      // A refusal: the view stays as it was.
      answer = "The engine no longer has this block."
      await user.click(marks()[0]!)
      expect(asked.at(-1)).toBe("finish true")
      expect(screen.getByRole("status").textContent).toBe(answer)
      expect(celebrations()).toBe(1)
      answer = undefined

      // A step that does not finish the session.
      await user.click(marks()[1]!)
      expect(asked.at(-1)).toBe("deploy true")
      engineHolds(["deploy"])
      expect(celebrations()).toBe(1)

      // Marked again, once the engine takes it.
      await user.click(marks()[0]!)
      engineHolds(["deploy", "finish"])
      expect(celebrations()).toBe(2)
    })

    it("celebrates nothing for a Finish the window first draws marked, or whose view it reads already marked, as a resumed session's", () => {
      const live = makeLiveStore()
      live.set({ blocks: viewsOf(["finish"]), instructionMode: true })
      draw(live, () => Effect.succeed(undefined))
      expect(celebrations()).toBe(0)
      cleanup()
      // The window has no view of the block yet, then reads it marked.
      const later = makeLiveStore()
      later.set({ blocks: new Map(), instructionMode: true })
      draw(later, () => Effect.succeed(undefined))
      inReact(() => later.set({ ...later.get(), blocks: viewsOf(["finish"]) }))
      expect(celebrations()).toBe(0)
    })
  })
})

describe("instruction mode's script", () => {
  // A script as a prop can make it: a right-to-left override and an isolate, and two
  // zero-width spaces, among a path, with a line after it.
  const SCRIPT =
    "gcloud auth login --client-id-file=./creds\u202E/\u2066json.json\u200B\u200B\necho done\n"

  /** The window in instruction mode, a task's instruction one code step of `code`. */
  const instructed = (code: string) =>
    render(
      <FollowingContext
        value={inInstructionMode(
          followingViews(
            view(
              "deploy",
              { _tag: "Idle" },
              { actions: ["run"], instruction: [{ kind: "code", language: "bash", code }] },
            ),
          ),
        )}
      >
        <Markdown
          document={{
            tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
            blocks: [placed({ id: "deploy" })],
          }}
          runbook={RUNBOOK}
          session={SESSION}
        />
      </FollowingContext>,
    )

  const box = (container: HTMLElement) => {
    const pre = container.querySelector("pre.block-command")
    const code = pre?.querySelector("code")
    if (!(pre instanceof HTMLElement) || !(code instanceof HTMLElement))
      throw new Error("no command box drawn")
    return { pre, code }
  }

  /** Selects from `[node, offset]` to `[node, offset]`, as a person's drag does. */
  const select = (from: readonly [Node, number], to: readonly [Node, number]) => {
    const range = globalThis.document.createRange()
    range.setStart(...from)
    range.setEnd(...to)
    const selection = globalThis.document.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
  }

  /**
   * A copy of the selection, fired at `from`, the element the selection starts in, as the
   * browser fires it: what the page put on the clipboard, and whether it left the browser to
   * copy the selection itself.
   */
  const copying = (from: Element) => {
    const held = new Map<string, string>()
    const clipboardData = {
      setData: (type: string, data: string) => void held.set(type, data),
      getData: (type: string) => held.get(type) ?? "",
    }
    const leftToBrowser = fireEvent.copy(from, { clipboardData })
    return { text: held.get("text/plain"), leftToBrowser }
  }

  // A selection's change is fired from a task of its own: let it fire while the page is up.
  afterEach(async () => {
    globalThis.document.getSelection()?.removeAllRanges()
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0)
    })
  })

  it("draws each invisible character in it as a mark that names its code point, and none itself", () => {
    const { container } = instructed(SCRIPT)
    const { code } = box(container)
    expect(Array.from(code.querySelectorAll("mark"), (mark) => mark.textContent)).toEqual([
      "U+202E",
      "U+2066",
      "U+200B ×2",
    ])
    expect(code.textContent).toBe(
      "gcloud auth login --client-id-file=./credsU+202E/U+2066json.jsonU+200B ×2\necho done\n",
    )
    expect(container.innerHTML).not.toMatch(new RegExp(INVISIBLE_CHARACTER.source, "u"))
  })

  it("copies the script itself, byte for byte, when the whole box is selected", () => {
    const { container } = instructed(SCRIPT)
    const { pre } = box(container)
    globalThis.document.getSelection()?.selectAllChildren(pre)
    const copied = copying(pre)
    expect(copied.text).toBe(SCRIPT)
    expect(copied.leftToBrowser).toBe(false)
  })

  it("copies the part of the script a drag covers, a mark it reaches into whole", () => {
    const { container } = instructed(SCRIPT)
    const { code } = box(container)
    // The text before the override, the override, "/", the isolate, "json.json", the zero-width
    // spaces, and the line after.
    const parts = Array.from(code.childNodes)
    expect(parts.map((part) => part.textContent)).toEqual([
      "gcloud auth login --client-id-file=./creds",
      "U+202E",
      "/",
      "U+2066",
      "json.json",
      "U+200B ×2",
      "\necho done\n",
    ])
    const part = (at: number): Node => {
      const found = parts[at]
      if (found === undefined) throw new Error(`no part ${at}`)
      return found
    }
    const [override, , zeroWidth] = Array.from(code.querySelectorAll("mark"))
    if (override?.firstChild == null || zeroWidth?.firstChild == null)
      throw new Error("no marks drawn")
    // From the "s" before the override, into "json": the override and the isolate come whole.
    select([part(0), 41], [part(4), 4])
    expect(copying(code).text).toBe("s\u202E/\u2066json")
    // From inside the override's mark to inside the zero-width spaces' mark: both whole.
    select([override.firstChild, 2], [zeroWidth.firstChild, 3])
    expect(copying(override).text).toBe("\u202E/\u2066json.json\u200B\u200B")
    // A tail of the text, after every mark.
    select([part(6), 1], [part(6), 11])
    expect(copying(code).text).toBe("echo done\n")
  })

  it("copies the whole script of one drawn only as far as its marks go, as it is when it runs", () => {
    const long = `${"x\u200B".repeat(MAX_MARKS + 5)}\u202E end\n`
    const { container } = instructed(long)
    const { pre, code } = box(container)
    expect(code.querySelectorAll("mark")).toHaveLength(MAX_MARKS)
    expect(code.querySelector(".next-run-cut")).not.toBeNull()
    globalThis.document.getSelection()?.selectAllChildren(pre)
    expect(copying(pre).text).toBe(long)
  })

  it("leaves the copy of a script with no invisible character to the browser", () => {
    const { container } = instructed("tofu apply\n")
    const { pre } = box(container)
    globalThis.document.getSelection()?.selectAllChildren(pre)
    const copied = copying(pre)
    expect(copied.text).toBeUndefined()
    expect(copied.leftToBrowser).toBe(true)
  })
})
