import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from "bun:test"
import { Effect, Schema } from "effect"
import { StrictMode } from "react"
import type { ViewRequest } from "@runbooks/blocks/viewMap"
import {
  BlockView,
  DocumentView,
  NextFiles,
  NextFilesVersion,
  type ShownView,
} from "@runbooks/core/protocol"
import { FollowingContext } from "./following.ts"
import { makeLiveStore } from "./live.ts"
import type { NextFilesShown, NextFilesStore } from "./nextFiles.ts"
import { fakeFollowing } from "./test-utils/fakeFollowing.ts"
import { partIn, partsIn, stateOf } from "./test-utils/parts.ts"
import { installDom } from "./testDom.ts"
import { withCanRun } from "./test-utils/canRun.ts"
import { seenAs } from "./test-utils/seenAs.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, renderHook, screen } =
  await import("@testing-library/react")
const { RunbookMarkdown: Markdown } = await import("./runbookMarkdown.tsx")
const { useSteadyShown, useStopTiming } = await import("./runTiming.ts")
const { followStepFocus } = await import("./stepFocus.ts")

beforeEach(() => jest.useFakeTimers())
afterEach(() => {
  cleanup()
  jest.useRealTimers()
})

const viewOf = (kind: string, fields: Record<string, unknown>) =>
  Schema.decodeUnknownSync(BlockView)(
    withCanRun({
      block: "deploy",
      tag: "Example",
      class: kind,
      status: { _tag: "Idle" },
      actions: ["run"],
      outputs: {},
      ...fields,
    }),
  )
const task = (fields: Record<string, unknown> = {}) => viewOf("task", fields)

const RUNNING = { status: { _tag: "Running" }, actions: ["cancel"] }
const DONE = { status: { _tag: "Done", outcome: "success" }, actions: ["run", "reset"] }
const idle = task()
const running = task(RUNNING)
const done = task(DONE)
const checking = task({ actions: ["cancel"], checkingSignIns: ["azure"] })
const asked = task({
  question: {
    subject: "the pick",
    heading: "Pick one",
    message: "Each does its own thing.",
    choices: [{ key: "a", label: "A", does: "It does A." }],
    origin: "person",
  },
})
const approval = task({
  approval: { approval: "1b9d6bcd-bbfd-7b2d-9b5d-ab8dfbbd4bed", block: "deploy", action: "run" },
})

const wait = (millis: number) =>
  act(() => {
    jest.advanceTimersByTime(millis)
  })

interface Given {
  readonly view: BlockView | undefined
  readonly rowDrawn?: boolean
  readonly instructionMode?: boolean
  readonly shown?: ShownView
}

const stopping = (first: Given) => {
  const hook = renderHook(({ view, rowDrawn = true }: Given) => useStopTiming(view, rowDrawn), {
    initialProps: first,
    wrapper: StrictMode,
  })
  return {
    now: () => hook.result.current,
    stop: () => hook.result.current.stop,
    show: (view: BlockView | undefined, rowDrawn = true) => hook.rerender({ view, rowDrawn }),
    focus: () => act(() => hook.result.current.onFocus()),
    unmount: hook.unmount,
  }
}

const steadying = (first: BlockView) => {
  const hook = renderHook(
    ({ view, shown, instructionMode = false }: Given) =>
      useSteadyShown(view, shown, instructionMode),
    { initialProps: { view: first } as Given, wrapper: StrictMode },
  )
  return {
    view: () => hook.result.current.view,
    nextFiles: () => hook.result.current.nextFiles,
    status: () => {
      const view = hook.result.current.view
      return view !== undefined && "status" in view ? view.status._tag : undefined
    },
    show: (view: BlockView, instructionMode = false, shown?: ShownView) =>
      hook.rerender({ view, instructionMode, ...(shown === undefined ? {} : { shown }) }),
  }
}

