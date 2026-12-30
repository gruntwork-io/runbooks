import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from "bun:test"
import { DateTime, Effect, Schema } from "effect"
import { Profiler, StrictMode, type ReactNode } from "react"
import type { ViewRequest } from "@runbooks/blocks/viewMap"
import {
  BlockId,
  BlockView,
  DocumentView,
  NextFiles,
  NextFilesVersion,
  type NextFilesState,
} from "@runbooks/core/protocol"
import { makePendingStore, WaitingContext } from "./files/pendingStore.ts"
import { FilesRevealContext, type Reveal, type RevealStore } from "./files/reveal.ts"
import { FollowingContext } from "./following.ts"
import { makeLiveStore } from "./live.ts"
import type { NextFilesShown, NextFilesStore } from "./nextFiles.ts"
import { NOTHING_PRESSED, type PressedStore } from "./pressed.ts"
import { makeStore } from "./store.ts"
import { withCanRun } from "./test-utils/canRun.ts"
import { fakeFollowing } from "./test-utils/fakeFollowing.ts"
import { partIn, partsIn, stateOf } from "./test-utils/parts.ts"
import { installDom } from "./testDom.ts"
import { seenAs } from "./test-utils/seenAs.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, renderHook, screen } =
  await import("@testing-library/react")
const { RunbookMarkdown: Markdown } = await import("./runbookMarkdown.tsx")
const { useQuietRun } = await import("./quietRun.ts")

beforeEach(() => jest.useFakeTimers())
afterEach(() => {
  cleanup()
  jest.useRealTimers()
})

const task = (fields: Record<string, unknown>) =>
  Schema.decodeUnknownSync(BlockView)(
    withCanRun({
      block: "deploy",
      tag: "Example",
      class: "task",
      status: { _tag: "Idle" },
      actions: ["run"],
      outputs: {},
      ...fields,
    }),
  )

const wait = (millis: number) =>
  act(() => {
    jest.advanceTimersByTime(millis)
  })

const version = (n: number) => Schema.decodeSync(NextFilesVersion)(String(n).padStart(32, "0"))
const deploy = Schema.decodeSync(BlockId)("deploy")
const RENDERING: NextFilesState = { _tag: "Rendering" }
const rendered = (n: number): NextFilesState => ({ _tag: "Rendered", version: version(n) })
const CHANGE = {
  path: "main.tf",
  change: "modified",
  additions: 1,
  deletions: 1,
  diff: { _tag: "Lines", lines: [{ kind: "addition", text: "env" }] },
}
const readOf = (
  n: number,
  files: ReadonlyArray<unknown> = [],
  more: Record<string, unknown> = {},
): NextFilesShown => ({
  _tag: "Read",
  next: Schema.decodeUnknownSync(NextFiles)({
    version: version(n),
    folder: "/work/generated",
    files,
    total: files.length,
    ...more,
  }),
})
const WAITS = { waits: "autoAcceptOff" }
type Note = readonly [string, (n: number) => NextFilesShown]
const NOTED: ReadonlyArray<Note> = [
  [
    "a note of held files",
    (n) => readOf(n, [{ ...CHANGE, state: "held" }], { held: 1, edited: 1 }),
  ],
  [
    "a note of kept files",
    (n) => readOf(n, [{ ...CHANGE, state: "kept" }], { kept: 1, edited: 1 }),
  ],
]
const TELLING: ReadonlyArray<Note> = [
  ["a note that changes wait", (n) => readOf(n, [CHANGE], WAITS)],
  ["a failure to read", () => ({ _tag: "Failed", line: "Not read." })],
]
const NOTES = [...TELLING, ...NOTED]

const logOf = (run: string) => ({ run, offset: 0, total: 0, lines: [] })
const DONE = { status: { _tag: "Done", outcome: "success" }, actions: ["run", "reset"] }
const done = (run: string, count: number, more: Record<string, unknown> = {}) =>
  task({
    ...DONE,
    log: logOf(run),
    files: Array.from({ length: count }, (_, i) => ({ path: `/work/${i}`, change: "created" })),
    ...more,
  })
const RUNNING = { status: { _tag: "Running" }, actions: ["cancel", "reset", "setValues"] }
const goes = (run: string, more: Record<string, unknown> = {}) =>
  task({ ...RUNNING, byItself: true, log: logOf(run), ...more })
const failed = task({
  status: { _tag: "Failed", error: { _tag: "TaskFailed", message: "It failed.", exitCode: 1 } },
  actions: ["run", "reset"],
})

