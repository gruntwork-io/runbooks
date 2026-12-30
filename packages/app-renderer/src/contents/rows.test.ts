import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import {
  BlockView,
  countSteps,
  DocumentView,
  type ShownView,
  type StepCount,
} from "@runbooks/core/protocol"
import { sectionsOf, shownSections } from "../palette/sections.ts"
import { allRowsOf, type ContentsRow, contentsRowsOf } from "./rows.ts"
import { withCanRun } from "../test-utils/canRun.ts"

type TreeNode = DocumentView["tree"]

const SPAN = { start: { line: 3, column: 1 }, end: { line: 5, column: 3 } }
const BAD = {
  _tag: "ConfigError",
  code: "badProp",
  message: "Bad.",
  location: { file: "/work/runbook.mdx", span: SPAN },
}

const heading = (depth: number, words: string): TreeNode => ({
  type: "heading",
  depth,
  children: [{ type: "text", value: words }],
})
const at = (index: number, ...children: TreeNode[]): TreeNode => ({
  type: "block",
  index,
  children,
})

type Made = (index: number) => Record<string, unknown>

const display =
  (title?: string, page = false): Made =>
  (index) => ({
    _tag: "Configured",
    index,
    tag: "Part",
    block: "Part",
    class: "display",
    span: SPAN,
    step: false,
    effects: [],
    props: {},
    ...(title === undefined ? {} : { title }),
    ...(page ? { page: { noun: "part" } } : {}),
  })
const part = (title?: string) => display(title, true)

const step =
  (id: string | undefined, more: Record<string, unknown> = {}): Made =>
  (index) => ({
    _tag: "Configured",
    index,
    tag: "Example",
    block: "Example",
    class: "task",
    span: SPAN,
    step: true,
    effects: [],
    ...(id === undefined ? {} : { id }),
    ...more,
  })

const broken: Made = (index) => ({
  _tag: "Misconfigured",
  index,
  tag: "Example",
  block: "Example",
  class: "task",
  id: "broken",
  span: SPAN,
  step: true,
  errors: [BAD],
})

const documentOf = (made: ReadonlyArray<Made>, tree: ReadonlyArray<TreeNode>) =>
  Schema.decodeUnknownSync(DocumentView)({
    hash: `sha256:${"0".repeat(64)}`,
    tree: { type: "root", children: tree },
    blocks: made.map((each, index) => each(index)),
    warnings: [],
  })

const viewOf = (block: string, status: unknown, more: Record<string, unknown> = {}) =>
  Schema.decodeUnknownSync(BlockView)(
    withCanRun({
      block,
      tag: "Example",
      class: "task",
      status,
      actions: [],
      outputs: {},
      ...more,
    }),
  )

interface Given {
  readonly views?: ReadonlyArray<ReturnType<typeof viewOf>>
  readonly shown?: ReadonlyArray<ShownView>
  readonly instructionMode?: boolean
  readonly waiting?: ReadonlyArray<string>
  readonly chapter?: number
  readonly next?: (progress: StepCount) => number | undefined
  /** The palette's rows in place of the list's. */
  readonly every?: boolean
}

function rowsOf(document: DocumentView, given: Given = {}) {
  const views = new Map((given.views ?? []).map((view) => [view.block as string, view]))
  const shownViews = new Map((given.shown ?? []).map((each) => [each.index, each]))
  const instructionMode = given.instructionMode === true
  const progress = countSteps(
    document,
    views,
    (index) => shownViews.get(index)?.hidden === true,
    instructionMode,
  )
  const sections = sectionsOf(document)
  return (given.every === true ? allRowsOf : contentsRowsOf)({
    document,
    sections,
    listed: shownSections(sections.list, shownViews, instructionMode),
    steps: progress.steps,
    views,
    shownViews,
    instructionMode,
    waiting: new Set(given.waiting),
    chapter: given.chapter ?? 0,
    next: given.next?.(progress),
  })
}

const told = (rows: ReadonlyArray<ContentsRow> | undefined) =>
  rows?.map((row) => {
    if (row.kind === "chapter") return `${row.page + 1}. ${row.name} ${row.done}/${row.total}`
    const inset = row.outside ? "" : "  "
    if (row.kind === "section") return `${inset}${row.deep ? "  " : ""}# ${row.section.text}`
    return `${inset}- ${row.name}`
  })

const stepsOf = (rows: ReadonlyArray<ContentsRow> | undefined) =>
  (rows ?? []).filter((row) => row.kind === "step")

