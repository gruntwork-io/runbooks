import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from "bun:test"
import { Schema } from "effect"
import type { ReactNode } from "react"
import type { View } from "@runbooks/blocks/viewMap"
import {
  BlockView,
  DocumentView,
  NextFiles,
  NextFilesVersion,
  SessionSummary,
  type ShownView,
} from "@runbooks/core/protocol"
import { FollowingContext } from "./following.ts"
import { makeLiveStore } from "./live.ts"
import type { NextFilesShown } from "./nextFiles.ts"
import { withCanRun } from "./test-utils/canRun.ts"
import { fakeFollowing } from "./test-utils/fakeFollowing.ts"
import { installDom } from "./testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { Runbook } = await import("./runbook.tsx")
const { ViewsContext } = await import("./frame.tsx")
const { followStepFocus } = await import("./stepFocus.ts")

beforeEach(() => {
  jest.useFakeTimers()
  // jsdom has no checkVisibility: this answers as Chromium does for `hidden`.
  Element.prototype.checkVisibility = function (this: Element) {
    return this.closest("[hidden]") === null
  }
})
afterEach(() => {
  cleanup()
  jest.useRealTimers()
  Reflect.deleteProperty(Element.prototype, "checkVisibility")
})

type Fields = Readonly<Record<string, unknown>>
type Own = View<Schema.Json, Schema.Json, Schema.Json>

const SPAN = { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } }
const HASH = `sha256:${"0".repeat(64)}`
const RUN = "1b9d6bcd-bbfd-7b2d-9b5d-ab8dfbbd4bed"
const LABELS = { run: "Run", running: "Running", again: "Run", reset: "Reset" }
const SUCCESS = { _tag: "Done", outcome: "success" }
const IDLE = { status: { _tag: "Idle" }, actions: ["run"] }
const RUNNING = { status: { _tag: "Running" }, actions: ["cancel"] }
const DONE = { status: SUCCESS, actions: ["run", "reset"] }
const ASKED = {
  ...IDLE,
  question: {
    subject: "the pick",
    heading: "Pick one",
    message: "Each does its own thing.",
    choices: [{ key: "a", label: "Use it", does: "It does A." }],
    origin: "person",
  },
}
const CHANGED = {
  _tag: "Changed",
  path: "deploy.sh",
  change: "modified",
  hunks: [{ heldLine: 1, diskLine: 1, lines: [{ kind: "addition", text: "echo hi" }] }],
}
const VERSION = "0".repeat(32)
const CHANGE = {
  path: "main.tf",
  change: "modified",
  additions: 1,
  deletions: 1,
  diff: { _tag: "Lines", lines: [{ kind: "addition", text: "env" }] },
}
const readOf = (files: ReadonlyArray<unknown>): NextFilesShown => ({
  _tag: "Read",
  next: Schema.decodeUnknownSync(NextFiles)({
    version: VERSION,
    folder: "/work/generated",
    files,
    total: files.length,
    ...(files.length === 0 ? {} : { waits: "autoAcceptOff" }),
  }),
})
const RENDERED = {
  _tag: "Rendered",
  version: Schema.decodeSync(NextFilesVersion)(VERSION),
} as const

const viewOf = (block: string, kind: string, fields: Fields) =>
  Schema.decodeUnknownSync(BlockView)(
    withCanRun({ block, tag: "Example", class: kind, outputs: {}, labels: LABELS, ...fields }),
  )

const session = Schema.decodeUnknownSync(SessionSummary)({
  session: "00000000-0000-7000-8000-000000000001",
  name: "brave-badger",
  path: "/work/runbook.mdx",
  blocks: 2,
  openedBy: "person",
})