const answering = () => {
  const reading: NextFilesShown = { _tag: "Reading" }
  const answers = new Map<string, NextFilesShown>()
  const listeners = new Set<() => void>()
  const store: NextFilesStore = {
    get: (_, at) => answers.get(at) ?? reading,
    subscribe: (one) => {
      listeners.add(one)
      return () => listeners.delete(one)
    },
    open: () => () => {},
  }
  const answer = (n: number, read: NextFilesShown) =>
    act(() => {
      answers.set(version(n), read)
      listeners.forEach((one) => one())
    })
  return { store, answer }
}

interface Given {
  readonly view: BlockView
  readonly nextFiles: NextFilesState | undefined
  readonly instructionMode?: boolean
}

const quieting = ({
  first = done("r-1", 3),
  read = readOf(1),
  pressed = NOTHING_PRESSED,
}: {
  readonly first?: BlockView
  readonly read?: NextFilesShown
  readonly pressed?: PressedStore
} = {}) => {
  const { store, answer } = answering()
  answer(1, read)
  const following = fakeFollowing({ nextFiles: store, pressed })
  const hook = renderHook(
    ({ view, nextFiles, instructionMode = false }: Given) =>
      useQuietRun(view, nextFiles, instructionMode),
    {
      initialProps: { view: first, nextFiles: rendered(1) } as Given,
      wrapper: ({ children }: { readonly children: ReactNode }) => (
        <StrictMode>
          <FollowingContext value={following}>{children}</FollowingContext>
        </StrictMode>
      ),
    },
  )
  const now = () => hook.result.current
  return {
    now,
    answer,
    unmount: hook.unmount,
    checking: () => now().nextFiles?._tag === "Rendering",
    drawn: () => ({ nextFiles: now().nextFiles, read: now().read }),
    show: (view: BlockView, nextFiles?: NextFilesState, instructionMode = false) =>
      hook.rerender({ view, nextFiles, instructionMode }),
  }
}

const CLEAN = { nextFiles: rendered(1), read: readOf(1) }

describe("a run that started by itself", () => {
  it("draws the step as it was for the first 500 ms", () => {
    const step = quieting()
    const run = goes("r-2", {
      fields: [],
      labels: { run: "Generate", running: "Generating" },
      notices: [{ heading: "Note", message: "Read it." }],
    })
    step.show(run)
    wait(499)
    const before = done("r-1", 3)
    expect<unknown>(step.now().view).toEqual({
      ...run,
      byItself: undefined,
      status: before.class === "task" ? before.status : undefined,
      canRun: { _tag: "Ready" },
      files: before.class === "task" ? before.files : undefined,
      log: logOf("r-1"),
    })
    expect(step.now().view).not.toHaveProperty("byItself")
    wait(1)
    expect(step.now().view).toBe(run)
  })

  it("shows its end at once", () => {
    const step = quieting()
    step.show(goes("r-2"))
    wait(100)
    const end = done("r-2", 1)
    step.show(end, RENDERING)
    expect(step.now().view).toBe(end)
  })

  it.each([
    ["a failure", failed, false],
    ["a stop", task({ actions: ["run"] }), false],
    [
      "a question",
      goes("r-2", {
        question: {
          subject: "the pick",
          heading: "Pick one",
          message: "Each does its own thing.",
          choices: [{ key: "a", label: "A", does: "It does A." }],
          origin: "person",
        },
      }),
      false,
    ],
    [
      "an approval",
      goes("r-2", {
        approval: {
          approval: "1b9d6bcd-bbfd-7b2d-9b5d-ab8dfbbd4bed",
          block: "deploy",
          action: "run",
        },
      }),
      false,
    ],
    ["a configuration error", task({ status: { _tag: "Misconfigured" }, actions: [] }), false],
    ["instruction mode", goes("r-2"), true],
    ["a run somebody pressed", task({ ...RUNNING, log: logOf("r-2") }), false],
  ])("is not held back for %s", (_, view, instructionMode) => {
    const step = quieting()
    wait(100)
    step.show(view, undefined, instructionMode)
    expect(step.now().view).toBe(view)
  })

  it.each([
    ["with the end of the first seen", true],
    ["with the end of the first missed", false],
  ])("counts anew for a second run, %s", (_, seen) => {
    const step = quieting()
    step.show(goes("r-2"))
    wait(400)
    if (seen) step.show(done("r-2", 1), RENDERING)
    step.show(goes("r-3"))
    wait(499)
    expect(step.now().view).toMatchObject({ status: { _tag: "Done" } })
    wait(1)
    expect(step.now().view).toMatchObject({ status: { _tag: "Running" } })
  })

  it("hides nothing while a press isn't let go, and hides the next letter after", () => {
    const presses = makeStore<ReadonlyMap<BlockId, number>>(new Map())
    const step = quieting({
      read: NOTED[0]![1](1),
      pressed: { ...presses, held: NOTHING_PRESSED.held },
    })
    act(() => presses.set(new Map([[deploy, 1]])))
    const end = done("r-2", 1)
    step.show(end, RENDERING)
    expect(step.now().view).toBe(end)
    expect(step.checking()).toBe(true)
    step.answer(2, readOf(2))
    step.show(end, rendered(2))
    act(() => presses.set(new Map()))
    step.show(done("r-2", 1, { fields: [] }), RENDERING)
    expect(step.drawn()).toEqual({ nextFiles: rendered(2), read: readOf(2) })
  })

  it("is an ordinary run at once with no Done seen before", () => {
    const run = goes("r-2")
    const step = quieting({ first: run })
    expect(step.now().view).toBe(run)
    expect(step.checking()).toBe(false)
  })
})