const PLAN = documentOf(
  [
    step("first"),
    part("Plan"),
    step("second"),
    display("Note"),
    step("third"),
    part(),
    step("last"),
  ],
  [
    heading(1, "The runbook"),
    heading(2, "Before"),
    at(0),
    at(1, heading(2, "Tools"), at(2), at(3, heading(3, "In a note"), heading(4, "Deeper"), at(4))),
    at(5, heading(2, "After a fashion")),
    at(6),
  ],
)

describe("the rows the palette lists", () => {
  it("have the headings of every level, but for the title", () => {
    const document = documentOf(
      [step("a")],
      [heading(1, "Title"), heading(2, "Under"), heading(3, "Deep"), heading(6, "Deepest"), at(0)],
    )
    expect(told(rowsOf(document, { every: true }))).toEqual([
      "# Under",
      "  # Deep",
      "# Deepest",
      "- a",
    ])
    expect(told(rowsOf(document))).toEqual(["# Under", "  # Deep", "- a"])
  })

  it("are there where the list, with fewer than two rows and no step, is not", () => {
    const document = documentOf([], [heading(1, "Title"), heading(2, "Only")])
    expect(rowsOf(document)).toBeUndefined()
    expect(told(rowsOf(document, { every: true }))).toEqual(["# Only"])
  })

  it("leave out a hidden part until it shows, and have it in instruction mode", () => {
    const document = documentOf(
      [display("Note"), step("inside")],
      [at(0, heading(2, "In the note"), at(1))],
    )
    const shown = [
      { index: 0, hidden: true as const },
      { index: 1, hidden: true as const },
    ]
    expect(told(rowsOf(document, { every: true, shown }))).toEqual([])
    expect(told(rowsOf(document, { every: true }))).toHaveLength(2)
    expect(told(rowsOf(document, { every: true, shown, instructionMode: true }))).toHaveLength(2)
  })
})