const documentOf = (kind: string, more: Fields) =>
  Schema.decodeUnknownSync(DocumentView)({
    hash: HASH,
    tree: {
      type: "root",
      children: [0, 1].map((index) => ({ type: "block", index, children: [] })),
    },
    blocks: ["deploy", "aws"].map((id, index) => ({
      _tag: "Configured",
      index,
      id,
      tag: "Example",
      block: "Example",
      class: index === 0 ? kind : "task",
      props: {},
      span: SPAN,
      step: true,
      effects: kind === "form" && index === 0 ? [] : ["process"],
      ...(index === 0 ? { title: "Deploy it", ...more } : {}),
    })),
    warnings: [],
  })

interface Given {
  readonly kind?: string
  readonly block?: Fields
  readonly view?: () => ReactNode
  readonly read?: NextFilesShown
  readonly instructionMode?: boolean
}

interface Drawn {
  readonly deploy: Fields
  readonly aws?: Fields
  readonly shown?: Omit<ShownView, "index">
}

const settled = () => act(async () => {})
const wait = (millis: number) => act(async () => void jest.advanceTimersByTime(millis))

async function opened(
  first: Drawn,
  { kind = "task", block = {}, view, read, instructionMode = false }: Given = {},
) {
  const live = makeLiveStore()
  const show = ({ deploy, aws = IDLE, shown }: Drawn) =>
    act(async () => {
      live.set({
        instructionMode,
        blocks: new Map([
          ["deploy", viewOf("deploy", kind, deploy)],
          ["aws", viewOf("aws", "task", aws)],
        ]),
        ...(shown === undefined ? {} : { shown: new Map([[0, { index: 0, ...shown }]]) }),
      })
    })
  live.set({ blocks: new Map() })
  const Example: Own = () => view?.() ?? null
  const following = fakeFollowing({
    live,
    nextFiles: {
      get: () => read ?? { _tag: "Reading" },
      subscribe: () => () => {},
      open: () => () => {},
    },
  })
  render(
    <FollowingContext value={following}>
      <ViewsContext value={view === undefined ? {} : { Example }}>
        <Runbook session={session} document={documentOf(kind, block)} />
      </ViewsContext>
      <button type="button">Outside</button>
    </FollowingContext>,
  )
  await show(first)
  return show
}

const step = () => document.getElementById("runbook-block-deploy")
const seenOn = (each: Element) => {
  const label = each.getAttribute("aria-label")
  const word = each.textContent
  return word !== "" && label?.startsWith(`${word}: `) ? word : (label ?? word)
}
const inStep = (name: string) =>
  [...(step()?.querySelectorAll<HTMLElement>("button, a, input") ?? [])].find(
    (each) => seenOn(each) === name,
  )
const focusOn = (name: string) => {
  const control = inStep(name)
  if (control === undefined) throw new Error(`The step has no ${name}.`)
  control.focus()
  expect(document.activeElement).toBe(control)
  return control
}

function focused(): string {
  const active = document.activeElement
  if (active === null || active === document.body) return "the page"
  if (active === step()) return "the step"
  if (active.getAttribute("role") === "group")
    return `the row "${active.getAttribute("aria-label")}"`
  if (active.getAttribute("data-testid") === "block-status")
    return `the line "${active.textContent}"`
  return seenOn(active) ?? ""
}

const ROW = 'the row "Deploy it"'
const FORM = {
  status: { _tag: "NeedsInput", fields: [] },
  actions: ["run", "setValues"],
  fields: [],
}
const CLONE = { ...LABELS, reset: "Clone again" }
const GENERATE = { run: "Generate", running: "Generating", again: "Update", done: "Up to date" }

interface Loss {
  readonly when: string
  readonly on: string
  readonly from: Drawn
  readonly next: Drawn
  readonly to: string
  readonly given?: Given
}