describe("when Stop is in the row", () => {
  it("brings Stop into view 500 ms after a run began", () => {
    const row = stopping({ view: idle })
    row.show(running)
    wait(499)
    expect(row.stop()).toBe("unseen")
    wait(1)
    expect(row.stop()).toBe("shown")
  })

  it("brings Stop into view at once for a run by itself, from none, the gap and once cleared", () => {
    const byItself = task({ ...RUNNING, byItself: true })
    const row = stopping({ view: idle })
    row.show(byItself)
    expect(row.stop()).toBe("shown")
    wait(100)
    row.show(done)
    wait(299)
    expect(row.stop()).toBe("ended")
    wait(1)
    expect(row.stop()).toBe("none")
    row.show(byItself)
    expect(row.stop()).toBe("shown")
    wait(400)
    row.show(done)
    wait(1_000)
    expect(row.now().resets).toBe(true)
    row.show(byItself)
    expect(row.stop()).toBe("shown")
  })

  it("counts once over a sign-in's check and its run", () => {
    const row = stopping({ view: idle })
    row.show(checking)
    wait(300)
    row.show(running)
    wait(199)
    expect(row.stop()).toBe("unseen")
    wait(1)
    expect(row.stop()).toBe("shown")
  })

  it("shows it at once on focus, when first drawn while it runs, and when its view comes late", () => {
    expect(stopping({ view: running }).stop()).toBe("shown")
    const late = stopping({ view: undefined })
    late.show(running)
    expect(late.stop()).toBe("shown")
    const row = stopping({ view: idle })
    row.show(running)
    wait(100)
    row.focus()
    expect(row.stop()).toBe("shown")
    wait(100)
    row.show(done)
    expect(row.stop()).toBe("ended")
    wait(299)
    expect(row.stop()).toBe("ended")
    wait(1)
    expect(row.stop()).toBe("none")
  })

  it("keeps it 400 ms, then waits a second for Reset", () => {
    const row = stopping({ view: idle })
    row.show(running)
    wait(500)
    wait(200)
    row.show(done)
    wait(199)
    expect(row.stop()).toBe("ended")
    wait(1)
    expect(row.stop()).toBe("none")
    expect(row.now().resets).toBe(false)
    wait(999)
    expect(row.now().resets).toBe(false)
    wait(1)
    expect(row.now()).toMatchObject({ resets: true, fades: true })
  })

  it("gives Reset back at once when Stop never showed", () => {
    const row = stopping({ view: idle })
    row.show(running)
    wait(499)
    row.show(done)
    expect(row.now()).toMatchObject({ stop: "none", resets: true, fades: false })
  })

  it("takes a new run in the 400 ms and in the second", () => {
    const row = stopping({ view: idle })
    row.show(running)
    wait(500)
    wait(200)
    row.show(done)
    wait(100)
    row.show(running)
    expect(row.stop()).toBe("shown")
    wait(100)
    row.show(done)
    wait(200)
    row.show(running)
    expect(row.now()).toMatchObject({ stop: "unseen", resets: false })
    wait(2_000)
    expect(row.now()).toMatchObject({ stop: "shown", resets: false })
  })

  it("goes at once for a question and a folded step", () => {
    for (const [view, rowDrawn] of [
      [asked, false],
      [done, false],
    ] as const) {
      const row = stopping({ view: idle })
      row.show(running)
      wait(500)
      wait(100)
      row.show(view, rowDrawn)
      expect(row.now()).toMatchObject({ stop: "none", resets: false })
      wait(999)
      expect(row.now().resets).toBe(false)
      wait(1)
      expect(row.now().resets).toBe(true)
      row.unmount()
    }
  })

  it("keeps its rules in every order", () => {
    const STEPS = ["run", "end", "ask", 250, 600] as const
    const LENGTH = 4
    const broken: string[] = []
    for (let order = 0; order < STEPS.length ** LENGTH; order++) {
      const steps = Array.from(
        { length: LENGTH },
        (_, at) => STEPS[Math.floor(order / STEPS.length ** at) % STEPS.length]!,
      )
      const row = stopping({ view: idle })
      let now = 0
      let underWay = false
      let isAsked = false
      let inViewSince: number | undefined
      let lastInView: number | undefined
      const look = () => {
        const { stop, resets } = row.now()
        const inView = stop === "shown" || stop === "ended"
        const fail = (rule: string) => broken.push(`${steps.join(",")} at ${now}: ${rule}`)
        if (underWay && resets) fail("Reset during a run")
        if (underWay && stop === "ended") fail("an ended Stop during a run")
        if (!inView && inViewSince !== undefined && !isAsked && now - inViewSince < 400)
          fail("Stop left early")
        if (resets && lastInView !== undefined && now - lastInView < 1_000) fail("Reset too soon")
        inViewSince = inView ? (inViewSince ?? now) : undefined
        if (inView) lastInView = now
      }
      const pass = (millis: number) => {
        for (let passed = 0; passed < millis; passed += 50) {
          wait(50)
          now += 50
          look()
        }
      }
      for (const step of steps) {
        if (typeof step === "number") {
          pass(step)
          continue
        }
        underWay = step === "run"
        isAsked = step === "ask"
        row.show(step === "run" ? running : step === "end" ? done : asked, !isAsked)
        look()
      }
      pass(1_500)
      row.unmount()
    }
    expect(broken.slice(0, 5)).toEqual([])
  }, 20_000)
})

