import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from "bun:test"
import { readFileSync } from "node:fs"
import { DateTime, Effect, Exit, Schema, Scope } from "effect"
import {
  BlockView,
  DocumentView,
  NextFilesVersion,
  type Refusal,
  SessionId,
  Settings,
  TrustState,
} from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { dies, fails, fakeMain } from "./fakeMain.ts"
import type { makeLiveStore } from "./live.ts"
import { installClipboard, installDom } from "./testDom.ts"
import { SETTINGS } from "./test-utils/settings.ts"
import { withCanRun } from "./test-utils/canRun.ts"
import { seenAs } from "./test-utils/seenAs.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { FollowingContext, followingOf } = await import("./following.ts")
const { RunbookMarkdown: Markdown } = await import("./runbookMarkdown.tsx")

const realImmediate = globalThis.setImmediate
const scopes: Scope.Closeable[] = []
beforeEach(() => jest.useFakeTimers())
afterEach(async () => {
  cleanup()
  jest.useRealTimers()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
})

const HASH = `sha256:${"0".repeat(64)}`
const SESSION = Schema.decodeSync(SessionId)("1b9d6bcd-bbfd-7b2d-9b5d-ab8dfbbd4bed")
const FILES_VERSION = Schema.decodeSync(NextFilesVersion)("a".repeat(32))

const field = (name: string, value: string, more: Record<string, unknown> = {}) => ({
  name,
  type: "string",
  description: { type: "root", children: [] },
  required: false,
  sensitive: false,
  validations: [],
  reviewed: false,
  linkedDefault: false,
  unresolved: [],
  value: { _tag: "Shown", value },
  ...more,
})

const FIELDS = [field("region", "eu-west-1"), field("notes", "first line", { multiline: true })]

type Raw = Record<string, unknown>

const task = (more: Raw = {}): Raw => ({
  block: "deploy",
  tag: "Example",
  class: "task",
  status: { _tag: "Idle" },
  actions: ["run", "setValues"],
  outputs: {},
  sequence: 1,
  fields: FIELDS,
  ...more,
})

const at = (sequence: number, more: Raw = {}) => task({ sequence, ...more })
const running = (sequence: number) =>
  at(sequence, { status: { _tag: "Running" }, actions: ["cancel"] })
const done = (sequence: number) =>
  at(sequence, {
    status: { _tag: "Done", outcome: "success" },
    actions: ["run", "reset", "setValues"],
  })
const failed = (sequence: number, error: Raw) =>
  at(sequence, { status: { _tag: "Failed", error }, actions: ["run", "reset", "setValues"] })
/** A run that started by itself leaves the form open, so the engine goes on offering setValues. */
const byItself = (view: (sequence: number) => Raw) => (sequence: number) => {
  const each = view(sequence)
  const actions = [...(each["actions"] as ReadonlyArray<string>), "setValues"]
  return view === running ? { ...each, actions, byItself: true } : { ...each, actions }
}
const checking = (sequence: number) =>
  at(sequence, { actions: ["cancel"], checkingSignIns: ["azure"] })

const STARTED = { _tag: "Started", run: "run-1" }
const DEPLOY = Schema.decodeSync(BlockView.members[0].fields.block)("deploy")
const ACCEPT = {
  _tag: "AcceptNextFiles",
  nextFilesVersion: FILES_VERSION,
  files: ["main.tf"],
} as const
const refusedWith = (reason: Raw) => ({ _tag: "Refused", reason })
const TAKEN = { errors: {}, rejected: {}, unreviewed: [] }

const placed = (index: number, id: string, kind: string) => ({
  _tag: "Configured",
  index,
  id,
  tag: "Example",
  block: "Example",
  class: kind,
  span: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
  step: true,
  effects: kind === "task" ? ["process"] : [],
})

type Placed = ReturnType<typeof placed> & { nestedIn?: number }

const documentOf = (blocks: ReadonlyArray<Placed>, inside: Record<number, number> = {}) => {
  const nodes = (parent: number | undefined): ReadonlyArray<Raw> =>
    blocks
      .filter(({ index, nestedIn }) => (nestedIn ?? inside[index]) === parent)
      .map(({ index }) => ({ type: "block", index, children: nodes(index) }))
  return Schema.decodeUnknownSync(DocumentView)({
    hash: HASH,
    tree: { type: "root", children: nodes(undefined) },
    blocks,
    warnings: [],
  })
}

const turns = () =>
  act(async () => {
    for (let turn = 0; turn < 20; turn++) {
      jest.advanceTimersByTime(1)
      await new Promise((resolve) => {
        realImmediate(resolve)
      })
    }
  })
const wait = (millis: number) =>
  act(async () => {
    jest.advanceTimersByTime(millis)
  })

interface Options {
  readonly views?: ReadonlyArray<Raw>
  readonly settings?: Partial<Record<keyof typeof SETTINGS, unknown>>
  readonly blocks?: ReadonlyArray<Placed>
  readonly inside?: Record<number, number>
  readonly values?: () => unknown
}