const LOSSES: ReadonlyArray<Loss> = [
  {
    when: "the run button goes at the result, as in a clone",
    on: "Run",
    from: { deploy: { ...IDLE, fields: [], labels: CLONE } },
    next: { deploy: { ...DONE, fields: [], labels: CLONE } },
    to: 'the line "Done"',
  },
  {
    when: "the run button goes once the written files are read, as in a template",
    on: "Run",
    from: { deploy: DONE, shown: { nextFiles: { _tag: "Rendering" } } },
    next: { deploy: DONE, shown: { nextFiles: RENDERED } },
    given: { read: readOf([]) },
    to: 'the line "Done"',
  },
  {
    when: "Accept all goes, and Stop alone isn't in view yet",
    on: "Accept all",
    from: { deploy: { ...DONE, fields: [], labels: GENERATE }, shown: { nextFiles: RENDERED } },
    next: {
      deploy: { ...RUNNING, fields: [], labels: GENERATE },
      shown: { nextFiles: { _tag: "Rendering" } },
    },
    given: { read: readOf([CHANGE]) },
    to: 'the line "Generating…"',
  },
  {
    when: "Reset goes",
    on: "Reset",
    from: { deploy: DONE },
    next: { deploy: IDLE },
    to: ROW,
  },
  {
    when: "Undo Submit goes",
    on: "Undo Submit",
    from: { deploy: { ...FORM, status: SUCCESS, actions: ["run", "reset"] } },
    next: { deploy: FORM },
    given: { kind: "form" },
    to: ROW,
  },
  {
    when: "a question is answered",
    on: "Use it",
    from: { deploy: ASKED },
    next: { deploy: RUNNING },
    to: ROW,
  },
  {
    when: "an agent's request is answered",
    on: "Deny",
    from: { deploy: { ...IDLE, approval: { approval: RUN, block: "deploy", action: "run" } } },
    next: { deploy: IDLE },
    to: ROW,
  },
  {
    when: "the step this one waits for ends",
    on: "Stop aws",
    from: {
      deploy: {
        status: { _tag: "Blocked", by: [{ _tag: "WaitingFor", block: "aws", capability: "run" }] },
        actions: [],
      },
      aws: RUNNING,
    },
    next: { deploy: IDLE, aws: DONE },
    to: ROW,
  },
  {
    when: "a changed script is loaded again",
    on: "Reload script",
    from: { deploy: { ...IDLE, filesOnDisk: { hash: HASH, files: [CHANGED] } } },
    next: { deploy: IDLE },
    to: ROW,
  },
  {
    when: "the step folds, and its run button with it",
    on: "Run",
    from: { deploy: IDLE },
    next: { deploy: DONE },
    given: { block: { autoCollapse: true } },
    to: "Show",
  },
  {
    when: "an agent's request goes in instruction mode, with no buttons and no line",
    on: "Deny",
    from: { deploy: { ...IDLE, approval: { approval: RUN, block: "deploy", action: "run" } } },
    next: { deploy: IDLE },
    given: { instructionMode: true },
    to: "the step",
  },
]

describe("where the focus goes when what had it in a step goes away", () => {
  it.each(LOSSES)("goes to $to when $when", async ({ on, from, next, to, given }) => {
    const show = await opened(from, given)
    const control = focusOn(on)
    await show(next)
    await wait(2_000)
    expect(control.isConnected).toBe(false)
    expect(focused()).toBe(to)
  })

  it("goes from Stop to the row, once it has gone by itself", async () => {
    const show = await opened({ deploy: RUNNING })
    focusOn("Stop")
    await show({ deploy: DONE })
    await wait(2_000)
    expect(focused()).toBe(ROW)
    expect(document.activeElement?.getAttribute("tabindex")).toBe("-1")
    screen.getByRole("button", { name: "Outside" }).focus()
    expect(document.querySelector('[role="group"][tabindex]')).toBeNull()
  })

  it("leaves the focus on Cancel as a person's question opens", async () => {
    const show = await opened({ deploy: IDLE })
    focusOn("Run")
    await show({ deploy: ASKED })
    expect(focused()).toBe("Cancel")
  })
})

interface Tool {
  readonly name: string
  readonly parts: ReadonlyArray<string>
}