describe("the rows of the contents list", () => {
  it("are in the runbook's order, each chapter over what is in it, and the rest at its level", () => {
    expect(told(rowsOf(PLAN))).toEqual([
      "# Before",
      "- first",
      "1. Plan 0/2",
      "  # Tools",
      "  - second",
      "    # In a note",
      "  - third",
      "2. Part 2 0/0",
      "  # After a fashion",
      "- last",
    ])
  })

  it("has no chapter row for fewer than two chapters, so everything is at one level", () => {
    const one = documentOf([part("Only"), step("only")], [at(0, heading(2, "In it"), at(1))])
    expect(told(rowsOf(one))).toEqual(["# In it", "- only"])
  })

  it.each([
    [[heading(1, "Title"), heading(1, "Again"), heading(2, "Under"), heading(3, "Deep")]],
    [[heading(1, "Title"), heading(1, "Again"), heading(2, "Under")]],
  ])(
    "leaves out the title and what is deeper than the two highest levels below it (%#)",
    (tree) => {
      expect(told(rowsOf(documentOf([step("a")], [...tree, at(0)])))).toEqual([
        "# Again",
        "  # Under",
        "- a",
      ])
    },
  )

  it("lists a first heading that isn't of level 1, and marks the second level", () => {
    const document = documentOf(
      [step("a")],
      [heading(3, "First"), heading(5, "Second"), heading(6, "Third"), at(0)],
    )
    const rows = rowsOf(document)
    expect(told(rows)).toEqual(["# First", "  # Second", "- a"])
    expect(rows?.map((row) => row.kind === "section" && row.deep)).toEqual([false, true, false])
  })

  it("names a step by the title it shows, or its id, or as untitled", () => {
    const document = documentOf(
      [step("a", { title: "Deploy {{ .inputs.App }}" }), step("by_id"), step(undefined)],
      [at(0), at(1), at(2)],
    )
    const rows = rowsOf(document, { shown: [{ index: 0, title: "Deploy web" }] })
    expect(stepsOf(rows).map((row) => row.name)).toEqual(["Deploy web", "by_id", "Untitled step"])
  })

  it("gives a heading with the words of the step right after it no row of its own", () => {
    const document = documentOf(
      [step("a", { title: "Same words" }), step("b", { title: "Other" })],
      [heading(2, "Same words"), at(0), heading(2, "Same words"), heading(2, "Other"), at(1)],
    )
    const rows = rowsOf(document)
    expect(told(rows)).toEqual(["- Same words", "# Same words", "- Other"])
    expect(stepsOf(rows).map((row) => row.heading)).toEqual([
      "runbook-section-0",
      "runbook-section-2",
    ])
  })

  const FAILED = { _tag: "Failed", error: { _tag: "TaskFailed", message: "Exit 1.", exitCode: 1 } }
  const STOPPED = { _tag: "Failed", error: { _tag: "TaskCancelled" } }
  const DONE = { _tag: "Done", outcome: "success" }
  const WARNED = { _tag: "Done", outcome: "warning" }
  const BLOCKED = { _tag: "Blocked", by: [{ _tag: "Untrusted" }] }
  const signs = (rows: ReadonlyArray<ContentsRow> | undefined) =>
    stepsOf(rows).map((row) => row.sign)

  it.each([
    [{ _tag: "Idle" }, "notDone"],
    [BLOCKED, "waiting"],
    [{ _tag: "Running" }, "running"],
    [DONE, "done"],
    [WARNED, "warnings"],
    [FAILED, "failed"],
    [STOPPED, "stopped"],
    [{ _tag: "Done", outcome: "warning", optional: true }, "done"],
  ] as const)("shows how a step stands (%#)", (status, sign) => {
    const document = documentOf([step("a")], [at(0)])
    expect(signs(rowsOf(document, { views: [viewOf("a", status)] }))).toEqual([sign])
  })

  it.each([{ _tag: "Idle" }, DONE, WARNED, FAILED, STOPPED])(
    "shows a step as done by its mark alone in instruction mode, however its last run ended (%#)",
    (status) => {
      const document = documentOf([step("a")], [at(0)])
      const signed = (more: Record<string, unknown>) =>
        signs(rowsOf(document, { views: [viewOf("a", status, more)], instructionMode: true }))
      expect(signed({})).toEqual(["notDone"])
      expect(signed({ markedDone: true })).toEqual(["done"])
    },
  )

  it.each([
    [{ _tag: "Idle" }, "notDone"],
    [{ _tag: "Running" }, "running"],
    [DONE, "changesWait"],
    [{ _tag: "Done", outcome: "warning", optional: true }, "changesWait"],
    [WARNED, "warnings"],
    [FAILED, "failed"],
    [STOPPED, "stopped"],
  ] as const)("says that changes wait only of a done step (%#)", (status, sign) => {
    const document = documentOf([step("a")], [at(0)])
    const views = [viewOf("a", status)]
    expect(signs(rowsOf(document, { views, waiting: ["a"] }))).toEqual([sign])
  })

  it("says that changes wait in the palette's rows of a chapter that isn't on screen", () => {
    const document = documentOf(
      [part("One"), step("a"), part("Two"), step("b")],
      [at(0, at(1)), at(2, at(3))],
    )
    const views = [viewOf("a", DONE), viewOf("b", DONE)]
    const rows = rowsOf(document, { views, waiting: ["b"], chapter: 0, every: true })
    expect(signs(rows)).toEqual(["done", "changesWait"])
  })

  it("shows a step as done by its mark alone in instruction mode while its changes wait", () => {
    const document = documentOf([step("a")], [at(0)])
    const views = [viewOf("a", DONE, { markedDone: true })]
    expect(signs(rowsOf(document, { views, waiting: ["a"], instructionMode: true }))).toEqual([
      "done",
    ])
  })

  it("shows a step that runs as running in instruction mode", () => {
    const document = documentOf([step("a")], [at(0)])
    const views = [viewOf("a", { _tag: "Running" })]
    expect(signs(rowsOf(document, { views, instructionMode: true }))).toEqual(["running"])
  })

  it("shows a mistake as can't run, a finishing step's warning as not done, and a mark as done", () => {
    const document = documentOf([broken, step("finish", { finishesSession: true })], [at(0), at(1)])
    expect(signs(rowsOf(document, { views: [viewOf("finish", WARNED)] }))).toEqual([
      "cantRun",
      "notDone",
    ])
    const marked = viewOf("finish", WARNED, { markedDone: true })
    expect(signs(rowsOf(document, { views: [marked], instructionMode: true }))).toEqual([
      "cantRun",
      "done",
    ])
  })

  it("counts in a chapter's row the steps under it, as the header counts them", () => {
    const document = documentOf(
      [part("One"), step("a"), step("b"), broken, part("Two"), step("c")],
      [at(0, at(1), at(2), at(3)), at(4, at(5))],
    )
    const [one, , , , two] = rowsOf(document, {
      views: [viewOf("a", DONE), viewOf("b", FAILED)],
      chapter: 1,
    })!
    expect(one).toMatchObject({ done: 1, total: 3, failed: 1, cantRun: 1, current: false })
    expect(two).toMatchObject({ done: 0, total: 1, failed: 0, cantRun: 0, current: true })
  })

  it("marks the step Next step goes to, and none when it goes to no step", () => {
    const document = documentOf([step("a"), step("b")], [at(0), at(1)])
    const next = (given: Given) => stepsOf(rowsOf(document, given)).map((row) => row.next)
    const views = [viewOf("a", DONE)]
    expect(next({ views, next: (progress) => progress.next?.index })).toEqual([false, true])
    expect(next({ views })).toEqual([false, false])
  })

  it("says why a step waits: for trust, or for the first step named and how many more", () => {
    const document = documentOf(
      [
        step("build", { title: "Build it" }),
        step("push"),
        (index) => ({ ...step("vars", { class: "form", step: false })(index), nestedIn: 1 }),
        step("deploy"),
        (index) => ({ ...step("own", { class: "form", step: false })(index), nestedIn: 3 }),
      ],
      [at(0), at(1, at(2)), at(3, at(4))],
    )
    const blocked = (...blocks: string[]) =>
      viewOf("deploy", {
        _tag: "Blocked",
        by: blocks.map((block) => ({ _tag: "WaitingFor", block, capability: "run" })),
      })
    const why = (view: ReturnType<typeof viewOf>) =>
      stepsOf(rowsOf(document, { views: [view] })).at(-1)?.why
    expect(why(viewOf("deploy", BLOCKED))).toBe("Waits until you trust this runbook")
    expect(why(blocked("own", "build"))).toBe("Waits for Build it")
    expect(why(blocked("build", "build"))).toBe("Waits for Build it")
    expect(why(blocked("vars", "push"))).toBe("Waits for push")
    expect(why(blocked("push", "build", "vars"))).toBe("Waits for push and 1 more")
    const unsubmitted = { _tag: "Blocked", by: [{ _tag: "Unsubmitted", block: "build" }] }
    expect(why(viewOf("deploy", unsubmitted))).toBe("Waits for Build it")
  })

  it("is the same for a step that has run, whether it waits for a Submit or not", () => {
    const rows = (more: Record<string, unknown>) =>
      rowsOf(PLAN, { views: [viewOf("deploy", { _tag: "Done", outcome: "success" }, more)] })
    const waitsForSubmit = [{ _tag: "Unsubmitted", block: "build" }]
    expect(rows({ waitsForSubmit })).toEqual(rows({}))
  })

  it("leaves out what a hidden part holds until it shows, and nothing in instruction mode", () => {
    const hidden = [3, 4].map((index) => ({ index, hidden: true as const }))
    const whole = told(rowsOf(PLAN))
    expect(told(rowsOf(PLAN, { shown: hidden }))).toEqual(
      whole
        ?.filter((row) => row !== "    # In a note" && row !== "  - third")
        .map((row) => row.replace("Plan 0/2", "Plan 0/1")),
    )
    expect(told(rowsOf(PLAN, { shown: [{ index: 3 }] }))).toEqual(whole)
    expect(told(rowsOf(PLAN, { shown: hidden, instructionMode: true }))).toEqual(whole)
  })

  it("lists chapters and sections without steps, and steps without headings", () => {
    const read = documentOf([part("One"), part("Two")], [at(0, heading(2, "Read this")), at(1)])
    expect(told(rowsOf(read))).toEqual(["1. One 0/0", "  # Read this", "2. Two 0/0"])
    expect(told(rowsOf(documentOf([step("a")], [at(0)])))).toEqual(["- a"])
  })

  it("gives a heading inside a step no row, though it has an id", () => {
    const document = documentOf([step("a")], [heading(2, "Out"), at(0, heading(2, "In the step"))])
    expect(told(rowsOf(document))).toEqual(["# Out", "- a"])
  })

  it.each([[[]], [[heading(1, "Title"), heading(2, "Only")]]])(
    "is none without steps and with fewer than two rows (%#)",
    (tree) => {
      expect(rowsOf(documentOf([], tree))).toBeUndefined()
    },
  )

  it("keeps each row's key while rows come and go around it", () => {
    const keys = (given: Given) => rowsOf(PLAN, given)!.map((row) => row.key)
    const fewer = keys({ shown: [3, 4].map((index) => ({ index, hidden: true as const })) })
    expect(keys({}).filter((key) => fewer.includes(key))).toEqual(fewer)
    expect(new Set(keys({})).size).toBe(10)
  })
})
