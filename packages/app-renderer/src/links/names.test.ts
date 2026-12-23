import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { DocumentView } from "@runbooks/core/protocol"
import { sectionsOf } from "../palette/sections.ts"
import { blocksHiding, type LinkPlace, nameOf, placesOf } from "./names.ts"

type TreeNode = DocumentView["tree"]

const SPAN = { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } }

const heading = (words: string): TreeNode => ({
  type: "heading",
  depth: 2,
  children: [{ type: "text", value: words }],
})
const htmlHeading = (words: string): TreeNode => ({
  type: "mdxJsxFlowElement",
  name: "h2",
  props: { id: "written" },
  children: [{ type: "text", value: words }],
})
const at = (index: number, ...children: TreeNode[]): TreeNode => ({
  type: "block",
  index,
  children,
})

interface Made {
  readonly id?: string
  readonly title?: string
  readonly chapter?: boolean
  readonly step?: boolean
}

function lookup(children: ReadonlyArray<TreeNode>, made: ReadonlyArray<Made> = []) {
  const document = Schema.decodeUnknownSync(DocumentView)({
    hash: `sha256:${"0".repeat(64)}`,
    tree: { type: "root", children },
    blocks: made.map(({ id, title, chapter = false, step = false }, index) => ({
      _tag: "Configured",
      index,
      tag: chapter ? "Part" : "Example",
      block: chapter ? "Part" : "Example",
      class: step ? "task" : "display",
      span: SPAN,
      step,
      effects: [],
      props: {},
      ...(id === undefined ? {} : { id }),
      ...(title === undefined ? {} : { title }),
      ...(chapter ? { page: { noun: "part" } } : {}),
    })),
    warnings: [],
  })
  const sections = sectionsOf(document)
  return { find: placesOf(document, sections), sections }
}

/** A place in few words: a heading by its text, a block or chapter by its index. */
const told = (place: LinkPlace | undefined) => {
  switch (place?._tag) {
    case undefined:
      return undefined
    case "Heading":
      return place.heading.text
    case "Block":
    case "Page":
      return `${place._tag} ${place.index}`
    case "Footnote":
      return place.id
    case "Top":
      return "Top"
  }
}

const found = (
  children: ReadonlyArray<TreeNode>,
  written: ReadonlyArray<string>,
  made: ReadonlyArray<Made> = [],
) => {
  const { find } = lookup(children, made)
  return written.map((each) => told(find(each)))
}

const ids = (children: ReadonlyArray<TreeNode>, written: ReadonlyArray<string>) => {
  const { find } = lookup(children)
  return written.map((each) => {
    const place = find(each)
    return place?._tag === "Heading" ? place.heading.id : undefined
  })
}

describe("a heading's name", () => {
  it.each([
    ["Rollback plan", "rollback-plan"],
    ["What's new & why?", "whats-new--why"],
    ["Run create_key - now", "run-create_key---now"],
    ["Überprüfung", "überprüfung"],
    ["部署", "部署"],
    ["🚀 Go", "-go"],
    ["!!!", ""],
  ])("makes %j %j, as GitHub does", (text, name) => {
    expect(nameOf(text)).toBe(name)
  })

  it("leaves out U+FE0F, in the heading and in what was written", () => {
    expect(
      found([heading("\u26A0\uFE0F Rollback")], ["-rollback", "\u26A0\uFE0F-rollback"]),
    ).toEqual(["\u26A0\uFE0F Rollback", "\u26A0\uFE0F Rollback"])
  })

  it("is numbered when it comes again, from the top to the end", () => {
    const three = [heading("Check it"), heading("Check it"), heading("Check it")]
    expect(ids(three, ["check-it", "check-it-1", "check-it-2"])).toEqual([
      "runbook-section-0",
      "runbook-section-1",
      "runbook-section-2",
    ])
  })

  it("stays with the first to get it, so a taken number is passed over", () => {
    expect(
      ids(
        [heading("Check it 1"), heading("Check it"), heading("Check it")],
        ["check-it-1", "check-it", "check-it-2"],
      ),
    ).toEqual(["runbook-section-0", "runbook-section-1", "runbook-section-2"])
    expect(
      ids(
        [heading("Check it"), heading("Check it"), heading("Check it 1")],
        ["check-it-1", "check-it-1-1"],
      ),
    ).toEqual(["runbook-section-1", "runbook-section-2"])
  })

  it("counts headings wherever they are, those in steps and HTML ones too, and no HTML id", () => {
    const tree = [at(0, heading("Deep")), htmlHeading("Deep")]
    const { find } = lookup(tree, [{ step: true }])
    expect([told(find("deep")), told(find("deep-1")), told(find("written"))]).toEqual([
      "Deep",
      "Deep",
      undefined,
    ])
  })

  it("is none when it comes out empty, so # is the top and no chapter", () => {
    const made = [{ chapter: true, title: "!!!" }]
    expect(found([at(0, heading("?"))], ["", "!!!", "%21", "-1"], made)).toEqual([
      "Top",
      undefined,
      undefined,
      undefined,
    ])
  })
})