/** Two groups between which a tool moves, as after a check. */
const groups = (first: ReadonlyArray<Tool>, second: ReadonlyArray<Tool>) =>
  [first, second].map((tools, at) => (
    <ul key={at}>
      {tools.map(({ name, parts }) => (
        <li key={name} id={`row-${name}`}>
          {parts.map((part) =>
            part.startsWith("#") ? (
              <a key={part} href={part}>
                Read more
              </a>
            ) : (
              <button key={part} type="button">
                {part}
              </button>
            ),
          )}
        </li>
      ))}
    </ul>
  ))

describe("a control that its block draws anew elsewhere", () => {
  const moved = async (
    on: (tool: HTMLElement) => HTMLElement | null,
    after: ReadonlyArray<string>,
  ) => {
    let drawn = groups(
      [
        { name: "git", parts: ["#git", "Copy path"] },
        { name: "tofu", parts: ["#a", "#b", "Copy path"] },
      ],
      [],
    )
    const show = await opened({ deploy: IDLE }, { view: () => drawn })
    const tool = document.getElementById("row-tofu")
    const control = tool && on(tool)
    control?.focus()
    expect(document.activeElement).toBe(control)
    drawn = groups(
      [{ name: "git", parts: ["#git", "Copy path"] }],
      [{ name: "tofu", parts: after }],
    )
    await show({ deploy: { ...IDLE, status: { _tag: "Idle" }, actions: ["run", "reset"] } })
    expect(control?.isConnected).toBe(false)
    return document.getElementById("row-tofu")
  }

  it("keeps the focus on its link, told by where it leads", async () => {
    const tool = await moved((row) => row.querySelector('a[href="#b"]'), ["#b", "Copy path"])
    expect(document.activeElement).toBe(tool?.querySelector('a[href="#b"]') ?? null)
  })

  it("keeps the focus on its button, told by its words", async () => {
    const tool = await moved((row) => row.querySelector("button"), ["Other", "Copy path"])
    expect(document.activeElement).toBe(tool?.querySelectorAll("button")[1] ?? null)
  })

  it("goes to the row of buttons where the control isn't drawn any more", async () => {
    await moved((row) => row.querySelector("button"), ["#a"])
    expect(focused()).toBe(ROW)
  })
})

const ACCOUNTS = {
  name: "accounts",
  type: "map",
  schema: { email: "string" },
  description: { type: "root", children: [] },
  required: false,
  sensitive: false,
  validations: [],
  reviewed: false,
  linkedDefault: false,
  unresolved: [],
}

describe("a control of a form's field", () => {
  it("hands the focus to what the field has in its place", async () => {
    const fields = [ACCOUNTS]
    await opened({ deploy: { ...FORM, fields } }, { kind: "form" })
    focusOn("Add")
    fireEvent.click(document.activeElement!)
    await settled()
    expect(document.activeElement?.id).toEndWith("-key")
    focusOn("Cancel")
    fireEvent.click(document.activeElement!)
    await settled()
    expect(focused()).toBe("Add")
  })
})

describe("what moves no focus", () => {
  const LOST = [{ deploy: DONE }, { deploy: IDLE }] as const

  it("leaves it outside the step", async () => {
    const [first, next] = LOST
    const show = await opened(first)
    focusOn("Reset")
    screen.getByRole("button", { name: "Outside" }).focus()
    await show(next)
    expect(focused()).toBe("Outside")
  })

  it("leaves it nowhere after a click on nothing", async () => {
    const [first, next] = LOST
    const show = await opened(first)
    const reset = focusOn("Reset")
    reset.blur()
    await settled()
    await show(next)
    expect(focused()).toBe("the page")
  })

  it("leaves a sign-in block its own way", async () => {
    let drawn: ReactNode = <button type="button">Pick</button>
    const show = await opened({ deploy: IDLE }, { kind: "credential", view: () => drawn })
    focusOn("Pick")
    drawn = null
    await show({ deploy: { ...IDLE, actions: [] } })
    expect(focused()).toBe("the page")
  })

  it("leaves it nowhere as the whole step is hidden", async () => {
    const show = await opened({ deploy: DONE })
    focusOn("Reset")
    await show({ deploy: { ...DONE, hidden: true }, shown: { hidden: true } })
    await settled()
    expect(step()?.hidden).toBe(true)
    // Chromium takes it to the page in its next frame, and jsdom leaves it.
    expect(focused()).toBe("Reset")
  })
})

