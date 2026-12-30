import { describe, expect, it } from "bun:test"
import { Predicate, Schema } from "effect"
import { BlockSummary, BlockView, DocumentView } from "./engine/protocol.ts"
import { countSteps, stepNameOf } from "./stepCount.ts"

type Fields = Readonly<Record<string, unknown>>
type Node = Fields & { readonly children?: ReadonlyArray<Node> }

const SPAN = { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } }
const ERROR = {
  _tag: "ConfigError",
  code: "badProp",
  message: "broken",
  location: { file: "/rb/runbook.mdx", span: SPAN },
}

const placed = { tag: "X", block: "X", span: SPAN }
const task = (id: string | undefined, more: Fields = {}) => ({
  ...placed,
  _tag: "Configured",
  class: "task",
  ...(id === undefined ? {} : { id }),
  step: true,
  effects: [],
  ...more,
})
const form = (id: string, nestedIn?: number) => ({
  ...placed,
  _tag: "Configured",
  class: "form",
  id,
  effects: [],
  ...(nestedIn === undefined ? { step: true } : { step: false, nestedIn }),
})
const broken = (id: string | undefined, more: Fields = {}) => ({
  ...placed,
  _tag: "Misconfigured",
  class: "task",
  ...(id === undefined ? {} : { id }),
  step: true,
  errors: [ERROR],
  ...more,
})
const chapter = (more: Fields = {}) => ({
  ...placed,
  _tag: "Configured",
  class: "display",
  step: false,
  effects: [],
  ...more,
})

const at = (index: number, ...children: ReadonlyArray<Node>): Node => ({
  type: "block",
  index,
  children,
})

const documentOf = (blocks: ReadonlyArray<Fields>, tree?: ReadonlyArray<Node>) =>
  Schema.decodeUnknownSync(DocumentView)({
    hash: `sha256:${"0".repeat(64)}`,
    tree: { type: "root", children: tree ?? blocks.map((_, index) => at(index)) },
    blocks: blocks.map((block, index) => ({ ...block, index })),
    warnings: [],
  })

const DONE = { _tag: "Done", outcome: "success" }
const WARNED = { _tag: "Done", outcome: "warning" }
const waitingFor = (block: string) => ({
  _tag: "Blocked",
  by: [{ _tag: "WaitingFor", block, capability: "values" }],
})

const withCanRun = (view: Fields) => {
  const { class: kind, status } = view
  if (kind !== "task" || !Predicate.isReadonlyObject(status)) return view
  const { _tag, by } = status
  if (_tag === "Blocked") return { ...view, canRun: { _tag, by } }
  return { ...view, canRun: { _tag: _tag === "Running" ? _tag : "AlreadyDone" } }
}

const viewsOf = (statuses: Readonly<Record<string, Fields>>, marked: ReadonlyArray<string> = []) =>
  new Map(
    Object.entries(statuses).map(([block, status]) => [
      block,
      Schema.decodeUnknownSync(BlockSummary)(
        withCanRun({
          block,
          tag: "X",
          class: "task",
          status,
          actions: [],
          outputs: {},
          ...(marked.includes(block) ? { markedDone: true } : {}),
        }),
      ),
    ]),
  )

const shown = () => false

const count = (
  document: DocumentView,
  statuses: Readonly<Record<string, Fields>> = {},
  {
    hidden = [],
    marked = [],
    instructionMode = false,
  }: {
    readonly hidden?: ReadonlyArray<number>
    readonly marked?: ReadonlyArray<string>
    readonly instructionMode?: boolean
  } = {},
) => {
  const found = countSteps(
    document,
    viewsOf(statuses, marked),
    (index) => hidden.includes(index),
    instructionMode,
  )
  return {
    of: [found.done, found.total, found.cantRun],
    steps: found.steps.map(({ index, state }) => `${index} ${state}`),
    next: found.next?.index,
  }
}

