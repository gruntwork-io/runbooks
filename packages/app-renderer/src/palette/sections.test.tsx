import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Schema } from "effect"
import type { View } from "@runbooks/blocks/viewMap"
import { DocumentView, SessionSummary } from "@runbooks/core/protocol"
import type { Following } from "../following.ts"
import { makeLiveStore } from "../live.ts"
import { makeReloadingStore } from "../reload.ts"
import { NO_NEXT_FILES } from "../nextFiles.ts"
import { NO_SCRIPT_FILES } from "../scriptFiles.ts"
import { NO_SESSION_FOLDER } from "../sessionFolder.ts"
import { makeSettingsStore } from "../settings.ts"
import { installDom } from "../testDom.ts"
import { makeTrustingStore } from "../trust.ts"
import { sectionsOf } from "./sections.ts"
import { makeNotKeptStore } from "../hidden.ts"

// The runbook's sections (sections.ts), and the ids the walk gives their
// headings in a jsdom page (testDom.ts).
const uninstall = installDom()
afterAll(uninstall)
const { cleanup, render } = await import("@testing-library/react")
const { FollowingContext } = await import("../following.ts")
const { ViewsContext } = await import("../frame.tsx")
const { Runbook } = await import("../runbook.tsx")
afterEach(cleanup)

type TreeNode = DocumentView["tree"]

const SPAN = { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } }
const text = (value: string): TreeNode => ({ type: "text", value })
const heading = (depth: number, ...children: TreeNode[]): TreeNode => ({
  type: "heading",
  depth,
  children,
})
const element = (name: string, ...children: TreeNode[]): TreeNode => ({
  type: "mdxJsxFlowElement",
  name,
  props: {},
  children,
})
const at = (index: number, ...children: TreeNode[]): TreeNode => ({
  type: "block",
  index,
  children,
})

/** A display block, `Part` when it is a page, else `Note`. */
const display = (index: number, page: boolean) => ({
  _tag: "Configured",
  index,
  tag: page ? "Part" : "Note",
  block: page ? "Part" : "Note",
  class: "display",
  span: SPAN,
  step: false,
  effects: [],
  props: {},
  ...(page ? { title: `Part ${index}`, page: { noun: "part" } } : {}),
})

const task = (index: number) => ({
  _tag: "Configured",
  index,
  tag: "Example",
  block: "Example",
  class: "task",
  id: `task${index}`,
  span: SPAN,
  step: true,
  effects: [],
})

/**
 * "Intro" with code in it, then a part holding "Deploy" and a note holding
 * "Aside", an empty heading, a task holding "Its own", a second part
 * holding an `<h3>` "Verify", and "End" outside every part.
 */
const DOCUMENT = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"0".repeat(64)}`,
  tree: {
    type: "root",
    children: [
      heading(1, text("Intro "), { type: "inlineCode", value: "x" }),
      at(0, heading(2, text("Deploy")), at(1, heading(2, text("Aside")))),
      heading(2, text("  ")),
      at(2, heading(3, text("Its own"))),
      at(3, element("h3", text("Verify")), element("div", text("Not a heading"))),
      { type: "heading", depth: 7, children: [text("Too deep")] },
      heading(2, text("End")),
    ],
  },
  blocks: [display(0, true), display(1, false), task(2), display(3, true)],
  warnings: [],
})

describe("the runbook's sections", () => {
  it("are its headings outside every block but a page, in order, each with the page it is on", () => {
    expect(sectionsOf(DOCUMENT).list).toEqual([
      { id: "runbook-section-0", level: 1, text: "Intro x" },
      { id: "runbook-section-1", level: 2, text: "Deploy", page: 0 },
      { id: "runbook-section-2", level: 3, text: "Verify", page: 3 },
      { id: "runbook-section-3", level: 2, text: "End" },
    ])
  })

  it("are none in a runbook with no headings", () => {
    const empty = Schema.decodeUnknownSync(DocumentView)({
      ...Schema.encodeSync(DocumentView)(DOCUMENT),
      tree: { type: "root", children: [{ type: "paragraph", children: [text("Text.")] }] },
    })
    expect(sectionsOf(empty)).toEqual({ list: [], ids: new Map() })
  })

  it("give each heading its id in the window, and no other heading an id", () => {
    const live = makeLiveStore()
    live.set({ blocks: new Map(), document: DOCUMENT })
    const following: Following = {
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
    const Content: View<Schema.Json, Schema.Json, Schema.Json> = ({ children }) => (
      <section>{children}</section>
    )
    const session = Schema.decodeUnknownSync(SessionSummary)({
      session: "s-1",
      name: "demo",
      path: "/work/demo/runbook.mdx",
      blocks: 4,
      openedBy: "person",
    })
    render(
      <FollowingContext value={following}>
        <ViewsContext value={{ Part: Content, Note: Content, Example: Content }}>
          <Runbook session={session} document={DOCUMENT} />
        </ViewsContext>
      </FollowingContext>,
    )
    const headings = [
      ...globalThis.document.querySelectorAll(".runbook-body :is(h1, h2, h3, h4, h5, h6)"),
    ]
    expect(headings.map((each) => [each.textContent, each.id])).toEqual([
      ["Intro x", "runbook-section-0"],
      ["Deploy", "runbook-section-1"],
      ["Aside", ""],
      ["  ", ""],
      ["Its own", ""],
      ["Verify", "runbook-section-2"],
      ["End", "runbook-section-3"],
    ])
  })
})