describe("what was written after the #", () => {
  it("is made into a name for a heading or a title, with its percent signs decoded", () => {
    expect(
      found(
        [heading("Rollback plan"), heading("部署")],
        ["Rollback-Plan", "Rollback plan", "%E9%83%A8%E7%BD%B2"],
      ),
    ).toEqual(["Rollback plan", "Rollback plan", "部署"])
  })

  it("is taken as it is where its percent signs can't be decoded", () => {
    expect(found([heading("100%E9 done")], ["100%E9-done", "100%-done"])).toEqual([
      "100%E9 done",
      undefined,
    ])
  })

  it("names a block by its id as it stands, where - and _ are the same", () => {
    const made = [{ id: "open_change" }, { id: "Up" }]
    const blocks = [at(0), at(1)]
    expect(found(blocks, ["open-change", "open_change", "Up", "up"], made)).toEqual([
      "Block 0",
      "Block 0",
      "Block 1",
      undefined,
    ])
  })

  it("names a chapter by its id or its title, and takes the first of two that share one", () => {
    const made = [
      { chapter: true, title: "Hand over", id: "one" },
      { chapter: true, title: "Hand over", id: "one" },
    ]
    expect(found([at(0), at(1)], ["hand-over", "Hand Over", "one"], made)).toEqual([
      "Page 0",
      "Page 0",
      "Page 0",
    ])
  })

  it("goes to a heading before an id, an id before a title, and a title before the top", () => {
    const made = [{ chapter: true, title: "Deploy" }, { id: "deploy" }, { id: "top" }]
    const blocks = [at(0), at(1), at(2)]
    expect(found([...blocks, heading("Deploy")], ["deploy"], made)).toEqual(["Deploy"])
    expect(found(blocks, ["deploy", "top", "Top"], made)).toEqual(["Block 1", "Block 2", "Top"])
    expect(found([at(0)], ["deploy"], made.slice(0, 1))).toEqual(["Page 0"])
    expect(found([], ["top", "TOP", "root"])).toEqual(["Top", "Top", undefined])
  })

  it("finds the app's own ids, the block's before a heading of that name", () => {
    const tree = [
      at(0),
      heading("runbook-block-open-change"),
      heading("Deploy"),
      { type: "footnoteDefinition", identifier: "1" },
    ]
    const made = [{ id: "open_change" }]
    expect(
      found(
        tree,
        [
          "runbook-block-open-change",
          "runbook-section-1",
          "user-content-fn-1",
          "runbook-block-none",
          "runbook-section-9",
          "user-content-fn-2",
        ],
        made,
      ),
    ).toEqual(["Block 0", "Deploy", "user-content-fn-1", undefined, undefined, undefined])
  })
})

describe("the blocks that can hide a place", () => {
  it("are the block itself and each one around it", () => {
    const { find, sections } = lookup(
      [at(0, at(1, heading("In"), { type: "footnoteDefinition", identifier: "1" }))],
      [{ id: "outer" }, { id: "inner" }],
    )
    const hiding = (written: string) => blocksHiding(find(written)!, sections)
    expect(["outer", "inner", "in", "user-content-fn-1", "top"].map(hiding)).toEqual([
      [0],
      [1, 0],
      [0, 1],
      [0, 1],
      [],
    ])
  })
})