describe("a control that is still there", () => {
  it("gets the focus back once it can be used again", async () => {
    let off = false
    const show = await opened(
      { deploy: IDLE },
      {
        view: () => (
          <button type="button" disabled={off}>
            Browse
          </button>
        ),
      },
    )
    const browse = focusOn("Browse")
    off = true
    await show({ deploy: { ...IDLE, actions: ["run", "reset"] } })
    // As Chromium does in the frame after it.
    browse.blur()
    await settled()
    expect(focused()).toBe("the page")
    off = false
    await show({ deploy: IDLE })
    expect(focused()).toBe("Browse")
  })

  it.each([
    ["clicked on plain text", () => fireEvent.pointerDown(document.body)],
    ["pressed a key", () => fireEvent.keyDown(document.body, { key: "a" })],
  ])("is left alone once the person has %s since it was disabled", async (_, does) => {
    let off = false
    const show = await opened(
      { deploy: IDLE },
      {
        view: () => (
          <button type="button" disabled={off}>
            Browse
          </button>
        ),
      },
    )
    const browse = focusOn("Browse")
    off = true
    await show({ deploy: { ...IDLE, actions: ["run", "reset"] } })
    browse.blur()
    await settled()
    does()
    off = false
    await show({ deploy: IDLE })
    expect(focused()).toBe("the page")
  })

  it("gets the focus back while the Enter that disabled it stays held", async () => {
    let off = false
    const show = await opened(
      { deploy: IDLE },
      {
        view: () => (
          <button type="button" disabled={off}>
            Browse
          </button>
        ),
      },
    )
    const browse = focusOn("Browse")
    fireEvent.keyDown(browse, { key: "Enter" })
    off = true
    await show({ deploy: { ...IDLE, actions: ["run", "reset"] } })
    browse.blur()
    await settled()
    fireEvent.keyDown(document.body, { key: "Enter", repeat: true })
    off = false
    await show({ deploy: IDLE })
    expect(focused()).toBe("Browse")
  })

  it("is passed on also where it was in the step before the page followed it", async () => {
    const page = document.body.appendChild(document.createElement("div"))
    page.innerHTML = `<section id="runbook-block-deploy" data-block-index="0" data-class="task">
      <button>Reset</button>
    </section>`
    const reset = screen.getByRole("button", { name: "Reset" })
    reset.focus()
    const unfollow = followStepFocus(document)
    reset.remove()
    await settled()
    expect(focused()).toBe("the step")
    unfollow()
    page.remove()
  })

  it("holds back an Enter that is still down when the focus goes on", async () => {
    const show = await opened({ deploy: DONE })
    const reset = focusOn("Reset")
    fireEvent.keyDown(reset, { key: "Enter" })
    await show({ deploy: IDLE })
    expect(focused()).toBe(ROW)
    for (const key of ["Enter", " "])
      expect(fireEvent.keyDown(document.activeElement!, { key, repeat: true })).toBe(false)
    expect(fireEvent.keyDown(document.activeElement!, { key: "ArrowDown", repeat: true })).toBe(
      true,
    )
  })

  it("goes on where the browser tells of the focus leaving before the control is gone", async () => {
    await opened({ deploy: DONE })
    const reset = focusOn("Reset")
    await act(async () => {
      fireEvent.focusOut(reset)
      reset.remove()
    })
    expect(focused()).toBe(ROW)
  })
})