const LOG = (total: number) => ({
  run: "1b9d6bcd-bbfd-7b2d-9b5d-ab8dfbbd4bed",
  offset: 0,
  total,
  lines: [],
})
const PLAN = (add: number) => ({
  summary: {
    units: [],
    totals: { add, change: 0, destroy: 0, replace: 0, import: 0, forget: 0, move: 0 },
  },
})
const OF_A_RUN = (name: string, add: number) => ({
  outputs: { name: { _tag: "Shown", value: name } },
  files: [{ path: `/work/${name}`, change: "created" }],
  findings: { name },
  plan: PLAN(add),
})

const GIVEN = {
  outputs: { name: { _tag: "Shown", value: "new" } },
  files: [{ path: "/work/new", change: "created" }],
  findings: { name: "new" },
}
const givenIn = (view: BlockView | undefined) =>
  view?.class === "task"
    ? { outputs: view.outputs, files: view.files, findings: view.findings }
    : undefined
const NOTHING_GIVEN = { outputs: {}, files: undefined, findings: undefined }

describe("the running look", () => {
  it.each([
    ["has ended", "Done", task({ ...DONE, ...GIVEN })],
    ["still runs", "Running", undefined],
  ])("draws what a run gives 400 ms after its start, when it %s", (_, status, end) => {
    const gave = task({ ...RUNNING, ...GIVEN })
    const look = steadying(idle)
    look.show(running)
    wait(100)
    look.show(gave)
    wait(20)
    if (end !== undefined) look.show(end)
    wait(279)
    expect<unknown>(givenIn(look.view())).toEqual(NOTHING_GIVEN)
    wait(1)
    expect<unknown>(givenIn(look.view())).toEqual(givenIn(gave))
    expect<unknown>(look.status()).toBe(status)
  })

  it("holds the view a run began with for 400 ms", () => {
    const first = task({ ...RUNNING, ...OF_A_RUN("old", 1), sequence: 1, log: LOG(1) })
    const next = task({
      ...DONE,
      ...OF_A_RUN("new", 2),
      sequence: 2,
      log: LOG(2),
      notices: [{ heading: "Note", message: "Read it." }],
    })
    const look = steadying(idle)
    look.show(first)
    wait(100)
    look.show(next)
    wait(299)
    expect<unknown>(look.view()).toEqual({
      ...next,
      ...OF_A_RUN("old", 1),
      status: { _tag: "Running" },
      canRun: { _tag: "Running" },
    })
    wait(1)
    expect(look.view()).toBe(next)
  })

  it("gives the next files of an ended run once its hold is over", () => {
    const shown: ShownView = { index: 0, nextFiles: { _tag: "Rendering" } }
    const look = steadying(idle)
    look.show(running)
    wait(100)
    look.show(done, false, shown)
    wait(299)
    expect(look.status()).toBe("Running")
    expect(look.nextFiles()).toBeUndefined()
    wait(1)
    expect(look.nextFiles()).toEqual({ _tag: "Rendering" })
  })

  it("starts anew for a second run in the hold", () => {
    const look = steadying(idle)
    look.show(running)
    wait(100)
    look.show(done)
    wait(100)
    look.show(task(RUNNING))
    wait(50)
    look.show(done)
    wait(349)
    expect(look.status()).toBe("Running")
    wait(1)
    expect(look.status()).toBe("Done")
  })

  it("holds a run by itself for 400 ms, as a run by itself", () => {
    const look = steadying(idle)
    look.show(task({ ...RUNNING, byItself: true }))
    wait(100)
    look.show(done)
    wait(299)
    expect(look.view()).toMatchObject({ status: { _tag: "Running" }, byItself: true })
    wait(1)
    expect(look.view()).toBe(done)
  })

  it.each([
    ["a question", running, asked, false],
    ["an approval", running, approval, false],
    ["instruction mode", running, done, true],
    ["a form", viewOf("form", RUNNING), viewOf("form", DONE), false],
    ["a sign-in", viewOf("credential", RUNNING), viewOf("credential", DONE), false],
  ])("holds nothing for %s", (_, before, after, instructionMode) => {
    const look = steadying(before)
    wait(100)
    look.show(after, instructionMode)
    expect(look.view()).toBe(after)
  })
})