const page = async ({ views = [task()], settings = {}, blocks, inside, values }: Options = {}) => {
  const held: Array<{ tag: string; block: unknown; done: (value: unknown) => void }> = []
  let logged = 1
  const nextSequence = () => (logged += 1)
  const main = fakeMain((tag, payload) =>
    tag === "SetValues"
      ? (values?.() ?? { ...TAKEN, sequence: nextSequence() })
      : new Promise((resolve) => {
          held.push({ tag, block: (payload as { block?: unknown }).block, done: resolve })
        }),
  )
  const broken = new Set<string>()
  const scope = Effect.runSync(Scope.make())
  scopes.push(scope)
  const client = await Effect.runPromise(
    Scope.provide(
      makeEngineClient({
        ...main.bridge,
        send: (text) => {
          const { tag }: { tag?: string } = JSON.parse(text)
          if (tag !== undefined && broken.has(tag)) throw new Error("the connection is gone")
          main.bridge.send(text)
        },
      }),
      scope,
    ),
  )
  const document = documentOf(
    blocks ??
      views.map((view, index) => placed(index, String(view["block"]), String(view["class"]))),
    inside,
  )
  const following = followingOf(client, SESSION, {
    document,
    settings: Schema.decodeUnknownSync(Settings)({ ...SETTINGS, ...settings }),
  })
  const live = following.live as ReturnType<typeof makeLiveStore>
  const trust = Schema.decodeSync(TrustState)({ trusted: true, hash: HASH })
  let current = views
  const set = (next: ReadonlyArray<Raw>, more: { ended?: string } = {}) =>
    act(async () => {
      current = next
      const decoded = next.map((view) => Schema.decodeUnknownSync(BlockView)(withCanRun(view)))
      live.set({
        document,
        blocks: new Map(decoded.map((view) => [view.block, view])),
        shown: new Map(),
        trust,
        ...more,
      })
    })
  const show = (view: Raw) =>
    set(current.map((each) => (each["block"] === view["block"] ? view : each)))
  const holds = (tag: string) => held.some((request) => request.tag === tag)
  const answer = async (tag: string, value: unknown, block?: string, newest = false) => {
    const asks = (request: (typeof held)[number]) =>
      request.tag === tag && (block === undefined || request.block === block)
    const found = newest ? held.map(asks).lastIndexOf(true) : held.findIndex(asks)
    const request = held[found]
    if (request === undefined) throw new Error(`nothing asked ${tag}`)
    held.splice(found, 1)
    request.done(tag === "GetBlock" ? withCanRun(value as Raw) : value)
    await turns()
  }
  await set(views)
  render(
    <FollowingContext value={following}>
      <Markdown document={document} runbook="/work/runbook.mdx" session="s-1" />
    </FollowingContext>,
  )
  const asked = (tag: string) => main.asked.filter((request) => request.tag === tag)
  const entered = () =>
    asked("SetValues").map(({ payload }) => (payload as { values: unknown }).values)
  return { following, show, set, answer, holds, asked, entered, broken, nextSequence }
}

type Page = Awaited<ReturnType<typeof page>>

const user = userEvent.setup({ delay: null })
const type = async (box: Element, text: string) => {
  await user.type(box, text)
  await turns()
}

const NOT_SENT =
  "Not entered, because this step is running or about to run. Try again when the run ends."
const refusedLine = () => screen.getByTestId("block-refused").textContent

const box = (name = "Region") => screen.getByRole<HTMLInputElement>("textbox", { name })
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", seenAs(name))
const press = async (name: string) => {
  fireEvent.click(button(name))
  await turns()
}
const locked = (name = "Region") => {
  const each = box(name)
  expect(each.disabled).toBe(false)
  return each.readOnly
}
const gray = () => document.querySelector("[data-gray]") !== null

const startRunning = async (engine: Page) => {
  await press("Run")
  await engine.answer("RunBlock", STARTED)
  await engine.answer("GetBlock", running(2))
  await engine.show(running(2))
}

const expectOpenAgain = async (engine: Page) => {
  expect(locked()).toBe(false)
  expect(box().value).toBe("eu-west-1")
  expect(box("Notes").value).toBe("first line")
  await type(box(), "2")
  expect(engine.entered()).toEqual([{ region: "eu-west-12" }])
}