describe("countSteps", () => {
  it("counts each step, in a chapter or not, in the runbook's order, and known by its place", () => {
    const document = documentOf(
      [task("first"), chapter({ page: { noun: "chapter" } }), task("inside"), form("own", 2)],
      [at(0), at(1, at(2, at(3)))],
    )
    expect(count(document)).toEqual({ of: [0, 2, 0], steps: ["0 open", "2 open"], next: 0 })
  })

  it("leaves out a hidden step, broken or not, except in instruction mode", () => {
    const document = documentOf([task("a"), task("b"), broken("c")])
    expect(count(document, {}, { hidden: [1, 2] }).of).toEqual([0, 1, 0])
    expect(count(document, {}, { hidden: [1, 2], instructionMode: true }).of).toEqual([0, 3, 1])
  })

  it("counts no block inside a broken step, which draws none", () => {
    const document = documentOf([broken("outer"), task("inner")], [at(0, at(1))])
    expect(count(document).steps).toEqual(["0 cantRun"])
  })

  it("counts the steps in a broken chapter, which can run, and not the chapter", () => {
    const document = documentOf(
      [{ ...broken(undefined), class: "display", step: false }, task("inside")],
      [at(0, at(1))],
    )
    expect(count(document).steps).toEqual(["1 open"])
  })

  it("says a broken step can't run, over every other state", () => {
    const document = documentOf([broken("done"), broken("marked")])
    const statuses = { done: DONE, marked: DONE }
    expect(count(document, statuses, { marked: ["marked"], instructionMode: true })).toEqual({
      of: [0, 2, 2],
      steps: ["0 cantRun", "1 cantRun"],
      next: undefined,
    })
  })

  it("says once that a task whose own form is broken can't run", () => {
    const brokenForm = { ...broken("opts"), class: "form", step: false, nestedIn: 0 }
    const document = documentOf([task("deploy"), brokenForm], [at(0, at(1))])
    expect(count(document, { deploy: DONE })).toEqual({
      of: [0, 1, 1],
      steps: ["0 cantRun"],
      next: undefined,
    })
  })

  it("never gives a broken step the state of another block with its id", () => {
    const document = documentOf([task("twin"), broken("twin")])
    expect(count(document, { twin: DONE }).steps).toEqual(["0 done", "1 cantRun"])
  })

  it("counts steps with no id each, and tells them apart by place", () => {
    const document = documentOf([broken(undefined), broken(undefined)])
    expect(count(document).steps).toEqual(["0 cantRun", "1 cantRun"])
  })

  it("counts a step that finishes the runbook done only after a clean success", () => {
    const document = documentOf([task("check"), task("finish", { finishesSession: true })])
    expect(count(document, { check: WARNED, finish: WARNED }).steps).toEqual(["0 done", "1 open"])
  })

  it("counts a step marked as done in instruction mode only", () => {
    const document = documentOf([task("a")])
    const idle = { a: { _tag: "Idle" } }
    expect(count(document, idle, { marked: ["a"], instructionMode: true }).of).toEqual([1, 1, 0])
    expect(count(document, idle, { marked: ["a"] }).of).toEqual([0, 1, 0])
  })

  it("counts a step in instruction mode by its mark alone, whatever its run or sign-in did", () => {
    const document = documentOf([
      task("ran"),
      form("submitted"),
      { ...task("signed"), class: "credential" },
      task("itself"),
      task("warned"),
      task("failed"),
    ])
    const shownAs: Readonly<Record<string, Fields>> = {
      ran: { status: DONE },
      submitted: { class: "form", status: DONE },
      signed: { class: "credential", status: DONE },
      itself: { status: { _tag: "Running" }, byItself: true },
      warned: { status: WARNED },
      failed: {
        status: { _tag: "Failed", error: { _tag: "TaskFailed", message: "no", exitCode: 1 } },
      },
    }
    const tally = (instructionMode: boolean, more: Fields = {}) => {
      const views = new Map(
        Object.entries(shownAs).map(([block, view]) => [
          block,
          Schema.decodeUnknownSync(BlockView)(
            withCanRun({
              block,
              tag: "X",
              class: "task",
              actions: [],
              outputs: {},
              ...view,
              ...more,
            }),
          ),
        ]),
      )
      const found = countSteps(document, views, shown, instructionMode)
      return [found.done, found.failed, found.running]
    }
    expect(tally(false)).toEqual([5, 1, 0])
    expect(tally(true)).toEqual([0, 0, 0])
    expect(tally(true, { markedDone: true })).toEqual([6, 0, 0])
  })

  it("counts a task marked as done whose own form is broken as done in instruction mode only", () => {
    const brokenForm = { ...broken("opts"), class: "form", step: false, nestedIn: 0 }
    const document = documentOf([task("deploy"), brokenForm], [at(0, at(1))])
    const of = (instructionMode: boolean, marked: ReadonlyArray<string>) =>
      count(document, { deploy: { _tag: "Idle" } }, { marked, instructionMode }).of
    expect(of(true, ["deploy"])).toEqual([1, 1, 0])
    expect(of(true, [])).toEqual([0, 1, 1])
    expect(of(false, ["deploy"])).toEqual([0, 1, 1])
  })

  it("counts a step that runs as running in instruction mode, marked or not", () => {
    const document = documentOf([task("a"), task("b")])
    const running = { a: { _tag: "Running" }, b: { _tag: "Running" } }
    const found = countSteps(document, viewsOf(running, ["b"]), shown, true)
    expect([found.done, found.running]).toEqual([1, 2])
  })

  it("goes next to the first step not done that can run and isn't waiting, a running one too", () => {
    const document = documentOf([task("done"), broken("bad"), task("waits"), task("runs")])
    const statuses = { done: DONE, waits: waitingFor("done"), runs: { _tag: "Running" } }
    expect(count(document, statuses).next).toBe(3)
    expect(count(document, { ...statuses, runs: DONE }).next).toBeUndefined()
  })

  it("keeps a step done, and not running, while its run started by itself", () => {
    const document = documentOf([task("files"), task("after")])
    const running = viewsOf({ files: { _tag: "Running" } })
    const byItself = new Map(
      Array.from(running, ([block, view]) => [block, { ...view, byItself: true }]),
    )
    const tallied = (views: typeof running) => {
      const found = countSteps(document, views, shown, false)
      return [found.done, found.running, found.next?.index]
    }
    expect(tallied(byItself)).toEqual([1, 0, 1])
    expect(tallied(running)).toEqual([0, 1, 0])
  })

  it("has a step that waits for a broken one waiting, not broken", () => {
    const document = documentOf([broken("bad"), task("after")])
    expect(count(document, { after: waitingFor("bad") }).steps).toEqual(["0 cantRun", "1 waiting"])
  })

  it("can go next to a step that waits only for its own form, and not for more", () => {
    const document = documentOf([task("deploy"), form("opts", 0)], [at(0, at(1))])
    expect(count(document, { deploy: waitingFor("opts") }).next).toBe(0)
    const both = {
      _tag: "Blocked",
      by: [...waitingFor("opts").by, ...waitingFor("other").by],
    }
    expect(count(document, { deploy: both }).steps).toEqual(["0 waiting"])
    const untrusted = { _tag: "Blocked", by: [{ _tag: "Untrusted" }] }
    expect(count(document, { deploy: untrusted }).next).toBeUndefined()
  })

  it("counts a sign-in as done while its saved login is checked again, and what waits for it alone as one that can be done", () => {
    const document = documentOf([
      { ...task("cloud"), class: "credential" },
      task("after"),
      task("later"),
    ])
    const by = [...waitingFor("cloud").by, ...waitingFor("after").by]
    const views = viewsOf({ after: waitingFor("cloud"), later: { _tag: "Blocked", by } })
    const signIn = (more: Fields) =>
      Schema.decodeUnknownSync(BlockView)({
        block: "cloud",
        tag: "X",
        class: "credential",
        status: { _tag: "Running" },
        actions: [],
        outputs: {},
        ...more,
      })
    const counted = (more: Fields, instructionMode = false) =>
      countSteps(document, new Map([...views, ["cloud", signIn(more)]]), shown, instructionMode)

    const now = counted({ checkingSavedLogin: true })
    expect(now.steps.map(({ state }) => state)).toEqual(["done", "open", "waiting"])
    expect([now.done, now.running, now.next?.index]).toEqual([1, 0, 1])
    expect(now.steps.map(({ checking }) => checking)).toEqual([true, false, false])
    const unmarked = counted({ checkingSavedLogin: true }, true)
    expect([unmarked.done, unmarked.running]).toEqual([0, 0])
    expect(unmarked.steps.map(({ checking }) => checking)).toEqual([false, false, false])
    const marked = counted({ checkingSavedLogin: true, markedDone: true }, true)
    expect([marked.done, marked.running]).toEqual([1, 0])
    expect(marked.steps.map(({ checking }) => checking)).toEqual([false, false, false])

    const lost = counted({})
    expect(lost.steps.map(({ state }) => state)).toEqual(["open", "waiting", "waiting"])
    expect([lost.done, lost.running, lost.next?.index]).toEqual([0, 1, 0])
  })

  it("counts a sign-in that waits for another's check as done only while that check runs", () => {
    const credential = (id: string) => ({ ...task(id), class: "credential" as const })
    const document = documentOf([credential("first"), credential("second"), task("after")])
    const signIn = (block: string, more: Fields) =>
      [
        block,
        Schema.decodeUnknownSync(BlockView)({
          block,
          tag: "X",
          class: "credential",
          actions: [],
          outputs: {},
          ...more,
        }),
      ] as const
    const counted = (first: Fields, waits: Fields = waitingFor("first")) =>
      countSteps(
        document,
        new Map([
          ...viewsOf({ after: waitingFor("second") }),
          signIn("first", { status: { _tag: "Running" }, ...first }),
          signIn("second", { status: waits, checkingSavedLogin: true }),
        ]),
        shown,
        false,
      ).steps.map(({ state }) => state)

    expect(counted({ checkingSavedLogin: true })).toEqual(["done", "done", "open"])
    expect(counted({})).toEqual(["open", "waiting", "waiting"])
    expect(counted({ status: { _tag: "Done", outcome: "success" } })).toEqual([
      "done",
      "waiting",
      "waiting",
    ])
    const untrusted = { _tag: "Blocked", by: [{ _tag: "Untrusted" }] }
    expect(counted({ checkingSavedLogin: true }, untrusted)).toEqual(["done", "waiting", "waiting"])
  })

  describe("a field that waits for a sign-in whose saved login is checked", () => {
    const credential = (id: string) => ({ ...task(id), class: "credential" as const })
    const document = documentOf([
      credential("cloud"),
      credential("other"),
      form("form"),
      task("next"),
    ])
    const part = (state: Fields) => ({
      _tag: "Part",
      key: "outputs.cloud.account",
      label: "cloud.account",
      written: "{{ .outputs.cloud.account }}",
      sensitive: false,
      state,
    })
    const waitsOn = (...blocks: ReadonlyArray<string>) => ({
      parts: [{ value: blocks.map((block) => part({ _tag: "Waiting", block, key: "account" })) }],
      unresolved: blocks.map((block) => `Waits for ${block}.`),
    })
    const field = (more: Fields = waitsOn("cloud"), name = "Account") => ({
      name,
      type: "string",
      description: { type: "root", children: [] },
      required: false,
      sensitive: false,
      default: "{{ .outputs.cloud.account }}",
      linkedDefault: true,
      validations: [],
      reviewed: false,
      unresolved: [],
      ...more,
    })
    const view = (block: string, more: Fields) =>
      [
        block,
        Schema.decodeUnknownSync(BlockView)(
          withCanRun({
            block,
            tag: "X",
            class: "task",
            status: { _tag: "Idle" },
            actions: [],
            outputs: {},
            ...more,
          }),
        ),
      ] as const
    const signIn = (block: string, checked: boolean) =>
      view(block, {
        class: "credential",
        status: { _tag: checked ? "Running" : "Done", outcome: "success" },
        ...(checked ? { checkingSavedLogin: true } : {}),
      })
    const blocked = (...by: ReadonlyArray<Fields>) => ({ _tag: "Blocked", by })
    const empty = (block: string, input = "Account") => ({ _tag: "EmptyInput", block, input })
    const reads = { _tag: "WaitingFor", block: "form", capability: "values" }
    const stateOfNext = (
      next: Fields,
      formFields: ReadonlyArray<Fields> = [],
      checked: ReadonlyArray<string> = ["cloud"],
    ) =>
      countSteps(
        document,
        new Map([
          signIn("cloud", checked.includes("cloud")),
          signIn("other", checked.includes("other")),
          view("form", { class: "form", fields: formFields }),
          view("next", next),
        ]),
        shown,
        false,
      ).steps.find(({ block }) => block.id === "next")?.state

    const own = (...fields: ReadonlyArray<Fields>) => ({
      status: blocked(empty("next")),
      fields,
    })

    it("can be next for its own such field, and not once the login is no longer checked", () => {
      expect(stateOfNext(own(field()))).toBe("open")
      expect(stateOfNext(own(field()), [], [])).toBe("waiting")
      expect(stateOfNext(own(field(waitsOn("cloud", "cloud"))))).toBe("waiting")
      expect(
        stateOfNext(own(field({ ...waitsOn("cloud", "cloud"), unresolved: ["Waits."] }))),
      ).toBe("open")
    })

    it("waits for any other empty field of its own", () => {
      expect(stateOfNext(own())).toBe("waiting")
      expect(stateOfNext(own(field({})))).toBe("waiting")
      expect(stateOfNext(own(field(waitsOn("cloud"), "Other")))).toBe("waiting")
      const two = { status: blocked(empty("next"), empty("next", "Also")) }
      const fields = [field(), field(waitsOn("other"), "Also")]
      expect(stateOfNext({ ...two, fields }, [], ["cloud"])).toBe("waiting")
      expect(stateOfNext({ ...two, fields }, [], ["cloud", "other"])).toBe("open")
    })

    it("waits for a field that waits for more than the check", () => {
      expect(stateOfNext(own(field(waitsOn("cloud", "form"))))).toBe("waiting")
      const unsaid = { ...waitsOn("cloud"), unresolved: ["Waits for cloud.", "Waits for form."] }
      expect(stateOfNext(own(field(unsaid)))).toBe("waiting")
      expect(stateOfNext(own(field({ ...waitsOn("cloud"), error: "No options." })))).toBe("waiting")
    })

    it("can be next for a form that holds only for the check, and not for one that anything else holds", () => {
      const next = { status: blocked(reads) }
      const ready = field({}, "Ready")
      expect(stateOfNext(next, [field(), ready])).toBe("open")
      expect(stateOfNext(next, [field()], [])).toBe("waiting")
      expect(stateOfNext(next, [ready])).toBe("waiting")
      expect(stateOfNext(next, [field(), field({ error: "Required." }, "Wrong")])).toBe("waiting")
      expect(stateOfNext(next, [field(), field(waitsOn("other"), "Else")])).toBe("waiting")
      const unsaid = field({ unresolved: ["Waits for form."] }, "Unsaid")
      expect(stateOfNext(next, [field(), unsaid])).toBe("waiting")
      const rendering = field({ parts: [{ value: [part({ _tag: "Rendering" })] }] }, "Late")
      expect(stateOfNext(next, [field(), rendering])).toBe("waiting")
      const run = { status: blocked({ ...reads, capability: "run" }) }
      expect(stateOfNext(run, [field()])).toBe("waiting")
    })

    it("keeps a form that reads such a form waiting", () => {
      const chained = documentOf([credential("cloud"), form("form"), form("next")])
      const views = new Map([
        signIn("cloud", true),
        view("form", { class: "form", fields: [field()] }),
        view("next", { class: "form", status: blocked(reads) }),
      ])
      expect(countSteps(chained, views, shown, false).steps.at(-1)?.state).toBe("waiting")
    })
  })

  it("counts no step as waiting in instruction mode", () => {
    const document = documentOf([task("after")])
    const statuses = { after: waitingFor("before") }
    expect(count(document, statuses, { instructionMode: true }).next).toBe(0)
  })

  const failedWith = (tag: string) => ({
    _tag: "Failed",
    error: { _tag: tag, message: "no", exitCode: 1 },
  })
  const EXPIRED = {
    _tag: "Failed",
    error: { _tag: "CredentialError", kind: "expired", message: "The credential has expired." },
  }
  const tallied = (
    document: DocumentView,
    views: Readonly<Record<string, Fields>>,
    instructionMode = false,
  ) => {
    const found = countSteps(document, viewsOf(views), shown, instructionMode)
    return {
      failed: found.steps.filter((step) => step.failed).map((step) => step.index),
      running: found.steps.filter((step) => step.running).map((step) => step.index),
      of: [found.failed, found.running],
    }
  }

  it("counts as failed a step whose run or sign-in failed, an expired one too, and not a stopped or running one", () => {
    const document = documentOf([task("run"), task("sign"), task("stopped"), task("again")])
    const statuses = {
      run: failedWith("TaskFailed"),
      sign: EXPIRED,
      stopped: failedWith("TaskCancelled"),
      again: { _tag: "Running" },
    }
    expect(tallied(document, statuses)).toEqual({ failed: [0, 1], running: [3], of: [2, 1] })
  })

  it("counts no step marked as done in instruction mode as failed, and a broken one as neither", () => {
    const document = documentOf([task("a"), broken("b")])
    const statuses = { a: EXPIRED, b: EXPIRED }
    expect(tallied(document, statuses).failed).toEqual([0])
    expect(countSteps(document, viewsOf({ a: EXPIRED }, ["a"]), shown, true).failed).toBe(0)
  })

  it("names a step by the title its values give it, then its own, its id as written, its id", () => {
    const [titled, plain] = documentOf([task("a_b", { title: "Own" }), task(undefined)]).blocks
    expect(stepNameOf(titled!, { index: 0, title: "Filled" })).toBe("Filled")
    expect(stepNameOf(titled!, undefined)).toBe("Own")
    expect(stepNameOf(titled!, { index: 0, title: " " })).toBe("a_b")
    expect(stepNameOf(plain!, undefined)).toBe("Untitled step")
  })

  it("has nothing to count in a runbook with no steps", () => {
    const document = documentOf([chapter()])
    expect(countSteps(document, new Map(), shown, false)).toEqual({
      steps: [],
      total: 0,
      done: 0,
      cantRun: 0,
      failed: 0,
      running: 0,
      next: undefined,
    })
  })

  it("counts every step of a runbook that is all broken as one that can't run", () => {
    const document = documentOf([broken("a"), broken("b"), broken("c")])
    expect(count(document).of).toEqual([0, 3, 3])
  })
})
