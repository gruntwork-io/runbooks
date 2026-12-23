import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from "bun:test"
import { Effect, Exit, Schema, Scope } from "effect"
import { BlockView, DocumentView, SessionId, Settings, TrustState } from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { fakeMain } from "./fakeMain.ts"
import { makeLiveStore } from "./live.ts"
import { installDom } from "./testDom.ts"
import { SETTINGS } from "./test-utils/settings.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { FollowingContext, followingOf } = await import("./following.ts")
const { RunbookMarkdown: Markdown } = await import("./runbookMarkdown.tsx")
const { NextStep } = await import("./nextStep.tsx")
const { ProgressCount, useProgress } = await import("./progress.tsx")

const realImmediate = globalThis.setImmediate
const scopes: Scope.Closeable[] = []
beforeEach(() => jest.useFakeTimers())
afterEach(async () => {
  cleanup()
  jest.useRealTimers()
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void))
})

const HASH = `sha256:${"0".repeat(64)}`
const STOPPED = "It didn't run: it was stopped before it started."

const placed = (index: number, id: string, kind: string) => ({
  _tag: "Configured",
  index,
  id,
  tag: "Example",
  block: "Example",
  class: kind,
  span: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
  step: true,
  effects: ["process"],
})

const DOCUMENT = Schema.decodeUnknownSync(DocumentView)({
  hash: HASH,
  tree: {
    type: "root",
    children: [0, 1, 2].map((index) => ({ type: "block", index, children: [] })),
  },
  blocks: [
    placed(0, "deploy", "task"),
    placed(1, "azure", "credential"),
    placed(2, "other", "credential"),
  ],
  warnings: [],
})

const task = (fields: Record<string, unknown> = {}) =>
  Schema.decodeUnknownSync(BlockView)({
    block: "deploy",
    tag: "Example",
    class: "task",
    status: { _tag: "Idle" },
    actions: ["run"],
    outputs: {},
    ...fields,
  })

const CHECKING = { actions: ["cancel"], checkingSignIns: ["azure"] }
const RUNNING = { status: { _tag: "Running" }, actions: ["cancel"] }
const stoppedBy = (action: "cancel" | "reset") => ({
  _tag: "Refused",
  reason: { _tag: "Stopped", action },
})

const turns = () =>
  act(async () => {
    for (let turn = 0; turn < 20; turn++) {
      jest.advanceTimersByTime(1)
      await new Promise((done) => {
        realImmediate(done)
      })
    }
  })
const wait = (millis: number) =>
  act(async () => {
    jest.advanceTimersByTime(millis)
  })

const opened = async () => {
  const held: Array<{ tag: string; done: (value: unknown) => void }> = []
  const main = fakeMain(
    (tag) =>
      new Promise((done) => {
        held.push({ tag, done })
      }),
  )
  const scope = Effect.runSync(Scope.make())
  scopes.push(scope)
  const client = await Effect.runPromise(Scope.provide(makeEngineClient(main.bridge), scope))
  const live = makeLiveStore()
  const following = {
    ...followingOf(client, Schema.decodeSync(SessionId)("1b9d6bcd-bbfd-7b2d-9b5d-ab8dfbbd4bed"), {
      document: DOCUMENT,
      settings: Schema.decodeUnknownSync(Settings)(SETTINGS),
    }),
    live,
  }
  const trust = Schema.decodeSync(TrustState)({ trusted: true, hash: HASH })
  const show = (view: BlockView, more: { instructionMode?: boolean } = {}) =>
    act(async () => {
      live.set({
        document: DOCUMENT,
        blocks: new Map([[view.block, view]]),
        shown: new Map(),
        trust,
        ...more,
      })
    })
  const answer = async (tag: string, value: unknown) => {
    const at = held.findIndex((request) => request.tag === tag)
    const request = held[at]
    if (request === undefined) throw new Error(`nothing asked ${tag}`)
    held.splice(at, 1)
    request.done(value)
    await turns()
  }
  return { following, show, answer, asked: () => main.asked.map(({ tag }) => tag) }
}