describe("a step's own form while its step runs", () => {
  it("is read-only from the press, before anything has answered, and takes no typing", async () => {
    const engine = await page()
    fireEvent.click(button("Run"))
    expect(locked()).toBe(true)
    expect(locked("Notes")).toBe(true)
    await type(box(), "x")
    await type(box("Notes"), "y")
    expect(engine.holds("RunBlock")).toBe(true)
    expect(engine.entered()).toEqual([])
    expect(box().value).toBe("eu-west-1")
    expect(box("Notes").value).toBe("first line")
  })

  it("stays read-only through a sign-in's check and until the run ends, with no moment open between", async () => {
    const engine = await page()
    const stillLocked = async () => {
      expect(locked()).toBe(true)
      await type(box(), "x")
      expect(engine.entered()).toEqual([])
    }
    await press("Run")
    await stillLocked()
    await engine.show(checking(2))
    await stillLocked()
    await engine.show(at(3))
    await stillLocked()
    await engine.answer("RunBlock", STARTED)
    await stillLocked()
    await engine.answer("GetBlock", running(5))
    await stillLocked()
    await engine.show(running(5))
    await stillLocked()
    await engine.show(done(6))
    await expectOpenAgain(engine)
  })

  it.each<[string, (engine: Page) => Promise<void>]>([
    [
      "is done",
      async (engine) => {
        await startRunning(engine)
        await engine.show(done(3))
      },
    ],
    [
      "fails",
      async (engine) => {
        await startRunning(engine)
        await engine.show(failed(3, { _tag: "TaskTimedOut", afterMillis: 1 }))
      },
    ],
    [
      "is stopped while it waits for a sign-in's check",
      async (engine) => {
        await press("Run")
        await engine.show(checking(2))
        expect(locked()).toBe(true)
        await press("Stop")
        await engine.answer("CancelBlock", "cancelled")
        await engine.answer("RunBlock", refusedWith({ _tag: "Stopped", action: "cancel" }))
        await engine.show(at(3))
      },
    ],
    [
      "is stopped while it runs",
      async (engine) => {
        await startRunning(engine)
        await press("Stop")
        await engine.answer("CancelBlock", "cancelled")
        await engine.show(failed(3, { _tag: "TaskCancelled" }))
      },
    ],
    [
      "can't be asked for, the engine failing on the request",
      async (engine) => {
        await press("Run")
        await engine.answer("RunBlock", dies({ name: "Error", message: "boom" }))
      },
    ],
    [
      "can't be asked for, the session being unknown",
      async (engine) => {
        await press("Run")
        await engine.answer("RunBlock", fails({ _tag: "UnknownSession", session: SESSION }))
      },
    ],
    [
      "can't be asked for, the connection being gone",
      async (engine) => {
        engine.broken.add("RunBlock")
        await press("Run")
      },
    ],
    [
      "starts, and reading the step then fails",
      async (engine) => {
        await press("Run")
        await engine.answer("RunBlock", STARTED)
        await engine.answer("GetBlock", dies({ name: "Error", message: "boom" }))
      },
    ],
  ])("is open again, with its values, when the run %s", async (_, run) => {
    const engine = await page()
    await run(engine)
    await expectOpenAgain(engine)
  })

  const REFUSALS = {
    Blocked: { by: [{ _tag: "Untrusted" }] },
    Stopped: { action: "cancel" },
    NeedsInput: { fields: ["region"] },
    NeedsReview: { form: "deploy", fields: [], unreviewed: ["region"] },
    AlreadyRunning: {},
    AlreadyDone: {},
    Misconfigured: {},
    Hidden: {},
    NextRunChanged: {},
    ValueChanged: {},
    ValuesRejected: { rejected: {} },
    QuestionGone: {},
    QuestionUnchecked: {},
    NotOffered: { offered: [] },
    ReplyOnly: {},
    NextFilesChanged: {},
    OutputChanged: {},
    OpenedByAgent: { message: "Ask the person." },
  } satisfies Record<Refusal["_tag"], Raw>

  it.each([
    ...Object.entries(REFUSALS).map(
      ([tag, rest]) => [tag, refusedWith({ _tag: tag, ...rest })] as const,
    ),
    ["Stopped by a reset", refusedWith({ _tag: "Stopped", action: "reset" })] as const,
    ["answered by a question", { _tag: "Asked", subject: "session/infra" }] as const,
    ["left for approval", { _tag: "AwaitingApproval", approval: "a-1" }] as const,
  ])("is open again when the run doesn't start: %s", async (_, result) => {
    const engine = await page()
    await press("Run")
    expect(locked()).toBe(true)
    await engine.answer("RunBlock", result)
    if (engine.holds("GetBlock")) await engine.answer("GetBlock", task())
    await expectOpenAgain(engine)
  })

  it.each([
    ["before the window reads the step", false],
    ["after the window reads it as running", true],
  ])("opens for a run that ended without being seen running, %s", async (_, readFirst) => {
    const engine = await page()
    await press("Run")
    await engine.answer("RunBlock", STARTED)
    if (!readFirst) await engine.show(done(6))
    await engine.answer("GetBlock", running(5))
    if (readFirst) {
      expect(locked()).toBe(true)
      await engine.show(done(6))
    }
    await expectOpenAgain(engine)
  })

  it("is open when its step left the runbook during the run and came back", async () => {
    const engine = await page()
    await press("Run")
    await engine.answer("RunBlock", STARTED)
    await engine.answer("GetBlock", running(5))
    await engine.set([])
    await engine.set([task()])
    await expectOpenAgain(engine)
  })

  it("is open once the session has ended", async () => {
    const engine = await page()
    await press("Run")
    await engine.answer("RunBlock", STARTED)
    await engine.answer("GetBlock", running(5))
    expect(locked()).toBe(true)
    await engine.set([task()], { ended: "The session is closed." })
    expect(locked()).toBe(false)
  })

  it.each(["Region", "Notes"])(
    "keeps the focus and the selection in %s from the press to the end",
    async (name) => {
      const engine = await page()
      const focused = box(name)
      focused.focus()
      focused.setSelectionRange(2, 5)
      const kept = () => {
        expect(box(name)).toBe(focused)
        expect(document.activeElement).toBe(focused)
        expect([focused.selectionStart, focused.selectionEnd]).toEqual([2, 5])
      }
      fireEvent.click(button("Run"))
      expect(locked(name)).toBe(true)
      kept()
      await wait(300)
      kept()
      await engine.answer("RunBlock", STARTED)
      await engine.answer("GetBlock", running(2))
      await engine.show(running(2))
      kept()
      await engine.show(done(3))
      expect(locked(name)).toBe(false)
      kept()
    },
  )

  it("keeps what is typed while the look of an ended run is held", async () => {
    const engine = await page()
    await startRunning(engine)
    await engine.show(done(3))
    await type(box(), "2")
    await engine.show({ ...done(4), fields: [field("region", "eu-west-12"), ...FIELDS.slice(1)] })
    expect(box().value).toBe("eu-west-12")
    await wait(400)
    expect(box().value).toBe("eu-west-12")
  })

  it("turns gray 0.3 s after the press, and not later for the run turning up", async () => {
    const engine = await page()
    fireEvent.click(button("Run"))
    expect(gray()).toBe(false)
    await wait(200)
    await engine.show(running(2))
    await wait(99)
    expect(gray()).toBe(false)
    expect(locked()).toBe(true)
    await wait(1)
    expect(gray()).toBe(true)
    await engine.answer("RunBlock", STARTED)
    await engine.answer("GetBlock", running(2))
    await engine.show(done(3))
    expect(gray()).toBe(false)
  })

  it("never turns gray for a run that ends within 0.3 s", async () => {
    const engine = await page()
    await startRunning(engine)
    expect(gray()).toBe(false)
    await engine.show(done(3))
    await wait(1_000)
    expect(gray()).toBe(false)
  })

  it("waits 0.3 s again for the next run's gray", async () => {
    const engine = await page()
    await startRunning(engine)
    await wait(300)
    await engine.show(at(3))
    await wait(400)
    fireEvent.click(button("Run"))
    await wait(299)
    expect(gray()).toBe(false)
    await wait(1)
    expect(gray()).toBe(true)
  })

  const APPROVAL = { block: "deploy", approval: "a-1", action: "run" }

  it("stays open while a run waits for approval, and locks on Approve", async () => {
    const engine = await page({ views: [task({ approval: APPROVAL })] })
    expect(locked()).toBe(false)
    await type(box(), "2")
    expect(engine.entered()).toEqual([{ region: "eu-west-12" }])
    fireEvent.click(button("Approve"))
    expect(locked()).toBe(true)
    await turns()
    await engine.answer("ResolveApproval", null)
    await engine.answer("GetBlock", running(2))
    await engine.show(running(2))
    expect(locked()).toBe(true)
    await engine.show(done(3))
    expect(locked()).toBe(false)
  })

  it("stays open when the person denies the request", async () => {
    const engine = await page({ views: [task({ approval: APPROVAL })] })
    fireEvent.click(button("Deny"))
    expect(locked()).toBe(false)
    await turns()
    expect(engine.holds("ResolveApproval")).toBe(true)
    await type(box(), "2")
    expect(engine.entered()).toEqual([{ region: "eu-west-12" }])
  })

  it.each([
    ["stays open", "the engine still offers setValues", ["cancel", "setValues"], false],
    ["is locked", "the engine offers no setValues", ["cancel"], true],
  ])(
    "%s through a sign-in's check nobody here pressed for when %s",
    async (_, __, actions, isLocked) => {
      const engine = await page()
      await engine.show({ ...checking(2), actions })
      expect(locked()).toBe(isLocked)
    },
  )

  it("is locked by a run nobody here pressed for while the engine offers no setValues", async () => {
    const engine = await page()
    await engine.show(running(2))
    expect(locked()).toBe(true)
    await type(box(), "x")
    expect(engine.entered()).toEqual([])
    await wait(300)
    expect(gray()).toBe(true)
    await engine.show(done(3))
    expect(locked()).toBe(false)
  })

  it.each([
    ["at once", 0],
    ["after a second", 1_000],
  ])(
    "takes every letter typed across a run that starts by itself and ends %s",
    async (_, lasting) => {
      const engine = await page()
      const word = "-green"
      const typed: string[] = []
      const letter = async (position: number) => {
        await type(box(), word.charAt(position))
        typed.push(`eu-west-1${word.slice(0, position + 1)}`)
        expect(locked()).toBe(false)
        expect(gray()).toBe(false)
      }
      const read = (view: (sequence: number) => Raw) =>
        engine.show({
          ...view(engine.nextSequence()),
          fields: [field("region", typed.at(-1) ?? ""), ...FIELDS.slice(1)],
        })
      await letter(0)
      await read(byItself(checking))
      await letter(1)
      await read(byItself(running))
      await letter(2)
      await wait(lasting)
      await letter(3)
      await read(done)
      await letter(4)
      await read(byItself(running))
      await wait(lasting)
      await letter(5)
      await read(done)
      expect(engine.entered()).toEqual(typed.map((region) => ({ region })))
      expect(box().value).toBe("eu-west-1-green")
    },
  )

  it.each<[string, (engine: Page) => Promise<void>]>([
    ["the step's button", startRunning],
    [
      "the Pending tab's button",
      async (engine) => {
        await act(async () => {
          Effect.runFork(engine.following.act(DEPLOY, ACCEPT))
        })
        await turns()
        await engine.answer("AcceptNextFiles", STARTED)
        await engine.answer("GetBlock", running(2))
        await engine.show(running(2))
      },
    ],
  ])("stays locked for the whole run pressed on %s", async (_, start) => {
    const engine = await page()
    await start(engine)
    expect(locked()).toBe(true)
    await wait(1_000)
    expect(gray()).toBe(true)
    await type(box(), "x")
    expect(engine.entered()).toEqual([])
    await engine.show(running(3))
    expect(locked()).toBe(true)
    await engine.show(done(4))
    await expectOpenAgain(engine)
  })

  it("keeps Stop and the log's copying working", async () => {
    const copied = installClipboard()
    const engine = await page()
    await startRunning(engine)
    await engine.show({
      ...running(3),
      log: {
        run: "run-1",
        offset: 0,
        total: 1,
        lines: [{ stream: "stdout", text: "cloning", at: DateTime.makeUnsafe(0) }],
      },
    })
    expect(locked()).toBe(true)
    await press("Copy logs")
    expect(copied).toEqual(["cloning"])
    expect(button("Stop").disabled).toBe(false)
    expect(button("Stop").getAttribute("aria-disabled")).toBeNull()
    await press("Stop")
    expect(engine.asked("CancelBlock")).toHaveLength(1)
  })

  it("is locked from a press on the Pending tab's button until that run ends", async () => {
    const engine = await page()
    await act(async () => {
      Effect.runFork(engine.following.act(DEPLOY, ACCEPT))
    })
    expect(locked()).toBe(true)
    await turns()
    await engine.answer("AcceptNextFiles", STARTED)
    await engine.answer("GetBlock", running(2))
    await engine.show(running(2))
    expect(locked()).toBe(true)
    await engine.show(done(3))
    expect(locked()).toBe(false)
  })

  it("takes nothing from a folder dialog opened before the press and answered during the run", async () => {
    const engine = await page({
      views: [task({ fields: [field("region", "eu-west-1", { browse: { kind: "folder" } })] })],
    })
    await press("Browse for Region")
    await press("Run")
    await engine.answer("PickPath", { _tag: "Picked", path: "/elsewhere" })
    expect(engine.entered()).toEqual([])
    expect(box().value).toBe("eu-west-1")
    expect(refusedLine()).toBe(`region: ${NOT_SENT}`)
    await engine.answer("RunBlock", refusedWith({ _tag: "AlreadyRunning" }))
    expect(locked()).toBe(false)
    expect(box().value).toBe("eu-west-1")
  })

  it("stays locked for a second press when the first one is refused", async () => {
    const engine = await page()
    await press("Run")
    await press("Run")
    expect(engine.asked("RunBlock")).toHaveLength(2)
    await engine.answer("RunBlock", refusedWith({ _tag: "AlreadyRunning" }))
    expect(locked()).toBe(true)
    await engine.answer("RunBlock", refusedWith({ _tag: "AlreadyRunning" }))
    expect(locked()).toBe(false)
  })
})