describe("the checks of a run by itself", () => {
  const typed = () => done("r-1", 3, { fields: [] })

  it("hides a check for 1,000 ms after the last letter", () => {
    const step = quieting()
    step.show(typed(), RENDERING)
    wait(200)
    step.show(typed(), RENDERING)
    wait(700)
    step.show(typed(), RENDERING)
    wait(999)
    expect(step.drawn()).toEqual(CLEAN)
    wait(1)
    expect(step.checking()).toBe(true)
  })

  it("doesn't count anew for a new view with the same fields", () => {
    const step = quieting()
    const view = typed()
    step.show(view, RENDERING)
    wait(500)
    step.show({ ...view }, RENDERING)
    wait(499)
    expect(step.checking()).toBe(false)
    wait(1)
    expect(step.checking()).toBe(true)
  })

  it.each([
    ["seen", true],
    ["never seen", false],
  ])("hides the check after a run for 1,000 ms from its end, the run %s", (_, seen) => {
    const step = quieting()
    step.show(done("r-1", 3), RENDERING)
    wait(400)
    if (seen) step.show(goes("r-2"))
    wait(30)
    step.show(done("r-2", 1), RENDERING)
    wait(999)
    expect(step.drawn()).toEqual(CLEAN)
    wait(1)
    expect(step.checking()).toBe(true)
  })

  it('keeps "Checking…" from its first moment to the last read', () => {
    const step = quieting()
    const seen: boolean[] = []
    step.show(done("r-1", 3), RENDERING)
    wait(1_100)
    seen.push(step.checking())
    step.answer(2, readOf(2, [CHANGE]))
    step.show(done("r-1", 3), rendered(2))
    seen.push(step.checking())
    wait(5)
    step.show(done("r-1", 3))
    seen.push(step.checking())
    step.show(goes("r-2"))
    wait(25)
    seen.push(step.checking())
    step.show(done("r-2", 1), RENDERING)
    wait(700)
    seen.push(step.checking())
    step.answer(3, readOf(3))
    step.show(done("r-2", 1), rendered(3))
    expect(seen).toEqual([true, true, true, true, true])
    expect(step.drawn()).toEqual({ nextFiles: rendered(3), read: readOf(3) })
  })

  it("keeps it 400 ms when nothing is found", () => {
    const step = quieting()
    step.show(done("r-1", 3), RENDERING)
    wait(1_000)
    wait(10)
    step.answer(2, readOf(2))
    step.show(done("r-1", 3), rendered(2))
    wait(389)
    expect(step.checking()).toBe(true)
    wait(1)
    expect(step.drawn()).toEqual({ nextFiles: rendered(2), read: readOf(2) })
  })

  it.each(TELLING)("says it is checking at once after %s", (_, note) => {
    const step = quieting({ read: note(1) })
    step.show(done("r-1", 3), RENDERING)
    expect(step.checking()).toBe(true)
  })

  it.each(NOTES.flatMap(([name, note]) => [100, 1_010].map((at) => [name, at, note] as const)))(
    "gives %s at once, read %d ms into a check",
    (_, at, note) => {
      const step = quieting()
      step.show(done("r-1", 3), RENDERING)
      wait(at)
      step.answer(2, note(2))
      step.show(done("r-1", 3), rendered(2))
      expect(step.drawn()).toEqual({ nextFiles: rendered(2), read: note(2) })
    },
  )

  it.each(NOTED)("keeps %s until the next one is read, over a run by itself", (_, note) => {
    const step = quieting({ read: note(1) })
    const old = { nextFiles: rendered(1), read: note(1) }
    step.show(done("r-1", 3), RENDERING)
    expect(step.drawn()).toEqual(old)
    wait(400)
    step.show(goes("r-2"))
    wait(30)
    expect(step.drawn()).toEqual(old)
    step.show(done("r-2", 1), RENDERING)
    wait(999)
    expect(step.drawn()).toEqual(old)
    step.answer(2, note(2))
    step.show(done("r-2", 1), rendered(2))
    expect(step.drawn()).toEqual({ nextFiles: rendered(2), read: note(2) })
  })

  it.each(NOTED)("says it is checking 1,000 ms into a check after %s", (_, note) => {
    const step = quieting({ read: note(1) })
    step.show(done("r-1", 3), RENDERING)
    wait(999)
    expect(step.checking()).toBe(false)
    wait(1)
    expect(step.checking()).toBe(true)
  })

  it.each(NOTED)("gives a note with Accept all as soon as it is read, after %s", (_, note) => {
    const step = quieting({ read: note(1) })
    step.show(done("r-1", 3), RENDERING)
    wait(100)
    const waits = readOf(2, [CHANGE], WAITS)
    step.answer(2, waits)
    step.show(done("r-1", 3), rendered(2))
    expect(step.drawn()).toEqual({ nextFiles: rendered(2), read: waits })
  })

  it("lets go after 500 ms when no run and no check comes", () => {
    const step = quieting()
    step.show(done("r-1", 3), RENDERING)
    step.show(done("r-1", 3))
    wait(499)
    expect(step.drawn()).toEqual(CLEAN)
    wait(1)
    expect(step.drawn()).toEqual({ nextFiles: undefined, read: undefined })
  })

  it("lets go at once when the step can't run", () => {
    const step = quieting()
    step.show(done("r-1", 3), RENDERING)
    step.show(done("r-1", 3, { status: DONE.status, runNeedsInput: true }))
    expect(step.drawn()).toEqual({ nextFiles: undefined, read: undefined })
  })
})