const HASH = `sha256:${"0".repeat(64)}`

const documentOf = (more: Record<string, unknown>) =>
  Schema.decodeUnknownSync(DocumentView)({
    hash: HASH,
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

const VERSION = Schema.decodeSync(NextFilesVersion)("1".repeat(32))
const NONE_WRITTEN: NextFilesShown = {
  _tag: "Read",
  next: Schema.decodeUnknownSync(NextFiles)({
    version: VERSION,
    folder: "/work/generated",
    files: [],
    total: 0,
  }),
}
const storeOf = (shown: NextFilesShown | undefined): NextFilesStore => ({
  get: () => shown,
  subscribe: () => () => {},
  open: () => () => {},
})
const RENDERED: ShownView = { index: 0, nextFiles: { _tag: "Rendered", version: VERSION } }

const frame = () => {
  const found = document.getElementById("runbook-block-deploy")
  if (found === null) throw new Error("The page drew no frame for deploy.")
  return found
}
const buttons = () =>
  partsIn(frame(), "block-actions").flatMap((actions) => [...actions.querySelectorAll("button")])
const row = () =>
  buttons().map((button) => `${button.textContent} ${button.dataset["stop"] ?? stateOf(button)}`)
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", seenAs(name))

interface Page {
  readonly block?: Record<string, unknown>
  readonly files?: NextFilesShown
}

const page = (first: BlockView, { block = {}, files }: Page = {}) => {
  const live = makeLiveStore()
  const sent: ViewRequest[] = []
  const show = (view: BlockView, shown?: ShownView) =>
    act(() => {
      live.set({
        blocks: new Map([[view.block, view]]),
        shown: new Map(shown === undefined ? [] : [[0, shown]]),
      })
    })
  show(first)
  const following = fakeFollowing({
    live,
    nextFiles: storeOf(files),
    act: (_block, request) =>
      Effect.sync(() => {
        sent.push(request)
        return undefined
      }),
  })
  render(
    <FollowingContext value={following}>
      <Markdown document={documentOf(block)} runbook="/work/runbook.mdx" session="s-1" />
    </FollowingContext>,
  )
  return { show, sent }
}

const labelled = (labels: Record<string, string>, more: Record<string, unknown> = {}) => ({
  idle: task({ labels, ...more }),
  running: task({ labels, ...more, ...RUNNING }),
  done: (fields: Record<string, unknown> = {}) => task({ labels, ...more, ...DONE, ...fields }),
})
const COMMAND = { run: "Run", running: "Running", reset: "Reset" }
const GENERATE = { run: "Generate", running: "Generating", again: "Update", done: "Up to date" }
const CHECK = { run: "Check the tools", running: "Checking the tools", again: "Check again" }
const CLONE = { run: "Clone", running: "Cloning", reset: "Clone again" }
const CREATE = { run: "Create Pull Request", running: "Creating Pull Request" }
const FOLDS_FORM = { folds: ["form"] }
const FOUND = { findings: { path: "/work/repo" } }

/** As a browser does: each keydown nobody prevents clicks what has the focus. */
const enter = (repeat: boolean) => {
  const on = document.activeElement ?? document.body
  if (fireEvent.keyDown(on, { key: "Enter", repeat })) fireEvent.click(on)
}

type Moment = readonly [at: number, row: ReadonlyArray<string>]

const unseen = (run: string) => [`${run} off`, "Stop unseen"]
const shownAt500 = (run: string): Moment => [500, [`${run} off`, "Stop shown"]]

const offered = (run: string, ran: ReadonlyArray<string>) => ({
  100: [
    [100, [`${run} off`]],
    [400, ran],
  ] as ReadonlyArray<Moment>,
  450: [[450, ran]] as ReadonlyArray<Moment>,
})

const scriptRows = {
  ...offered("Run", ["Run on", "Reset on"]),
  700: [
    shownAt500("Run"),
    [700, ["Run on", "Stop ended"]],
    [900, ["Run on"]],
    [1900, ["Run on", "Reset on"]],
  ] as ReadonlyArray<Moment>,
  5000: [
    shownAt500("Run"),
    [5000, ["Run on"]],
    [6000, ["Run on", "Reset on"]],
  ] as ReadonlyArray<Moment>,
}

const cloneRows = {
  ...offered("Clone", ["Clone again on"]),
  700: [
    shownAt500("Clone"),
    [700, ["Clone off", "Stop ended"]],
    [900, ["Clone off"]],
    [1900, ["Clone again on"]],
  ] as ReadonlyArray<Moment>,
  5000: [
    shownAt500("Clone"),
    [5000, ["Clone off"]],
    [6000, ["Clone again on"]],
  ] as ReadonlyArray<Moment>,
}

const noneAfter = (run: string) => ({
  ...offered(run, []),
  700: [shownAt500(run), [700, [`${run} off`, "Stop ended"]], [900, []]] as ReadonlyArray<Moment>,
  5000: [shownAt500(run), [5000, []]] as ReadonlyArray<Moment>,
})

const BLOCKS = {
  script: { run: "Run", rows: scriptRows, views: labelled(COMMAND), done: {}, given: {} },
  clone: {
    run: "Clone",
    rows: cloneRows,
    views: labelled(CLONE, { fields: [] }),
    done: FOUND,
    given: { block: FOLDS_FORM },
  },
  generate: {
    run: "Generate",
    rows: noneAfter("Generate"),
    views: labelled(GENERATE),
    done: {},
    given: { files: NONE_WRITTEN },
    shown: RENDERED,
  },
  create: {
    run: "Create Pull Request",
    rows: noneAfter("Create Pull Request"),
    views: labelled(CREATE, { fields: [] }),
    done: FOUND,
    given: { block: FOLDS_FORM },
  },
}

const LENGTHS = [100, 450, 700, 5000] as const

describe("the row of a step's buttons over a run", () => {
  it.each(
    (Object.keys(BLOCKS) as Array<keyof typeof BLOCKS>).flatMap((name) =>
      LENGTHS.map((length) => [name, length] as const),
    ),
  )("shows the row of a %s run of %d ms", (name, length) => {
    const block = BLOCKS[name]
    const { show } = page(block.views.idle, block.given)
    show(block.views.running)
    let now = 0
    let before = unseen(block.run)
    expect(row()).toEqual(before)
    const passTo = (at: number) => {
      wait(at - now)
      now = at
      if (at === length)
        show(block.views.done(block.done), "shown" in block ? block.shown : undefined)
    }
    for (const [at, then] of block.rows[length]) {
      passTo(at - 1)
      expect<unknown>([at - 1, row()]).toEqual([at - 1, before])
      passTo(at)
      expect<unknown>([at, row()]).toEqual([at, then])
      before = [...then]
    }
    wait(5_000)
    expect(row()).toEqual(before)
  })

  it("keeps the words of the run button until Stop has gone", () => {
    const check = labelled(CHECK)
    const { show } = page(check.idle)
    show(check.running)
    wait(500)
    wait(200)
    show(check.done())
    expect(row()).toEqual(["Check the tools on", "Stop ended"])
    wait(199)
    expect(row()).toEqual(["Check the tools on", "Stop ended"])
    wait(1)
    expect(row()).toEqual(["Check again on"])
  })

  it.each([
    [
      "a script",
      labelled(COMMAND),
      {},
      {},
      undefined,
      ["Run on", "Run off", "Run off", "Run on", "Run on"],
    ],
    [
      "a check",
      labelled(CHECK),
      {},
      {},
      undefined,
      [
        "Check the tools on",
        "Check the tools off",
        "Check the tools off",
        "Check the tools on",
        "Check again on",
      ],
    ],
    [
      "a clone",
      labelled(CLONE, { fields: [] }),
      { block: FOLDS_FORM },
      FOUND,
      undefined,
      ["Clone on", "Clone off", "Clone off", "Clone off", "Clone off"],
    ],
    [
      "a Template whose files are read",
      labelled(GENERATE),
      { files: { _tag: "Reading" } as const },
      {},
      RENDERED,
      ["Generate on", "Generate off", "Generate off", "Generate off", "Update off"],
    ],
  ])("keeps one run button for %s, with the focus on it", (_, views, given, found, shown, seen) => {
    const { show } = page(views.idle, given)
    const run = buttons()[0]!
    act(() => run.focus())
    const looks: string[] = []
    const look = () => {
      expect(buttons()[0]).toBe(run)
      expect(document.activeElement).toBe(run)
      looks.push(`${run.textContent} ${stateOf(run)}`)
    }
    look()
    show(views.running)
    look()
    wait(500)
    look()
    wait(200)
    show(views.done(found), shown)
    look()
    wait(200)
    look()
    expect(looks).toEqual(seen)
  })

  it("runs a script of 50 ms once while Enter is held for three seconds", () => {
    const command = labelled(COMMAND)
    const { show, sent } = page(command.idle)
    act(() => button("Run").focus())
    enter(false)
    show(command.running)
    wait(50)
    show(command.done())
    for (let turn = 0; turn < 30; turn++) {
      wait(100)
      enter(true)
    }
    expect(sent).toEqual([{ _tag: "RunBlock" }])
    enter(false)
    expect(sent).toHaveLength(2)
  })

  it("starts no clone from the Enter that pressed Clone again", () => {
    const clone = labelled(CLONE, { fields: [] })
    const { show, sent } = page(clone.done(FOUND), { block: FOLDS_FORM })
    act(() => button("Clone again").focus())
    enter(false)
    show(clone.idle)
    act(() => button("Clone").focus())
    enter(true)
    expect(sent).toEqual([{ _tag: "ResetBlock" }])
  })

  it("shows Stop alone for a run from a folded form", () => {
    const push = labelled(CREATE, { fields: [] })
    const { show } = page(push.done(FOUND), { block: FOLDS_FORM })
    show(push.running)
    expect(row()).toEqual(["Stop unseen"])
  })

  it("draws what a Template wrote only with its result", () => {
    const template = labelled(GENERATE)
    const { show } = page(template.idle, { files: { _tag: "Reading" } })
    const files = [{ path: "/work/generated/main.tf", change: "created" }]
    const written = () =>
      /Wrote|Checking what the template would change/.test(frame().textContent ?? "")
    show(template.running)
    wait(40)
    show(task({ labels: GENERATE, ...RUNNING, files }))
    expect(written()).toBe(false)
    wait(60)
    show(template.done({ files }), RENDERED)
    wait(299)
    expect(written()).toBe(false)
    wait(1)
    expect(written()).toBe(true)
  })
})

describe("Stop in the page", () => {
  const command = labelled(COMMAND)
  const started = () => {
    const drawn = page(command.idle)
    drawn.show(command.running)
    return drawn
  }

  it("sends nothing from an ended Stop, which keeps the focus until the row takes it", async () => {
    const { show, sent } = started()
    const unfollow = followStepFocus(document)
    wait(500)
    const stop = button("Stop")
    act(() => stop.focus())
    wait(200)
    show(command.done())
    expect([stop.getAttribute("aria-disabled"), stop.disabled]).toEqual(["true", false])
    fireEvent.click(stop)
    expect(sent).toEqual([])
    expect(document.activeElement).toBe(stop)
    wait(200)
    await act(async () => {})
    const buttonRow = screen.getByRole("group", { name: "deploy" })
    expect(document.activeElement).toBe(buttonRow)
    wait(1_000)
    expect(stateOf(button("Reset"))).toBe("on")
    expect(document.activeElement).toBe(buttonRow)
    unfollow()
  })

  it("sends a press on an unseen Stop", () => {
    const { sent } = started()
    expect(row()).toEqual(["Run off", "Stop unseen"])
    fireEvent.click(button("Stop"))
    expect(sent).toEqual([{ _tag: "CancelBlock" }])
  })

  it("draws each state of Stop, and a Reset that came late, by its look", () => {
    const { show } = page(command.done())
    const looks = (name: string) => button(name).className.split(" ")
    expect(looks("Reset")).not.toContain("starting:opacity-0")
    show(command.running)
    expect(looks("Stop")).toEqual(
      expect.arrayContaining(["pointer-events-none", "opacity-0", "motion-reduce:transition-none"]),
    )
    wait(500)
    expect(looks("Stop")).toContain("text-destructive")
    expect(looks("Stop")).not.toContain("opacity-0")
    expect(looks("Stop")).not.toContain("pointer-events-none")
    wait(200)
    show(command.done())
    expect(looks("Stop")).not.toContain("opacity-0")
    expect(looks("Stop")).not.toContain("text-destructive")
    expect(looks("Stop")).toContain("motion-reduce:transition-none")
    wait(200)
    wait(1_000)
    expect(looks("Reset")).toEqual(
      expect.arrayContaining(["starting:opacity-0", "motion-reduce:transition-none"]),
    )
  })

  it("holds the look, the line, the outputs and the folding, not the status", () => {
    const { show } = page(command.idle, { block: { autoCollapse: true, icon: "flag" } })
    show(task({ labels: COMMAND, ...RUNNING, log: LOG(0) }))
    wait(100)
    show(command.done({ log: LOG(0), outputs: OF_A_RUN("new", 0).outputs }))
    const sign = (within: Element | null) => within?.querySelector("svg")?.getAttribute("class")
    const held = () => ({
      look: frame().dataset["look"],
      sign: sign(frame().querySelector("header")),
      line: partIn(frame(), "block-status")?.textContent,
      lineSign: sign(partIn(frame(), "block-result")),
      outputs: frame().querySelector('[aria-label="Outputs"]') !== null,
      folded: frame().dataset["folded"],
    })
    const status = () => [frame().dataset["status"], frame().dataset["outcome"]]
    expect(status()).toEqual(["Done", "success"])
    expect(frame().textContent).toContain("No logs yet.")
    expect(frame().textContent).not.toContain("Running...")
    wait(299)
    const before = held()
    expect(before).toMatchObject({
      look: "running",
      line: "Running…",
      outputs: false,
      folded: "false",
    })
    wait(1)
    const after = held()
    expect(after).toMatchObject({ look: "done", line: "Done", folded: "true" })
    expect(after.sign).not.toBe(before.sign)
    expect(after.lineSign).not.toBe(before.lineSign)
    fireEvent.click(button("Show"))
    expect(held().outputs).toBe(true)
  })
})