describe("a form block that a running step reads", () => {
  const form: Raw = {
    block: "config",
    tag: "Example",
    class: "form",
    status: { _tag: "Idle" },
    actions: ["run", "setValues"],
    outputs: {},
    sequence: 1,
    fields: [field("zone", "a")],
  }

  it("stays open while the step runs", async () => {
    const engine = await page({ views: [form, task()] })
    await startRunning(engine)
    await wait(300)
    expect(locked()).toBe(true)
    expect(locked("Zone")).toBe(false)
    expect(box("Zone").closest("[data-gray]")).toBeNull()
    await type(box("Zone"), "b")
    expect(engine.entered()).toEqual([{ zone: "ab" }])
  })

  it("stays open during its own Submit", async () => {
    const engine = await page({ views: [form, task()] })
    const own = screen.getAllByRole("region", { name: "<Example> block" })[0]
    if (own === undefined) throw new Error("the form block isn't drawn")
    fireEvent.click(within(own).getByRole("button", seenAs("Submit")))
    await turns()
    await wait(300)
    expect(engine.holds("RunBlock")).toBe(true)
    expect(locked("Zone")).toBe(false)
    expect(gray()).toBe(false)
    await type(box("Zone"), "b")
    expect(engine.entered()).toEqual([{ zone: "ab" }])
  })
})