it("keeps its rules in every order", () => {
  const STEPS = [
    "letter",
    "nothing",
    "writes",
    "note",
    "held",
    "run",
    "end",
    "fail",
    600,
    1_100,
  ] as const
  const LENGTH = 3
  const broken: string[] = []
  for (let order = 0; order < STEPS.length ** LENGTH; order++) {
    const steps = Array.from(
      { length: LENGTH },
      (_, at) => STEPS[Math.floor(order / STEPS.length ** at) % STEPS.length]!,
    )
    const first = readOf(1)
    const step = quieting({ read: first })
    let now = 0
    let runs = 1
    let checks = 1
    let view = done("r-1", 3)
    let nextFiles = step.now().nextFiles
    let answered = first
    let going: { since: number; loud: boolean } | undefined
    let hides = true
    let checking: { since: number; hadHidden: boolean } | undefined
    const noteIn = (read: NextFilesShown | undefined) =>
      read?._tag === "Read" && read.next.waits !== undefined
    const heldIn = (read: NextFilesShown | undefined) =>
      read?._tag === "Read" && read.next.held !== undefined
    let lastNote = first
    const look = () => {
      const fail = (rule: string) => broken.push(`${steps.join(",")} at ${now}: ${rule}`)
      const drawnView = step.now().view
      const running =
        drawnView !== undefined && "status" in drawnView && drawnView.status._tag === "Running"
      const older = going !== undefined && (going.loud || now - going.since >= 500)
      if (running !== older) fail(older ? "an old run isn't seen" : "a young run is seen")
      if (view === failed && drawnView !== failed) fail("Failed is late")
      const real = nextFiles?._tag === "Rendered" && noteIn(answered)
      if (noteIn(step.now().read) !== real) fail("a note differs from the real one")
      const drawnRead = step.now().read
      if (heldIn(drawnRead) && drawnRead !== lastNote) fail("a held note older than the last one")
      const realHeld = nextFiles?._tag === "Rendered" && heldIn(answered)
      if (realHeld && drawnRead !== answered) fail("a held note is late")
      if (step.checking()) checking ??= { since: now, hadHidden: hides }
      else {
        const early = checking?.hadHidden === true && now - checking.since < 400
        if (early && !real && !realHeld && view !== failed && !running)
          fail('"Checking…" left early')
        checking = undefined
      }
    }
    const pass = (millis: number) => {
      for (let passed = 0; passed < millis; passed += 50) {
        wait(50)
        now += 50
        look()
      }
    }
    const show = (next: BlockView, files?: NextFilesState) => {
      view = next
      nextFiles = files
      step.show(next, files)
    }
    const read = (found: NextFilesShown) => {
      answered = found
      if (noteIn(found) || heldIn(found)) lastNote = found
      going = undefined
      step.answer(checks, found)
      show(done(`r-${runs}`, 1), rendered(checks))
    }
    for (const next of steps) {
      switch (next) {
        case "letter":
          if (going === undefined) show(done(`r-${runs}`, 1, { fields: [] }), RENDERING)
          else show(goes(`r-${runs}`, { fields: [] }))
          break
        case "nothing":
          hides = true
          read(readOf(++checks))
          break
        case "writes":
          read(readOf(++checks, [CHANGE]))
          break
        case "note":
          hides = false
          read(readOf(++checks, [CHANGE], WAITS))
          break
        case "held":
          hides = true
          read(readOf(++checks, [{ ...CHANGE, state: "held" }], { held: 1, edited: 1 }))
          break
        case "run": {
          const quiet =
            going !== undefined ? !going.loud && now - going.since < 500 : view !== failed
          going = { since: now, loud: !quiet }
          show(goes(`r-${++runs}`))
          break
        }
        case "end":
          going = undefined
          show(done(`r-${runs}`, 1), RENDERING)
          break
        case "fail":
          hides = false
          going = undefined
          show(failed)
          break
        case 600:
        case 1_100:
          pass(next)
          continue
      }
      look()
    }
    pass(1_500)
    if (going === undefined && nextFiles?._tag !== "Rendering") {
      const real = nextFiles === undefined ? undefined : answered
      if (step.now().nextFiles !== nextFiles || step.now().read !== real)
        broken.push(`${steps.join(",")}: the real next files aren't drawn at the end`)
    }
    step.unmount()
  }
  expect(broken.slice(0, 5)).toEqual([])
}, 20_000)