const Steps = () => {
  const progress = useProgress(DOCUMENT)
  return (
    <>
      <ProgressCount progress={progress} within={({ children }) => children} />
      <NextStep document={DOCUMENT} progress={progress} />
    </>
  )
}

const page = async (view = task()) => {
  const engine = await opened()
  await engine.show(view)
  render(
    <FollowingContext value={engine.following}>
      <Steps />
      <Markdown document={DOCUMENT} runbook="/work/runbook.mdx" session="s-1" />
    </FollowingContext>,
  )
  return engine
}

const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name })
const press = async (name: string) => {
  fireEvent.click(button(name))
  await turns()
}
const strips = () => Array.from(document.querySelectorAll(".block-blockers"))
const lines = () =>
  Array.from(document.querySelectorAll(".block-blockers li"), (li) => li.textContent)
const said = () => Array.from(document.querySelectorAll(".block-said"), (p) => p.textContent)
const heard = (words: string) =>
  screen.queryAllByRole("status").filter((region) => region.textContent?.includes(words))

describe("a step whose sign-in is being checked", () => {
  it("shows no strip for a check that ends within 0.3 s, with Run off and Stop on from the first", async () => {
    const { show } = await page()
    await show(task(CHECKING))
    expect([button("Run").disabled, button("Stop").disabled]).toEqual([true, false])
    await wait(299)
    expect(strips()).toEqual([])
    await show(task(RUNNING))
    await wait(1_000)
    expect(strips()).toEqual([])
    expect(heard("being checked")).toEqual([])
  })

  it("turns Run off and Cancel on for a task with its own form", async () => {
    const { show } = await page(task({ fields: [] }))
    await show(task({ fields: [], ...CHECKING }))
    expect([button("Run").disabled, button("Cancel").disabled]).toEqual([true, false])
  })

  it("shows a slow check in one strip, and says each sign-in once", async () => {
    const { show } = await page()
    await show(task({ ...CHECKING, checkingSignIns: ["azure", "other"] }))
    await wait(300)
    expect(strips()).toHaveLength(1)
    expect(strips()[0]?.textContent).toStartWith("Waiting for:")
    expect(lines()).toEqual(["azure, which is being checked", "other, which is being checked"])
    expect(document.querySelector(".block-blockers li a")?.textContent).toBe("azure")
    expect(document.querySelector(".block-blockers button")).toBeNull()
    await wait(100)
    const whole =
      "Waiting for azure, which is being checked.Waiting for other, which is being checked."
    const [region] = heard("being checked")
    expect(region?.textContent).toBe(whole)
    await show(task({ ...CHECKING, checkingSignIns: ["other"] }))
    expect(lines()).toEqual(["other, which is being checked"])
    expect(region?.textContent).toBe(whole)
    await show(task(RUNNING))
    expect(strips()).toEqual([])
    expect(heard("checked")).toEqual([])
  })

  it("waits 0.3 s again for a later check", async () => {
    const { show } = await page()
    await show(task(CHECKING))
    await wait(300)
    await show(task())
    await show(task(CHECKING))
    await wait(299)
    expect(strips()).toEqual([])
    await wait(1)
    expect(lines()).toEqual(["azure, which is being checked"])
  })

  it("draws the check in the strip of a step that is also blocked", async () => {
    const blocked = {
      status: {
        _tag: "Blocked",
        by: [{ _tag: "WaitingFor", block: "other", capability: "env" }],
      },
    }
    const { show } = await page(task(blocked))
    await show(task({ ...blocked, ...CHECKING }))
    expect(lines()).toEqual(["other to run successfully"])
    await wait(300)
    expect(strips()).toHaveLength(1)
    expect(lines()).toEqual(["other to run successfully", "azure, which is being checked"])
  })

  it("shows nothing in instruction mode", async () => {
    const { show } = await page()
    await show(task(CHECKING), { instructionMode: true })
    await wait(1_000)
    expect(strips()).toEqual([])
  })

  it("keeps the focus on Stop when the check ends and the script begins", async () => {
    const { show } = await page()
    await show(task(CHECKING))
    await wait(300)
    const stop = button("Stop")
    stop.focus()
    await show(task(RUNNING))
    expect(document.activeElement).toBe(stop)
  })

  it("keeps the count and the next step it drew before the check", async () => {
    const { show } = await page()
    const drawn = () => [
      screen.getByTestId("runbook-progress-count").textContent,
      screen.getByRole("button", { name: /next step/i }).getAttribute("aria-label"),
    ]
    const before = drawn()
    await show(task(CHECKING))
    await wait(300)
    expect(strips()).toHaveLength(1)
    expect(drawn()).toEqual(before)
  })
})