const zone = (more: Raw = {}): Raw => ({
  block: "config",
  tag: "Example",
  class: "form",
  status: { _tag: "Idle" },
  actions: ["setValues"],
  outputs: {},
  sequence: 1,
  fields: [field("zone", "a", more)],
})

const embedded = (index: number, nestedIn: number): Placed => ({
  ...placed(index, "config", "form"),
  step: false,
  nestedIn,
})

const embeddedIn = (options: Options = {}, more: Raw = {}) =>
  page({
    views: [task(), zone(more)],
    blocks: [placed(0, "deploy", "task"), embedded(1, 0)],
    ...options,
  })

const heldZone = (sequence: number): Raw => ({ ...zone(), actions: ["confirmValues"], sequence })
const openZone = (sequence: number): Raw => ({ ...zone(), sequence })

/** The press is let go once the step and the form in it both show the run. */
const startNested = async (engine: Page) => {
  await engine.answer("RunBlock", STARTED)
  await engine.answer("GetBlock", running(2), "deploy")
  await engine.answer("GetBlock", heldZone(2), "config")
  await engine.show(running(2))
  await engine.show(heldZone(2))
}

const zoneGray = () => box("Zone").closest("[data-gray]") !== null

const expectZoneOpen = async (engine: Page) => {
  expect(locked("Zone")).toBe(false)
  expect(zoneGray()).toBe(false)
  expect(box("Zone").value).toBe("a")
  await type(box("Zone"), "b")
  expect(engine.entered()).toEqual([{ zone: "ab" }])
}