const DOCUMENT = (more: Record<string, unknown>) =>
  Schema.decodeUnknownSync(DocumentView)({
    hash: `sha256:${"0".repeat(64)}`,
    tree: { type: "root", children: [{ type: "block", index: 0, children: [] }] },
    blocks: [
      {
        _tag: "Configured",
        index: 0,
        id: "deploy",
        tag: "Example",
        block: "Example",
        class: "task",
        span: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
        step: true,
        effects: ["process"],
        ...more,
      },
    ],
    warnings: [],
  })

const frame = () => {
  const found = document.getElementById("runbook-block-deploy")
  if (found === null) throw new Error("The page drew no frame for deploy.")
  return found
}
const buttons = () =>
  partsIn(frame(), "block-actions").flatMap((actions) => [...actions.querySelectorAll("button")])
const row = () =>
  buttons().map((button) => `${button.textContent} ${button.dataset["stop"] ?? stateOf(button)}`)
const button = (name: string) => screen.queryByRole<HTMLButtonElement>("button", seenAs(name))
const line = () => partIn(frame(), "block-status")?.textContent
const look = () => frame().dataset["look"]
const text = () => frame().textContent ?? ""

const GENERATE = { run: "Generate", running: "Generating", again: "Update", done: "Up to date" }
const region = (value: string) => ({
  name: "region",
  type: "string",
  description: { type: "root", children: [] },
  required: false,
  sensitive: false,
  validations: [],
  reviewed: false,
  linkedDefault: false,
  unresolved: [],
  value: { _tag: "Shown", value },
})
const template = (run: string, count: number, more: Record<string, unknown> = {}) =>
  done(run, count, { labels: GENERATE, actions: ["run", "reset", "setValues"], ...more })
const generating = (run: string, more: Record<string, unknown> = {}) =>
  goes(run, { labels: GENERATE, ...more })

const page = ({
  first = template("r-1", 3),
  read = readOf(1),
  block = { autoCollapse: true },
  reveals = [],
  waiting = false,
}: {
  readonly waiting?: boolean
  readonly reveals?: Reveal[]
  readonly first?: BlockView
  readonly read?: NextFilesShown
  readonly block?: Record<string, unknown>
} = {}) => {
  const { store, answer } = answering()
  answer(1, read)
  const live = makeLiveStore()
  const sent: ViewRequest[] = []
  const show = (view: BlockView, nextFiles?: NextFilesState) =>
    act(() => {
      live.set({
        ...(waiting ? { document: DOCUMENT(block) } : {}),
        blocks: new Map([[view.block, view]]),
        shown: new Map(nextFiles === undefined ? [] : [[0, { index: 0, nextFiles }]]),
      })
    })
  show(first, rendered(1))
  const changes = makePendingStore(live, store)
  if (waiting) changes.start()
  const following = fakeFollowing({
    live,
    nextFiles: store,
    act: (_block, request) =>
      Effect.sync(() => {
        sent.push(request)
        return undefined
      }),
  })
  const drawings: string[] = []
  const looks: (string | undefined)[] = []
  const drawn = () => {
    if (document.getElementById("runbook-block-deploy") === null) return
    looks.push(look())
    drawings.push(`${text()} | ${row().join(", ")}`)
  }
  render(
    <Profiler id="page" onRender={drawn}>
      <WaitingContext value={changes.waiting}>
        <FollowingContext value={following}>
          <FilesRevealContext value={revealsInto(reveals)}>
            <Markdown document={DOCUMENT(block)} runbook="/work/runbook.mdx" session="s-1" />
          </FilesRevealContext>
        </FollowingContext>
      </WaitingContext>
    </Profiler>,
  )
  const open = () => fireEvent.click(screen.getByRole("button", { name: "Open" }))
  return { show, answer, sent, open, drawings, looks }
}

