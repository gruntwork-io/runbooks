import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from "bun:test"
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
  at(sequence, { status: { _tag: "Done", outcome: "success" }, actions: ["run", "reset"] })
const failed = (sequence: number, error: Raw) =>
  at(sequence, { status: { _tag: "Failed", error }, actions: ["run", "reset"] })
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
  readonly generated?: ReadonlyArray<string>
  readonly blocks?: ReadonlyArray<Placed>
  readonly inside?: Record<number, number>
}

const page = async ({
  views = [task()],
  settings = {},
  generated,
  blocks,
  inside,
}: Options = {}) => {
  const held: Array<{ tag: string; done: (value: unknown) => void }> = []
  let logged = 1
  const nextSequence = () => (logged += 1)
  const main = fakeMain((tag) =>
    tag === "SetValues"
      ? { ...TAKEN, sequence: nextSequence() }
      : new Promise((resolve) => {
          held.push({ tag, done: resolve })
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
      const decoded = next.map((view) => Schema.decodeUnknownSync(BlockView)(view))
      live.set({
        document,
        blocks: new Map(decoded.map((view) => [view.block, view])),
        shown: new Map(),
        trust,
        ...(generated === undefined ? {} : { generated: new Set(generated) }),
        ...more,
      })
    })
  const show = (view: Raw) =>
    set(current.map((each) => (each["block"] === view["block"] ? view : each)))
  const holds = (tag: string) => held.some((request) => request.tag === tag)
  const answer = async (tag: string, value: unknown) => {
    const found = held.findIndex((request) => request.tag === tag)
    const request = held[found]
    if (request === undefined) throw new Error(`nothing asked ${tag}`)
    held.splice(found, 1)
    request.done(value)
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

const box = (name = "Region") => screen.getByRole<HTMLInputElement>("textbox", { name })
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name })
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
        await press("Cancel")
        await engine.answer("CancelBlock", "cancelled")
        await engine.answer("RunBlock", refusedWith({ _tag: "Stopped", action: "cancel" }))
        await engine.show(at(3))
      },
    ],
    [
      "is stopped while it runs",
      async (engine) => {
        await startRunning(engine)
        await press("Cancel")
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
    ["stays open", "every agent run waits for approval", true, false],
    ["is locked", "agent runs need no approval", false, true],
  ])(
    "%s through a sign-in's check nobody here pressed for when %s",
    async (_, __, confirmAgentRuns, isLocked) => {
      const engine = await page({ settings: { confirmAgentRuns } })
      await engine.show(checking(2))
      expect(locked()).toBe(isLocked)
    },
  )

  it.each<[string, Options]>([
    ["Auto-accept is off", { settings: { autoAccept: false }, generated: ["deploy"] }],
    ["the step has generated nothing yet", { settings: { autoAccept: true } }],
    ["only another step has generated", { settings: { autoAccept: true }, generated: ["other"] }],
  ])("is locked by a run nobody here pressed for when %s", async (_, options) => {
    const engine = await page(options)
    await engine.show(running(2))
    expect(locked()).toBe(true)
    await type(box(), "x")
    expect(engine.entered()).toEqual([])
    await wait(300)
    expect(gray()).toBe(true)
    await engine.show(done(3))
    expect(locked()).toBe(false)
  })

  const BY_ITSELF: Options = {
    settings: { autoAccept: true, confirmAgentRuns: false },
    generated: ["deploy"],
  }

  it.each([
    ["at once", 0],
    ["after a second", 1_000],
  ])(
    "takes every letter typed across a run that starts by itself and ends %s",
    async (_, lasting) => {
      const engine = await page(BY_ITSELF)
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
      await read(checking)
      await letter(1)
      await read(running)
      await letter(2)
      await wait(lasting)
      await letter(3)
      await read(done)
      await letter(4)
      await read(running)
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
  ])(
    "stays locked for the whole run pressed on %s, though the step's own runs would not lock",
    async (_, start) => {
      const engine = await page(BY_ITSELF)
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
    },
  )

  it("keeps Cancel and the log's copying working", async () => {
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
    expect(button("Cancel").disabled).toBe(false)
    expect(button("Cancel").getAttribute("aria-disabled")).toBeNull()
    await press("Cancel")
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
    fireEvent.click(within(own).getByRole("button", { name: "Submit" }))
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
        await engine.answer("RunBlock", STARTED)
        await engine.answer("GetBlock", running(2))
        await engine.show(running(2))
        expect(locked("Zone")).toBe(true)
        await engine.show(done(3))
      },
    ],
    [
      "fails",
      async (engine) => {
        await engine.answer("RunBlock", STARTED)
        await engine.answer("GetBlock", running(2))
        await engine.show(running(2))
        await engine.show(failed(3, { _tag: "TaskTimedOut", afterMillis: 1 }))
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
    const other = screen.getAllByRole("button", { name: "Run" })[1]
    if (other === undefined) throw new Error("the second step isn't drawn")
    fireEvent.click(other)
    await turns()
    await wait(300)
    expect(engine.asked("RunBlock").map(({ payload }) => payload)).toMatchObject([
      { block: "deploy" },
    ])
    await expectZoneOpen(engine)
  })

  const BY_ITSELF: Options = {
    settings: { autoAccept: true, confirmAgentRuns: false },
    generated: ["deploy"],
  }

  it("stays open while the step runs by itself to write the change", async () => {
    const engine = await embeddedIn(BY_ITSELF)
    await engine.show(checking(2))
    await engine.show(running(3))
    await wait(300)
    await expectZoneOpen(engine)
  })

  it("is locked by a press on the button of a step that also runs by itself", async () => {
    const engine = await embeddedIn(BY_ITSELF)
    fireEvent.click(button("Run"))
    expect(locked("Zone")).toBe(true)
    await type(box("Zone"), "x")
    expect(engine.entered()).toEqual([])
  })

  it("is locked while an agent's run that needs no approval has its sign-ins checked", async () => {
    const engine = await embeddedIn({ settings: { confirmAgentRuns: false } })
    await engine.show(checking(2))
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