describe("a form written inside a step while that step runs", () => {
  const ENDINGS: ReadonlyArray<readonly [string, (engine: Page) => Promise<void>]> = [
    [
      "is done",
      async (engine) => {
        await startNested(engine)
        expect(locked("Zone")).toBe(true)
        await engine.show(done(3))
        await engine.show(openZone(3))
      },
    ],
    [
      "fails",
      async (engine) => {
        await startNested(engine)
        await engine.show(failed(3, { _tag: "TaskTimedOut", afterMillis: 1 }))
        await engine.show(openZone(3))
      },
    ],
    [
      "is refused",
      async (engine) => {
        await engine.answer("RunBlock", refusedWith({ _tag: "AlreadyRunning" }))
      },
    ],
  ]

  it.each(ENDINGS)(
    "is read-only and gray from the press, and open again once the run %s",
    async (_, end) => {
      const engine = await embeddedIn()
      fireEvent.click(button("Run"))
      expect(locked("Zone")).toBe(true)
      await type(box("Zone"), "x")
      expect(engine.entered()).toEqual([])
      expect(box("Zone").value).toBe("a")
      expect(zoneGray()).toBe(false)
      await wait(300)
      expect(zoneGray()).toBe(true)
      await end(engine)
      await expectZoneOpen(engine)
    },
  )

  it("takes nothing from a folder dialog opened before the press and answered during the run", async () => {
    const engine = await embeddedIn({}, { browse: { kind: "folder" } })
    await press("Browse for Zone")
    await press("Run")
    await engine.answer("PickPath", { _tag: "Picked", path: "/elsewhere" })
    expect(engine.entered()).toEqual([])
    expect(box("Zone").value).toBe("a")
    expect(refusedLine()).toBe(`zone: ${NOT_SENT}`)
  })

  it("stays open while the step waits for the values it asks for", async () => {
    const engine = await embeddedIn()
    const by = [{ _tag: "EmptyInput", block: "config", input: "zone" }]
    await engine.show(at(2, { status: { _tag: "Blocked", by }, actions: [] }))
    await expectZoneOpen(engine)
  })

  it("stays open while another step that reads it runs", async () => {
    const engine = await page({
      views: [task({ block: "earlier" }), zone(), task()],
      blocks: [placed(0, "earlier", "task"), embedded(1, 0), placed(2, "deploy", "task")],
    })
    const other = screen.getAllByRole("button", seenAs("Run"))[1]
    if (other === undefined) throw new Error("the second step isn't drawn")
    fireEvent.click(other)
    await turns()
    await wait(300)
    expect(engine.asked("RunBlock").map(({ payload }) => payload)).toMatchObject([
      { block: "deploy" },
    ])
    await expectZoneOpen(engine)
  })

  it("holds its press until the step and the form in it both show the run, and no longer", async () => {
    const engine = await embeddedIn()
    await press("Run")
    await engine.answer("RunBlock", STARTED)
    await engine.answer("GetBlock", running(5), "deploy")
    await engine.answer("GetBlock", heldZone(5), "config")
    await engine.show(running(5))
    expect(engine.following.pressed.get().has(DEPLOY)).toBe(true)
    expect(locked("Zone")).toBe(true)
    await engine.show(heldZone(5))
    await turns()
    expect(engine.following.pressed.get().size).toBe(0)
    expect(locked("Zone")).toBe(true)
  })

  it("stays open while the step runs by itself to write the change", async () => {
    const engine = await embeddedIn()
    await engine.show(byItself(checking)(2))
    await engine.show(byItself(running)(3))
    await wait(300)
    await expectZoneOpen(engine)
  })

  it("is locked by a press on the button of a step before the engine holds it", async () => {
    const engine = await embeddedIn()
    fireEvent.click(button("Run"))
    expect(locked("Zone")).toBe(true)
    await type(box("Zone"), "x")
    expect(engine.entered()).toEqual([])
  })

  it("is locked while the engine holds it for a check nobody here pressed for", async () => {
    const engine = await embeddedIn()
    await engine.show(checking(2))
    await engine.show(heldZone(2))
    expect(locked("Zone")).toBe(true)
    await type(box("Zone"), "x")
    expect(engine.entered()).toEqual([])
  })

  it("leaves a form with its own Submit inside the step open", async () => {
    const engine = await page({
      views: [task(), zone()],
      blocks: [placed(0, "deploy", "task"), placed(1, "config", "form")],
      inside: { 1: 0 },
    })
    await startRunning(engine)
    await wait(300)
    expect(locked()).toBe(true)
    expect(button("Submit")).toBeDefined()
    await expectZoneOpen(engine)
  })
})

const answeredLater = () => {
  const answer = Promise.withResolvers<unknown>()
  return { values: () => answer.promise, answer: answer.resolve }
}

const HELD_REASON =
  "Not entered, because deploy is about to run: its sign-ins are being checked. Try again when the run ends, or if it doesn't start."