describe("a step stopped while its sign-in was checked", () => {
  const stopping = async () => {
    const engine = await page()
    await press("Run")
    await engine.show(task(CHECKING))
    await press("Stop")
    return engine
  }

  it.each([
    ["before", ["CancelBlock", "RunBlock"]],
    ["after", ["RunBlock", "CancelBlock"]],
  ])("says so, with the Cancel answered %s the Run", async (_, order) => {
    const { answer, show } = await stopping()
    for (const tag of order)
      await answer(tag, tag === "RunBlock" ? stoppedBy("cancel") : "cancelled")
    await show(task())
    expect(said()).toEqual([STOPPED])
  })

  it("has the line heard once, from a region drawn before its words", async () => {
    const { answer } = await stopping()
    await answer("RunBlock", stoppedBy("cancel"))
    expect(document.querySelector(".block-said")?.getAttribute("role")).toBeNull()
    expect(heard(STOPPED)).toEqual([])
    await wait(100)
    expect(heard(STOPPED)).toHaveLength(1)
  })

  it("runs again with the line gone, shows the strip after 0.3 s, and stops again", async () => {
    const { answer, show, asked } = await stopping()
    await answer("RunBlock", stoppedBy("cancel"))
    await answer("CancelBlock", "cancelled")
    await show(task())
    expect(said()).toEqual([STOPPED])
    await press("Run")
    expect(said()).toEqual([])
    await show(task(CHECKING))
    expect(strips()).toEqual([])
    await wait(300)
    expect(lines()).toEqual(["azure, which is being checked"])
    await press("Stop")
    expect(asked()).toEqual(["RunBlock", "CancelBlock", "RunBlock", "CancelBlock"])
    await answer("CancelBlock", "cancelled")
    await answer("RunBlock", stoppedBy("cancel"))
    await show(task())
    expect(said()).toEqual([STOPPED])
    expect(strips()).toEqual([])
  })

  it.each([
    ["before", ["ResetBlock", "RunBlock"]],
    ["after", ["RunBlock", "ResetBlock"]],
  ])("leaves no line after a reset answered %s the Run", async (_, order) => {
    const done = {
      status: { _tag: "Done", outcome: "success" },
      labels: { run: "Run", running: "Running", reset: "Reset" },
    }
    const { answer, show } = await page(task({ ...done, actions: ["run", "reset"] }))
    await press("Run")
    await press("Run")
    await answer("RunBlock", stoppedBy("cancel"))
    expect(said()).toEqual([STOPPED])
    await show(task({ ...done, ...CHECKING, actions: ["cancel", "reset"] }))
    await press("Reset")
    expect(said()).toEqual([])
    for (const tag of order) await answer(tag, tag === "RunBlock" ? stoppedBy("reset") : "reset")
    await show(task())
    expect(said()).toEqual([])
  })

  it("says a second Run is already running", async () => {
    const { answer } = await page()
    await press("Run")
    await press("Run")
    await answer("RunBlock", stoppedBy("reset"))
    await answer("RunBlock", { _tag: "Refused", reason: { _tag: "AlreadyRunning" } })
    expect(said()).toEqual(["It is already running."])
  })

  it.each([
    ["cancel", [STOPPED]],
    ["reset", []],
  ] as const)("puts what a %s did to an approved run under the step", async (action, line) => {
    const approval = { block: "deploy", approval: "a-1", action: "run" }
    const { answer, show } = await page(task({ approval }))
    await press("Approve")
    await show(task(CHECKING))
    await answer("ResolveApproval", stoppedBy(action))
    await show(task())
    expect(said()).toEqual([...line])
    expect(document.querySelector(".block-approval")).toBeNull()
  })
})
