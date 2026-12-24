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
import { NOTHING_PRESSED } from "../pressed.ts"
import { makeSettingsStore } from "../settings.ts"
import { installDom } from "../testDom.ts"
import { makeTrustingStore } from "../trust.ts"
import { sectionsOf, shownSections } from "./sections.ts"
import { makeNotKeptStore } from "../hidden.ts"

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
  it("are its headings outside every block but a display one, in order, each with its page", () => {
    expect(sectionsOf(DOCUMENT).list).toEqual([
      { id: "runbook-section-0", level: 1, text: "Intro x" },
      { id: "runbook-section-1", level: 2, text: "Deploy", page: 0 },
      { id: "runbook-section-part-0", level: 2, text: "Aside", page: 0, within: [1] },
      { id: "runbook-section-2", level: 3, text: "Verify", page: 3 },
      { id: "runbook-section-3", level: 2, text: "End" },
    ])
  })

  it("go by each block's class, and take a chapter inside another block for no page", () => {
    const block = (index: number, blockClass: string) => ({ ...task(index), class: blockClass })
    const mixed = Schema.decodeUnknownSync(DocumentView)({
      ...Schema.encodeSync(DocumentView)(DOCUMENT),
      tree: {
        type: "root",
        children: [
          at(
            0,
            at(
              1,
              heading(2, text("In a part")),
              at(2, element("h2", text("In two"))),
              at(3, heading(2, text("In a step"))),
            ),
          ),
          at(4, at(5, heading(2, text("Chapter in a part")))),
          at(6, heading(2, text("In a form"))),
          at(7, heading(2, text("In a credential block"))),
          heading(2, text("After")),
        ],
      },
      blocks: [
        display(0, true),
        display(1, false),
        display(2, false),
        task(3),
        display(4, false),
        display(5, true),
        block(6, "form"),
        block(7, "credential"),
      ],
    })
    expect(sectionsOf(mixed).list).toEqual([
      { id: "runbook-section-part-0", level: 2, text: "In a part", page: 0, within: [1] },
      { id: "runbook-section-part-1", level: 2, text: "In two", page: 0, within: [1, 2] },
      { id: "runbook-section-part-2", level: 2, text: "Chapter in a part", within: [4, 5] },
      { id: "runbook-section-0", level: 2, text: "After" },
    ])
  })

  it("show those of a hidden part only in instruction mode", () => {
    const { list } = sectionsOf(DOCUMENT)
    const texts = (hidden: ReadonlyArray<number>, instructionMode = false) =>
      shownSections(
        list,
        new Map(hidden.map((index) => [index, { index, hidden: true as const }])),
        instructionMode,
      ).map((section) => section.text)
    expect(texts([1])).toEqual(["Intro x", "Deploy", "Verify", "End"])
    expect(texts([1], true)).toContain("Aside")
    expect(texts([])).toContain("Aside")
    expect(shownSections(list, undefined, false)).toEqual(list)
  })

  it("are none in a runbook with no headings", () => {
    const empty = Schema.decodeUnknownSync(DocumentView)({
      ...Schema.encodeSync(DocumentView)(DOCUMENT),
      tree: { type: "root", children: [{ type: "paragraph", children: [text("Text.")] }] },
    })
    const { list, all, ids } = sectionsOf(empty)
    expect([list, all, ids]).toEqual([[], [], new Map()])
  })

  it("know every heading, those in steps too, with what is around each and each block", () => {
    const nested = Schema.decodeUnknownSync(DocumentView)({
      ...Schema.encodeSync(DocumentView)(DOCUMENT),
      tree: {
        type: "root",
        children: [
          at(
            0,
            at(
              1,
              at(2, heading(2, text("In a step")), {
                type: "footnoteDefinition",
                identifier: "a",
              }),
            ),
          ),
          heading(2, text("After")),
        ],
      },
    })
    const { list, all, blocks, footnotes } = sectionsOf(nested)
    const spot = { page: 0, around: [0, 1, 2], steps: [2] }
    expect(list.map(({ id }) => id)).toEqual(["runbook-section-0"])
    expect(all).toEqual([
      { id: "runbook-section-step-0", level: 2, text: "In a step", within: [1, 2], ...spot },
      { id: "runbook-section-0", level: 2, text: "After", around: [], steps: [] },
    ])
    expect(blocks.get(2)).toEqual({ page: 0, around: [0, 1], steps: [] })
    expect([...footnotes]).toEqual([["user-content-fn-a", spot]])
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
      pressed: NOTHING_PRESSED,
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
      suggest: () => Effect.succeed({ _tag: "NotOffered" }),
    }
    const Content: View<Schema.Json, Schema.Json, Schema.Json> = ({ children }) => (
      <section>{children}</section>
    )
    const session = Schema.decodeUnknownSync(SessionSummary)({
      session: "00000000-0000-7000-8000-000000000001",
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
      ["Aside", "runbook-section-part-0"],
      ["  ", ""],
      ["Its own", "runbook-section-step-0"],
      ["Verify", "runbook-section-2"],
      ["End", "runbook-section-3"],
    ])
  })
})