describe("what somebody typed and the step didn't take", () => {
  const refusing = () => {
    let refuse = true
    let sequence = 100
    return {
      values: () => ({
        errors: {},
        rejected: refuse ? { region: HELD_REASON } : {},
        unreviewed: [],
        sequence: (sequence += 1),
      }),
      take: () => (refuse = false),
    }
  }
  const LINE = `region: ${HELD_REASON}`

  const lost = async () => {
    const form = refusing()
    const engine = await page({ values: form.values })
    await type(box(), "x")
    expect(refusedLine()).toBe(LINE)
    await engine.show({ ...running(200), fields: FIELDS })
    expect(box().value).toBe("eu-west-1")
    return { engine, take: form.take }
  }

  it("is said in a line of its own, and the box shows the run's value", async () => {
    await lost()
    expect(screen.getByTestId("block-refused").getAttribute("role")).toBe("status")
    expect(screen.queryByTestId("block-said")).toBeNull()
  })

  it.each<[string, (engine: Page) => Promise<void>]>([
    ["the run is done", (engine) => engine.show(done(300))],
    ["the run is cancelled", (engine) => engine.show(failed(300, { _tag: "TaskCancelled" }))],
    [
      "the step is reset to Idle",
      async (engine) => {
        await engine.show(done(300))
        await engine.show(at(301))
      },
    ],
  ])("stays said once %s", async (_, end) => {
    const { engine } = await lost()
    await end(engine)
    expect(refusedLine()).toBe(LINE)
  })

  it("stays said through an entry in another field, and goes with a taken one of its own", async () => {
    const { engine, take } = await lost()
    await engine.show(done(300))
    take()
    await type(box("Notes"), "y")
    expect(refusedLine()).toBe(LINE)
    await type(box(), "2")
    expect(screen.queryByTestId("block-refused")).toBeNull()
  })

  const APPROVAL = { block: "deploy", approval: "a-1", action: "run" }

  it.each<[string, (engine: Page) => Promise<void>]>([
    ["Run", () => press("Run")],
    [
      "Approve",
      async (engine) => {
        await engine.show({ ...done(301), approval: APPROVAL })
        await press("Approve")
      },
    ],
    [
      "Accept",
      async (engine) => {
        await act(async () => {
          Effect.runFork(engine.following.act(DEPLOY, ACCEPT))
        })
        await turns()
      },
    ],
  ])("goes with a new press that starts the step: %s", async (_, start) => {
    const { engine } = await lost()
    await engine.show(done(300))
    await wait(400)
    await start(engine)
    expect(screen.queryByTestId("block-refused")).toBeNull()
  })

  it("is drawn on a folded block too", async () => {
    const later = answeredLater()
    const engine = await page({
      blocks: [{ ...placed(0, "deploy", "task"), autoCollapse: true } as Placed],
      values: later.values,
    })
    await type(box(), "x")
    await engine.show(done(3))
    expect(screen.queryByRole("textbox", { name: "Region" })).toBeNull()
    await act(async () =>
      later.answer({ ...TAKEN, rejected: { region: HELD_REASON }, sequence: 4 }),
    )
    await turns()
    expect(refusedLine()).toBe(LINE)
  })

  it("stays at a separate form through an entry in another field, and goes with its Submit", async () => {
    const form = refusing()
    const engine = await page({
      views: [{ ...zone(), actions: ["run", "setValues"], fields: FIELDS }],
      values: form.values,
    })
    await type(box(), "x")
    form.take()
    await type(box("Notes"), "y")
    expect(refusedLine()).toBe(LINE)
    await press("Submit")
    expect(engine.holds("RunBlock")).toBe(true)
    expect(screen.queryByTestId("block-refused")).toBeNull()
  })

  it("is said at a separate form for an entry refused after its Submit was pressed", async () => {
    const later = answeredLater()
    await page({
      views: [{ ...zone(), actions: ["run", "setValues"], fields: FIELDS }],
      values: later.values,
    })
    await type(box(), "x")
    await press("Submit")
    await act(async () =>
      later.answer({ ...TAKEN, rejected: { region: HELD_REASON }, sequence: 4 }),
    )
    await turns()
    expect(refusedLine()).toBe(LINE)
  })

  it("leaves the line of the earlier of two Submits when an entry made between them is taken last", async () => {
    const later = answeredLater()
    const engine = await page({
      views: [{ ...zone(), actions: ["run", "setValues"], fields: FIELDS }],
      values: later.values,
    })
    await press("Submit")
    await type(box(), "x")
    await press("Submit")
    expect(engine.asked("RunBlock")).toHaveLength(2)
    await engine.answer("RunBlock", refusedWith({ _tag: "AlreadyRunning" }), undefined, true)
    await engine.answer("RunBlock", refusedWith({ _tag: "Stopped", action: "cancel" }))
    await act(async () => later.answer({ ...TAKEN, sequence: 4 }))
    await turns()
    expect(screen.getByTestId("block-said").textContent).toBe(
      "It didn't run: it was stopped before it started.",
    )
  })

  it.each<[string, Raw, string]>([
    ["refused", { _tag: "AlreadyRunning" }, "It is already running."],
    [
      "stopped",
      { _tag: "Stopped", action: "cancel" },
      "It didn't run: it was stopped before it started.",
    ],
  ])(
    "leaves the line of a run that was %s when an older entry is taken after it",
    async (_, reason, line) => {
      const later = answeredLater()
      const engine = await page({ values: later.values })
      const said = () => screen.queryByTestId("block-said")?.textContent
      await type(box(), "x")
      await press("Run")
      await engine.answer("RunBlock", refusedWith(reason))
      expect(said()).toBe(line)
      await act(async () => later.answer({ ...TAKEN, sequence: 2 }))
      await turns()
      expect(said()).toBe(line)
      await type(box(), "y")
      expect(said()).toBeUndefined()
    },
  )

  it("stays said when an older entry in its field is taken after it", async () => {
    const later = answeredLater()
    const views = [task({ fields: [field("zone", "a", { browse: { kind: "folder" } })] })]
    const engine = await page({ views, values: later.values })
    await type(box("Zone"), "b")
    await press("Browse for Zone")
    await press("Run")
    await engine.answer("PickPath", { _tag: "Picked", path: "/elsewhere" })
    expect(refusedLine()).toBe(`zone: ${NOT_SENT}`)
    await act(async () => later.answer({ ...TAKEN, sequence: 2 }))
    await turns()
    expect(refusedLine()).toBe(`zone: ${NOT_SENT}`)
  })

  it("stays cleared by a Run when an older entry is refused after it", async () => {
    const answers: Array<(value: unknown) => void> = []
    const values = () =>
      new Promise((answer) => {
        answers.push(answer)
      })
    await page({ values })
    await type(box(), "x")
    await type(box(), "y")
    const refused = { ...TAKEN, rejected: { region: HELD_REASON }, sequence: 4 }
    const answer = async (entry: number) => {
      await act(async () => answers[entry]?.(refused))
      await turns()
    }
    expect(answers).toHaveLength(2)
    await answer(1)
    expect(refusedLine()).toBe(LINE)
    await press("Run")
    expect(screen.queryByTestId("block-refused")).toBeNull()
    await answer(0)
    expect(screen.queryByTestId("block-refused")).toBeNull()
  })

  it("stays at a form written in the step past its run, and goes with a press on the step", async () => {
    const engine = await embeddedIn({}, { browse: { kind: "folder" } })
    await press("Browse for Zone")
    await press("Run")
    await engine.answer("PickPath", { _tag: "Picked", path: "/elsewhere" })
    await startNested(engine)
    await engine.show(done(3))
    await engine.show(openZone(3))
    expect(refusedLine()).toBe(`zone: ${NOT_SENT}`)
    await wait(400)
    await press("Run")
    expect(screen.queryByTestId("block-refused")).toBeNull()
  })
})

const PAGES: { readonly pullRequest: { readonly plain: string } } = JSON.parse(
  readFileSync(`${import.meta.dir}/followedRuns/pages.json`, "utf8"),
)
/** The block that offers Git Push, read from a page so that the window names no block. */
const PUSHER = /<(\w+) id="gen"/.exec(PAGES.pullRequest.plain)![1]!