const revealsInto = (asked: Reveal[]): RevealStore => ({
  get: () => asked.at(-1),
  subscribe: () => () => {},
  request: (block, tab, file) => {
    asked.push({ block, tab, file })
  },
  drop: () => {},
})

const logWith = (run: string, ...texts: string[]) => ({
  run,
  offset: 0,
  total: texts.length,
  lines: texts.map((said) => ({ stream: "stdout", text: said, at: DateTime.makeUnsafe(0) })),
})

describe("the page during a run that started by itself", () => {
  it("changes nothing in the step for 499 ms", () => {
    const { show, open } = page()
    open()
    const step = () => frame().outerHTML.replace(/ data-(status|outcome)="[^"]*"/g, "")
    const before = step()
    expect(before).toContain("Wrote 3 files")
    show(generating("r-2"))
    expect(frame().dataset["status"]).toBe("Running")
    expect(step()).toBe(before)
    wait(499)
    expect(step()).toBe(before)
    expect(button("Stop")).toBeNull()
  })

  it('goes from "Wrote 3 files" to "Wrote 1 file" in one drawing, at the end of the run', () => {
    const { show, answer, drawings } = page({ block: {} })
    drawings.length = 0
    show(template("r-1", 3), RENDERING)
    wait(100)
    answer(2, readOf(2, [CHANGE]))
    show(template("r-1", 3), rendered(2))
    show(template("r-1", 3))
    wait(5)
    show(generating("r-2"))
    wait(25)
    expect(drawings.filter((one) => !one.includes("Wrote 3 files"))).toEqual([])
    const before = drawings.length
    show(template("r-2", 1), RENDERING)
    wait(100)
    answer(3, readOf(3))
    show(template("r-2", 1), rendered(3))
    wait(2_000)
    const after = drawings.slice(before)
    expect(after.length).toBeGreaterThan(0)
    expect(after.filter((one) => !one.includes("Wrote 1 file"))).toEqual([])
    expect(drawings.filter((one) => /Checking|Update|Stop/.test(one))).toEqual([])
  })

  it("is blue with Stop from 500 ms, and stays so for 400 ms", () => {
    const { show, open, sent } = page()
    open()
    show(generating("r-2"))
    wait(499)
    expect([look(), line()]).toEqual(["done", "Up to date"])
    wait(1)
    expect([look(), line()]).toEqual(["running", "Generating…"])
    const stop = button("Stop")
    expect(stop?.dataset["stop"]).toBe("shown")
    fireEvent.click(stop!)
    expect(sent).toEqual([{ _tag: "CancelBlock" }])
    wait(100)
    show(template("r-2", 1), RENDERING)
    wait(299)
    expect(look()).toBe("running")
    wait(1)
    expect(look()).toBe("done")
    expect(button("Stop")).toBeNull()
  })

  it("goes on running for a second run that starts in the look, then waits 500 ms", () => {
    const { show, open } = page()
    open()
    show(generating("r-2"))
    wait(500)
    wait(100)
    show(template("r-2", 1), RENDERING)
    wait(100)
    show(generating("r-3"))
    wait(199)
    expect(look()).toBe("running")
    wait(1)
    expect(look()).toBe("done")
    expect(button("Stop")).toBeNull()
    wait(299)
    expect(look()).toBe("done")
    wait(1)
    expect(look()).toBe("running")
    expect(button("Stop")?.dataset["stop"]).toBe("shown")
  })

  it("shows a failure at once", () => {
    const { show, open } = page()
    open()
    show(generating("r-2"))
    wait(100)
    show(
      task({
        status: {
          _tag: "Failed",
          error: { _tag: "TaskFailed", message: "It failed.", exitCode: 1 },
        },
        actions: ["run", "reset"],
        labels: GENERATE,
        log: logOf("r-2"),
      }),
    )
    expect([look(), line()]).toEqual(["failed", "Failed: It failed."])
  })

  it.each([100, 2_000])(
    "stays open, with the focus and the text of its field, over a run of %d ms",
    (millis) => {
      const typed = { fields: [region("eu-west-12")] }
      const { show, open } = page({ first: template("r-1", 3, { fields: [region("eu-west-1")] }) })
      open()
      const input = screen.getByRole<HTMLInputElement>("textbox")
      act(() => input.focus())
      fireEvent.change(input, { target: { value: "eu-west-12" } })
      const stays = () => {
        expect(frame().dataset["folded"]).toBe("false")
        expect(document.activeElement).toBe(input)
        expect(input.value).toBe("eu-west-12")
      }
      show(template("r-1", 3, typed), RENDERING)
      wait(30)
      show(generating("r-2", typed))
      stays()
      wait(millis)
      stays()
      show(template("r-2", 1, typed), RENDERING)
      stays()
      wait(1_500)
      stays()
    },
  )

  it.each([100, 2_000])("stays folded over a run of %d ms", (millis) => {
    const { show } = page()
    const folded = () => frame().dataset["folded"]
    expect(folded()).toBe("true")
    show(generating("r-2"))
    expect(folded()).toBe("true")
    wait(millis)
    expect(folded()).toBe("true")
    show(template("r-2", 1), RENDERING)
    expect(folded()).toBe("true")
    wait(1_500)
    expect(folded()).toBe("true")
  })

  it("keeps the step as it is while somebody types ten letters", () => {
    const letters = "abcdefghij"
    const fields = (count: number) => ({ fields: [region(letters.slice(0, count))] })
    const { show, answer, open, drawings } = page({ first: template("r-1", 3, fields(0)) })
    open()
    const alike = (one: string) => one.replace(/Wrote \d+ files?/, "Wrote")
    const before = alike(`${text()} | ${row().join(", ")}`)
    drawings.length = 0
    let count = 3
    let run = 1
    const runAfterACheck = (letter: number, written: number) => {
      wait(400)
      answer(run + 1, readOf(run + 1, [CHANGE]))
      show(template(`r-${run}`, count, fields(letter)), rendered(run + 1))
      show(template(`r-${run}`, count, fields(letter)))
      wait(5)
      show(generating(`r-${++run}`, fields(letter)))
      wait(30)
      count = written
      show(template(`r-${run}`, count, fields(letter)), RENDERING)
    }
    for (let letter = 1; letter <= letters.length; letter++) {
      show(template(`r-${run}`, count, fields(letter)), RENDERING)
      if (letter === 3) runAfterACheck(letter, 2)
      if (letter === letters.length) runAfterACheck(letter, 1)
      else wait(150)
    }
    wait(400)
    answer(4, readOf(4))
    show(template(`r-${run}`, count, fields(letters.length)), rendered(4))
    wait(2_000)
    expect(drawings.length).toBeGreaterThan(letters.length)
    expect(text()).toContain("Wrote 1 file")
    expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe(letters)
    expect([...new Set(drawings.map(alike))]).toEqual([before])
  })

  it.each([
    ["Auto-accept off", [CHANGE], WAITS, "", false],
    [
      "Auto-accept on and a file held",
      [{ ...CHANGE, state: "held" }],
      { held: 1, edited: 1 },
      " · 1 held",
      true,
    ],
  ])(
    "keeps the step yellow and its line the same while somebody types ten letters with %s",
    (_, files, more, held, runs) => {
      const letters = "abcdefghij"
      const fields = (count: number) => ({ fields: [region(letters.slice(0, count))] })
      const { show, answer, drawings, looks } = page({
        first: template("r-1", 3, fields(0)),
        read: readOf(1, files, more),
        block: {},
        waiting: true,
      })
      drawings.length = 0
      looks.length = 0
      let run = 1
      for (let letter = 1; letter <= letters.length; letter++) {
        const typed = fields(letter)
        show(template(`r-${run}`, 3, typed), RENDERING)
        wait(150)
        answer(letter + 1, readOf(letter + 1, files, more))
        show(template(`r-${run}`, 3, typed), rendered(letter + 1))
        if (!runs) continue
        show(template(`r-${run}`, 3, typed))
        wait(5)
        show(generating(`r-${++run}`, typed))
        wait(30)
        show(template(`r-${run}`, 3, typed), RENDERING)
        show(template(`r-${run}`, 3, typed), rendered(letter + 1))
      }
      wait(2_000)
      const written = `Last run wrote 3 files${held}Changed files`
      expect(drawings.length).toBeGreaterThan(letters.length)
      expect(drawings.filter((one) => !one.includes(written))).toEqual([])
      expect([...new Set(looks)]).toEqual(["changesWait"])

      show(template(`r-${run}`, 3, fields(0)), RENDERING)
      answer(20, readOf(20))
      show(template(`r-${run}`, 3, fields(0)), rendered(20))
      wait(2_000)
      expect(look()).toBe("done")
      expect(text()).toContain("Wrote 3 filesChanged files")
      expect(text()).not.toContain("Last run")
    },
  )

  it.each([
    ["held", "Review in Pending", "pending", NOTED[0]![1]],
    ["kept", "See them", "changed", NOTED[1]![1]],
  ] as const)(
    "keeps the note of %s files and its press while a typed change is checked",
    (_, press, tab, note) => {
      const reveals: Reveal[] = []
      const fields = (value: string) => ({ fields: [region(value)] })
      const { show, answer, open, drawings } = page({
        first: template("r-1", 3, fields("eu")),
        read: note(1),
        reveals,
      })
      open()
      const before = `${text()} | ${row().join(", ")}`
      drawings.length = 0
      show(template("r-1", 3, fields("eu-")), RENDERING)
      wait(400)
      fireEvent.click(button(press)!)
      wait(599)
      show(generating("r-2", fields("eu-")))
      wait(30)
      show(template("r-1", 3, fields("eu-")), RENDERING)
      wait(30)
      expect(drawings.length).toBeGreaterThan(0)
      expect([...new Set(drawings)]).toEqual([before])
      expect(reveals).toEqual([{ block: deploy, tab, file: undefined }])
      answer(2, note(2))
      show(template("r-1", 3, fields("eu-")), rendered(2))
      expect([...new Set(drawings)]).toEqual([before])
    },
  )

  it.each([
    ["writes what waited", 1, "status"],
    ["is typed back so that nothing waits", undefined, null],
  ])("reads the written line aloud only if a run by itself %s", (_, wrote, role) => {
    const { show, answer } = page({ read: readOf(1, [CHANGE], WAITS), block: {}, waiting: true })
    const written = () => {
      const [first] = partsIn(frame(), "block-written-row")
      return [first?.textContent, first?.getAttribute("role")]
    }
    expect(written()).toEqual(["Last run wrote 3 filesChanged files", null])
    show(template("r-1", 3), RENDERING)
    expect(written()[1]).toBeNull()
    answer(2, wrote === undefined ? readOf(2) : readOf(2, [CHANGE]))
    show(template("r-1", 3), rendered(2))
    if (wrote !== undefined) {
      show(template("r-1", 3))
      show(generating("r-2"))
      wait(30)
      show(template("r-2", wrote), RENDERING)
      answer(3, readOf(3))
      show(template("r-2", wrote), rendered(3))
    }
    wait(2_000)
    expect(written()).toEqual([
      `Wrote ${wrote === undefined ? "3 files" : "1 file"}Changed files`,
      role,
    ])
  })

  it("opens the log of a pressed run, and leaves it closed for a run by itself", () => {
    const { show } = page({
      first: template("r-1", 0, { status: { _tag: "Idle" }, actions: ["run", "setValues"] }),
      block: {},
    })
    const toggle = () => partIn(frame(), "block-logs")!.querySelector("button")!
    const opened = () => toggle().getAttribute("aria-expanded")
    show(task({ ...RUNNING, labels: GENERATE, log: logWith("r-2", "pressed line") }))
    expect(opened()).toBe("true")
    show(template("r-2", 1, { log: logWith("r-2", "pressed line") }), RENDERING)
    fireEvent.click(toggle())
    expect(opened()).toBe("false")
    show(template("r-2", 1, { log: logWith("r-2", "pressed line") }), rendered(1))
    wait(1_000)
    show(generating("r-3"))
    wait(30)
    show(template("r-3", 1, { log: logWith("r-3", "typed line") }), RENDERING)
    wait(1_500)
    expect(opened()).toBe("false")
    fireEvent.click(toggle())
    expect(text()).toContain("typed line")
    expect(text()).not.toContain("pressed line")
  })

  it('sends the version in view from Accept all, and never offers it while "Checking…" shows', () => {
    const { show, answer, open, sent, drawings } = page({
      read: readOf(1, [CHANGE], WAITS),
    })
    open()
    fireEvent.click(button("Accept all")!)
    show(template("r-1", 3), RENDERING)
    expect(text()).toContain("Checking what the template would change")
    expect(button("Accept all")).toBeNull()
    answer(2, readOf(2, [CHANGE], WAITS))
    show(template("r-1", 3), rendered(2))
    fireEvent.click(button("Accept all")!)
    expect(sent).toEqual([
      { _tag: "RunBlock", nextFilesVersion: version(1) },
      { _tag: "RunBlock", nextFilesVersion: version(2) },
    ])
    expect(
      drawings.filter((one) => one.includes("Checking") && one.includes("Accept all")),
    ).toEqual([])
  })
})