const pushField = (name: string, kind: string, value: unknown) => ({
  ...field(name, ""),
  type: kind,
  value: { _tag: "Shown", value },
})

const opened = task({
  block: "open",
  status: { _tag: "Done", outcome: "success" },
  actions: ["run", "reset", "setValues"],
  findings: {
    provider: "github",
    number: 42,
    url: "https://github.com/acme/infra/pull/42",
    branch: "runbook/1",
    alreadyOpen: false,
    changed: true,
  },
  fields: [pushField("branchName", "string", ""), pushField("replaceExistingBranch", "bool", true)],
})

describe("Git Push, which enters its values and then runs", () => {
  const push = async (
    button_: string | undefined,
    options: Omit<Options, "views" | "blocks"> & { readonly view?: Raw } = {},
  ) => {
    const { view = opened, ...rest } = options
    const engine = await page({
      ...rest,
      views: [view],
      blocks: [{ ...placed(0, "open", "task"), tag: PUSHER, block: PUSHER }],
    })
    const state = { _tag: "State", state: "open", branchLocal: true }
    await turns()
    await engine.answer("Lookup", state)
    if (button_ !== undefined) {
      await press(button_)
      if (engine.holds("Lookup")) await engine.answer("Lookup", state)
    }
    const sent = () =>
      ["SetValues", "RunBlock", "ResetBlock"].flatMap((tag) => engine.asked(tag).map(() => tag))
    return { engine, sent }
  }
  const REASON = "Not entered, because open is running. Try again when the run ends."
  const answers = {
    refused: () => ({ ...TAKEN, rejected: { branchName: REASON }, sequence: 2 }),
    failed: () => fails({ _tag: "UnknownSession", session: SESSION }),
  }
  const VALUES = { branchName: "runbook/1", replaceExistingBranch: false }

  it("Git Push asks once, for a run with its values", async () => {
    const { engine, sent } = await push("Git Push")
    expect(sent()).toEqual(["RunBlock"])
    expect(engine.asked("RunBlock")[0]?.payload).toMatchObject({ block: "open", values: VALUES })
  })

  it("Git Push does nothing when a value is refused, and says why", async () => {
    const { engine, sent } = await push("Git Push")
    await engine.answer(
      "RunBlock",
      refusedWith({ _tag: "ValuesRejected", rejected: { branchName: REASON } }),
    )
    expect(sent()).toEqual(["RunBlock"])
    expect(refusedLine()).toBe(`branchName: ${REASON}`)
    expect(screen.queryByTestId("block-said")).toBeNull()
  })

  it("Git Push says why when its run can't be asked for", async () => {
    const { engine, sent } = await push("Git Push")
    await engine.answer("RunBlock", fails({ _tag: "UnknownSession", session: SESSION }))
    expect(sent()).toEqual(["RunBlock"])
    expect(screen.getByTestId("block-said").textContent).not.toBe("")
  })

  it("Git Push enters its values alone where the run waits for input", async () => {
    const { sent } = await push("Git Push", {
      view: { ...opened, canRun: { _tag: "NeedsInput", fields: ["branchName"] } },
    })
    expect(sent()).toEqual(["SetValues"])
  })

  it("or create another PR asks for nothing more until its values are taken", async () => {
    const later = answeredLater()
    const { sent } = await push("or create another PR", { values: later.values })
    expect(sent()).toEqual(["SetValues"])
    await act(async () => later.answer({ ...TAKEN, sequence: 2 }))
    await turns()
    expect(sent()).toEqual(["SetValues", "ResetBlock"])
  })

  it("or create another PR does nothing when a value is refused, and says why", async () => {
    const { sent } = await push("or create another PR", { values: answers.refused })
    expect(sent()).toEqual(["SetValues"])
    expect(refusedLine()).toBe(`branchName: ${REASON}`)
  })

  it("or create another PR does nothing when its values can't be asked for, and says why", async () => {
    const { sent } = await push("or create another PR", { values: answers.failed })
    expect(sent()).toEqual(["SetValues"])
    expect(screen.getByTestId("block-said").textContent).not.toBe("")
  })

  it("sends nothing while the engine takes no values, and says why of each", async () => {
    const { sent } = await push("Git Push", {
      view: { ...opened, actions: ["run", "reset"] },
    })
    expect(sent()).toEqual([])
    expect(refusedLine()).toBe(`branchName: ${NOT_SENT} replaceExistingBranch: ${NOT_SENT}`)
  })

  it("sends the run once for a second click while it is on its way", async () => {
    const { engine, sent } = await push("Git Push")
    fireEvent.click(button("Git Push"), { detail: 2 })
    await turns()
    expect(engine.holds("Lookup")).toBe(false)
    expect(sent()).toEqual(["RunBlock"])
  })

  it("asks for no other PR on the second press of a double click on Git Push, once it was merged", async () => {
    const { engine, sent } = await push(undefined)
    const clickOf = async (name: string, detail: number) => {
      const target = button(name)
      fireEvent.mouseDown(target, { detail })
      fireEvent.mouseUp(target, { detail })
      fireEvent.click(target, { detail })
      await turns()
    }
    await clickOf("Git Push", 1)
    await engine.answer("Lookup", { _tag: "State", state: "merged", branchLocal: true })
    const row = screen.getByRole("group", { name: "open" })
    expect(screen.queryByRole("button", seenAs("Create another PR"))).toBeNull()
    fireEvent.click(row, { detail: 2 })
    await turns()
    expect(sent()).toEqual([])
    await wait(1000)
    await clickOf("Create another PR", 1)
    expect(sent()).toEqual(["SetValues", "ResetBlock"])
  })
})
