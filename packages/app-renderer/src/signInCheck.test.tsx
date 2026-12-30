import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from "bun:test"
import { Effect, Exit, Schema, Scope } from "effect"
import { BlockView, DocumentView, SessionId, Settings, TrustState } from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { fails, fakeMain } from "./fakeMain.ts"
import { makeLiveStore } from "./live.ts"
import { installDom } from "./testDom.ts"
import { SETTINGS } from "./test-utils/settings.ts"
import { withCanRun } from "./test-utils/canRun.ts"
import { stateOf } from "./test-utils/parts.ts"
import { seenAs } from "./test-utils/seenAs.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { FollowingContext, followingOf, formLocked, useDocument } = await import("./following.ts")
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
    children: [0, 1, 2, 3].map((index) => ({ type: "block", index, children: [] })),
  },
  blocks: [
    placed(0, "deploy", "task"),
    placed(1, "azure", "credential"),
    placed(2, "other", "credential"),
    placed(3, "gcp", "credential"),
  ],
  warnings: [],
})

const task = (fields: Record<string, unknown> = {}) =>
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

const CHECKING = { actions: ["cancel"], checkingSignIns: ["azure"] }
const AGENT = { actions: ["run", "cancel"], checkingSignIns: ["azure"] }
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

/** `followed` sets the store the window itself reads, so that a run's release can see it. */
const opened = async (document = DOCUMENT, followed = false) => {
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
  const made = followingOf(
    client,
    Schema.decodeSync(SessionId)("1b9d6bcd-bbfd-7b2d-9b5d-ab8dfbbd4bed"),
    {
      document,
      settings: Schema.decodeUnknownSync(Settings)(SETTINGS),
    },
  )
  const live = followed ? (made.live as ReturnType<typeof makeLiveStore>) : makeLiveStore()
  const following = { ...made, live }
  const trust = Schema.decodeSync(TrustState)({ trusted: true, hash: HASH })
  const show = (view: BlockView, more: { instructionMode?: boolean; ended?: string } = {}) =>
    act(async () => {
      live.set({
        document,
        blocks: new Map([[view.block, view]]),
        shown: new Map(),
        trust,
        ...more,
      })
    })
  const answer = async (tag: string, value: unknown, which: "first" | "last" = "first") => {
    const tags = held.map((request) => request.tag)
    const at = which === "first" ? tags.indexOf(tag) : tags.lastIndexOf(tag)
    const request = held[at]
    if (request === undefined) throw new Error(`nothing asked ${tag}`)
    held.splice(at, 1)
    request.done(value)
    await turns()
  }
  return {
    following,
    live,
    show,
    answer,
    asked: () => main.asked.map(({ tag }) => tag),
    payloads: () => main.asked.map(({ payload }) => payload),
  }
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

const page = async (view = task(), followed = false) => {
  const engine = await opened(DOCUMENT, followed)
  await engine.show(view)
  render(
    <FollowingContext value={engine.following}>
      <Steps />
      <Markdown document={DOCUMENT} runbook="/work/runbook.mdx" session="s-1" />
    </FollowingContext>,
  )
  return engine
}

const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", seenAs(name))
const press = async (name: string) => {
  fireEvent.click(button(name))
  await turns()
}
const strips = () => screen.queryAllByTestId("block-blockers")
const lines = () =>
  strips().flatMap((strip) => Array.from(strip.querySelectorAll("li"), (li) => li.textContent))
const said = () => screen.queryAllByTestId("block-said").map((p) => p.textContent)
const heard = (words: string) =>
  screen.queryAllByRole("status").filter((region) => region.textContent?.includes(words))

describe("a step whose sign-in is being checked", () => {
  it("shows no strip for a check that ends within 0.3 s, with Run off and Stop on from the first", async () => {
    const { show } = await page()
    await show(task(CHECKING))
    expect([stateOf(button("Run")), stateOf(button("Stop"))]).toEqual(["off", "on"])
    await wait(299)
    expect(strips()).toEqual([])
    await show(task(RUNNING))
    await wait(1_000)
    expect(strips()).toEqual([])
    expect(heard("being checked")).toEqual([])
  })

  it("keeps the run button, its words and the focus on it through the check and the run", async () => {
    const before = {
      status: { _tag: "Done", outcome: "success" },
      labels: { run: "Verify", running: "Verifying", again: "Verify again" },
    }
    const { show } = await page(task(before))
    const run = button("Verify again")
    run.focus()
    for (const phase of [CHECKING, RUNNING]) {
      await show(task({ ...before, ...phase }))
      await wait(300)
      expect(button("Verify again")).toBe(run)
      expect(document.activeElement).toBe(run)
      expect(stateOf(run)).toBe("off")
    }
  })

  it("turns Run off and Stop on for a task with its own form", async () => {
    const { show } = await page(task({ fields: [] }))
    await show(task({ fields: [], ...CHECKING }))
    expect([stateOf(button("Run")), stateOf(button("Stop"))]).toEqual(["off", "on"])
  })

  it("shows a slow check in one strip, and says each sign-in once", async () => {
    const { show } = await page()
    await show(task({ ...CHECKING, checkingSignIns: ["azure", "other"] }))
    await wait(300)
    expect(strips()).toHaveLength(1)
    expect(strips()[0]?.textContent).toStartWith("Waiting for:")
    expect(lines()).toEqual(["azure, which is being checked", "other, which is being checked"])
    expect(strips()[0]?.querySelector("li a")?.textContent).toBe("azure")
    expect(strips()[0]?.querySelector("button") ?? null).toBeNull()
    await wait(100)
    const whole =
      "Waiting for azure, which is being checked.Waiting for other, which is being checked."
    const [region] = heard("being checked")
    expect(region?.textContent).toBe(whole)
    await show(task({ ...CHECKING, checkingSignIns: ["other"] }))
    expect(lines()).toEqual(["Waiting for other, which is being checked."])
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
    expect(lines()).toEqual(["Waiting for azure, which is being checked."])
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
    expect(lines()).toEqual(["Waiting for other to be done."])
    await wait(300)
    expect(strips()).toHaveLength(1)
    expect(lines()).toEqual(["other to be done", "azure, which is being checked"])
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

describe("a step whose sign-in is being checked for an agent's run", () => {
  const sentence = (names: string) => `An AI agent asks to run this block. Checking ${names} first.`

  it.each([
    [["azure"], "azure"],
    [["azure", "other"], "azure and other"],
    [["azure", "other", "gcp"], "azure, other and gcp"],
  ])("says after 0.3 s that it checks %p first, with Run and Stop on", async (signIns, names) => {
    const { show } = await page()
    await show(task({ ...AGENT, checkingSignIns: signIns }))
    expect([stateOf(button("Run")), stateOf(button("Stop"))]).toEqual(["on", "on"])
    await wait(299)
    expect(strips()).toEqual([])
    expect(heard("first")).toEqual([])
    await wait(1)
    expect(strips().map((strip) => strip.textContent)).toEqual([sentence(names)])
    expect(Array.from(strips()[0]!.querySelectorAll("a"), (a) => a.textContent)).toEqual(signIns)
    await wait(100)
    expect(heard("first").map((region) => region.textContent)).toEqual([sentence(names)])
  })

  it("draws the sign-ins still checked, and says nothing more", async () => {
    const { show } = await page()
    await show(task({ ...AGENT, checkingSignIns: ["azure", "other"] }))
    await wait(300)
    await wait(100)
    await show(task({ ...AGENT, checkingSignIns: ["other"] }))
    expect(strips()[0]?.textContent).toBe(sentence("other"))
    expect(heard("first")[0]?.textContent).toBe(sentence("azure and other"))
    await show(task())
    expect(strips()).toEqual([])
    expect(heard("first")).toEqual([])
  })

  it("keeps Run and Stop on for a task with its own form", async () => {
    const { show } = await page(task({ fields: [] }))
    await show(task({ fields: [], ...AGENT }))
    expect([stateOf(button("Run")), stateOf(button("Stop"))]).toEqual(["on", "on"])
  })

  it("takes a press of Run, then draws the check of the person's own run", async () => {
    const { show, asked } = await page()
    await show(task(AGENT))
    await wait(300)
    await press("Run")
    expect(asked()).toEqual(["RunBlock"])
    await show(task(CHECKING))
    expect(stateOf(button("Run"))).toBe("off")
    expect(lines()).toEqual(["Waiting for azure, which is being checked."])
    expect(heard("first")).toEqual([])
    await wait(100)
    expect(heard("being checked").map((region) => region.textContent)).toEqual([
      "Waiting for azure, which is being checked.",
    ])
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
    expect(screen.getByTestId("block-said").getAttribute("role")).toBeNull()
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
    expect(lines()).toEqual(["Waiting for azure, which is being checked."])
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
    await press("Reset")
    expect(said()).toEqual([])
    await show(task({ ...done, ...CHECKING, actions: ["cancel", "reset"] }))
    expect(screen.queryByRole("button", seenAs("Reset"))).toBeNull()
    for (const tag of order) await answer(tag, tag === "RunBlock" ? stoppedBy("reset") : "reset")
    await show(task())
    expect(said()).toEqual([])
  })

  it.each([
    ["Run", "RunBlock", {}],
    [
      "Approve",
      "ResolveApproval",
      { approval: { block: "deploy", approval: "a-1", action: "run" } },
    ],
  ])("keeps what a Stop said when %s is answered after it", async (name, tag, more) => {
    const { answer, show } = await page(task(more))
    await press(name)
    await show(task(CHECKING))
    await press("Stop")
    await answer("CancelBlock", "notRunning")
    const line = "It wasn't running, so nothing was stopped."
    expect(said()).toEqual([line])
    await answer(tag, { _tag: "Refused", reason: { _tag: "AlreadyRunning" } })
    expect(said()).toEqual([line])
  })

  it("says a second Run is already running", async () => {
    const { answer } = await page()
    await press("Run")
    await press("Run")
    await answer("RunBlock", stoppedBy("reset"))
    await answer("RunBlock", { _tag: "Refused", reason: { _tag: "AlreadyRunning" } })
    expect(said()).toEqual(["It is already running."])
  })

  const PRESSES = {
    Run: { tag: "RunBlock", started: { _tag: "Started", run: "run-1" } },
    Approve: { tag: "ResolveApproval", started: undefined },
  }

  it.each([
    ["Run", "Run", "refused", [STOPPED]],
    ["Run", "Run", "started", []],
    ["Run", "Approve", "refused", [STOPPED]],
    ["Run", "Approve", "started", []],
    ["Approve", "Run", "refused", [STOPPED]],
    ["Approve", "Run", "started", []],
  ] as const)(
    "takes the answer to %s, pressed before %s and answered after it, when it %s",
    async (first, second, outcome, line) => {
      const approval = { block: "deploy", approval: "a-1", action: "run" }
      const views = first === "Run" && second === "Run" ? {} : { approval }
      const { answer } = await page(task(views))
      await press(first)
      await press(second)
      const refusal = { _tag: "Refused", reason: { _tag: "AlreadyRunning" } }
      await answer(PRESSES[second].tag, refusal, "last")
      expect(said()).toEqual(["It is already running."])
      const { tag, started } = PRESSES[first]
      await answer(tag, outcome === "refused" ? stoppedBy("cancel") : started)
      expect(said()).toEqual([...line])
    },
  )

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
    expect(screen.queryByRole("region", { name: "An agent's request" })).toBeNull()
  })

  it("sends and says nothing for a second press on Stop, and stops again after one that failed", async () => {
    const { answer, asked } = await page(task(RUNNING))
    await press("Stop")
    await press("Stop")
    expect(asked()).toEqual(["CancelBlock"])
    expect(said()).toEqual([])
    await answer(
      "CancelBlock",
      fails({
        _tag: "UnknownBlock",
        session: "1b9d6bcd-bbfd-7b2d-9b5d-ab8dfbbd4bed",
        block: "deploy",
      }),
    )
    expect(said()).toEqual(["The engine has no block deploy in this runbook's session."])
    await press("Stop")
    expect(asked()).toEqual(["CancelBlock", "CancelBlock"])
    expect(said()).toEqual([])
  })
})

const blockId = Schema.decodeSync(BlockView.members[0].fields.block)

/** A sign-in's action is held behind an entry, so what is pressed next is held behind it. */
const holdSignOut = async ({ following }: Awaited<ReturnType<typeof opened>>) => {
  Effect.runFork(following.enter(blockId("other"), {}))
  Effect.runFork(
    following.act(blockId("azure"), { _tag: "ActOnCredential", action: { _tag: "SignOut" } }),
  )
  await turns()
}

const ENTERED = { errors: {}, rejected: {}, unreviewed: [] }

const DRIFTING = {
  instruction: (text: string) => [{ kind: "code", language: "sh", code: text }],
  title: (text: string) => text,
  viewData: (text: string) => ({ _tag: "Read", data: text }),
  log: (text: string) => ({ run: "run-1", offset: text.length, total: 400, lines: [] }),
}

const reading = (field: keyof typeof DRIFTING, text: string, sequence: number) => ({
  sequence,
  [field]: DRIFTING[field](text),
})

describe("a step whose run waits behind a sign-in's action", () => {
  const held = async (view = task()) => {
    const engine = await page(view, true)
    await holdSignOut(engine)
    await press("Run")
    return engine
  }

  it("shows nothing for 0.3 s, then names the sign-in and offers Stop for Run", async () => {
    const { following } = await held()
    expect(formLocked(following, { id: blockId("deploy") })).toBe(true)
    await wait(270)
    expect(lines()).toEqual([])
    await wait(30)
    expect(strips().length).toBe(1)
    expect(strips()[0]?.textContent).toStartWith("Waiting for azure to be done.")
    expect(lines()).toEqual(["Waiting for azure to be done."])
    expect([stateOf(button("Run")), stateOf(button("Stop"))]).toEqual(["off", "on"])
  })

  it("lists a sign-in the box already has once", async () => {
    const waiting = task({
      waitsForSubmit: [{ _tag: "WaitingFor", block: "azure", capability: "env" }],
    })
    await held(waiting)
    await wait(300)
    expect(lines()).toEqual(["Waiting for azure to be done."])
  })

  it.each(["instruction", "title", "viewData", "log"] as const)(
    "keeps the box after a Stop until the run is answered, whatever %s is read",
    async (field) => {
      const { following, answer, asked } = await held(task(reading(field, "eu", 3)))
      await wait(300)
      await press("Stop")
      expect(asked()).toEqual(["SetValues", "ActOnCredential", "RunBlock", "CancelBlock"])
      expect(lines()).toEqual(["Waiting for azure to be done."])
      expect(said()).toEqual([])
      expect(formLocked(following, { id: blockId("deploy") })).toBe(true)
      await answer("RunBlock", stoppedBy("cancel"))
      expect(said()).toEqual([STOPPED])
      expect(formLocked(following, { id: blockId("deploy") })).toBe(false)
      await answer("GetBlock", task(reading(field, "us-east", 5)))
      expect(lines()).toEqual([])
      expect(stateOf(button("Run"))).toBe("on")
      await answer("CancelBlock", "cancelled")
      expect(said()).toEqual([STOPPED])
    },
  )

  it.each([
    ["finds no such request", fails({ _tag: "UnknownApproval", approval: "a-1" })],
    ["is taken", null],
  ])("keeps the box when an approved Stop %s and the run is unanswered", async (_, value) => {
    const approval = { block: "deploy", approval: "a-1", action: "cancel" }
    const { answer } = await held(task({ approval }))
    await wait(300)
    await press("Approve")
    await answer("ResolveApproval", value)
    expect(lines()).toEqual(["Waiting for azure to be done."])
  })

  it("keeps the box, with the failure's line, when a Stop fails", async () => {
    const { answer } = await held()
    await wait(300)
    await press("Stop")
    await answer(
      "CancelBlock",
      fails({
        _tag: "UnknownBlock",
        session: "1b9d6bcd-bbfd-7b2d-9b5d-ab8dfbbd4bed",
        block: "deploy",
      }),
    )
    expect(said()).toHaveLength(1)
    expect(lines()).toEqual(["Waiting for azure to be done."])
  })

  it.each(["instruction", "title", "viewData"] as const)(
    "keeps the box after a Reset until the run is answered, whatever %s is read",
    async (field) => {
      const done = {
        status: { _tag: "Done", outcome: "success" },
        labels: { run: "Run", running: "Running", reset: "Reset" },
        actions: ["run", "reset"],
      }
      const { answer } = await held(task({ ...done, ...reading(field, "eu", 3) }))
      await press("Reset")
      await wait(300)
      await answer("ResetBlock", "reset")
      expect(lines()).toEqual(["Waiting for azure to be done."])
      await answer("RunBlock", stoppedBy("reset"))
      await answer("GetBlock", task({ ...done, ...reading(field, "us-east", 5) }))
      await answer("GetBlock", task({ ...done, ...reading(field, "us-east", 5) }))
      expect(lines()).toEqual([])
      expect(stateOf(button("Run"))).toBe("on")
      expect(said()).toEqual([])
    },
  )

  it.each([
    ["Running", RUNNING, []],
    ["being checked", CHECKING, ["Waiting for azure, which is being checked."]],
  ])("never shows its box when the run is sent within 0.3 s and is %s", async (_, next, own) => {
    const { answer, show, asked } = await held()
    expect(asked()).toEqual(["SetValues", "ActOnCredential", "RunBlock"])
    await answer("SetValues", ENTERED)
    await show(task(next))
    await wait(1_000)
    expect(lines()).toEqual([...own])
  })

  it("makes no entry and reads nothing more for a run that waited for no sign-in", async () => {
    const { following, answer, asked } = await page(task(), true)
    await press("Run")
    expect(following.pressed.held.get().size).toBe(0)
    await answer("RunBlock", { _tag: "Refused", reason: { _tag: "AlreadyRunning" } })
    expect(asked()).toEqual(["RunBlock"])
  })
})

describe("a held run that was sent", () => {
  const at = (sequence: number, more: Record<string, unknown> = {}) => task({ sequence, ...more })
  const sent = async () => {
    const engine = await page(at(3), true)
    await holdSignOut(engine)
    await press("Run")
    await wait(300)
    await engine.answer("SetValues", ENTERED)
    return engine
  }
  const answeredRun = async () => {
    const engine = await sent()
    expect(strips().length).toBe(1)
    await engine.answer("RunBlock", { _tag: "Refused", reason: { _tag: "AlreadyRunning" } })
    expect(strips().length).toBe(1)
    return engine
  }

  it("keeps the box until the window's view is as new as one read after the answer", async () => {
    const { answer, show } = await answeredRun()
    await answer("GetBlock", at(5, RUNNING))
    await show(at(4))
    expect(lines()).toEqual(["Waiting for azure to be done."])
    await show(at(5, { actions: ["run", "reset"] }))
    expect(lines()).toEqual([])
    expect(stateOf(button("Run"))).toBe("on")
  })

  it("takes the box away for a view that shows what was read, though its number is behind", async () => {
    const { answer } = await answeredRun()
    await answer("GetBlock", at(9))
    expect(lines()).toEqual([])
  })

  it("takes the box away when the read fails", async () => {
    const { answer } = await answeredRun()
    await answer(
      "GetBlock",
      fails({
        _tag: "UnknownBlock",
        session: "1b9d6bcd-bbfd-7b2d-9b5d-ab8dfbbd4bed",
        block: "deploy",
      }),
    )
    expect(lines()).toEqual([])
  })

  it.each([
    [
      "the block is gone",
      (engine: Awaited<ReturnType<typeof sent>>) => engine.show(at(1, { block: "gone" })),
    ],
    [
      "the session ended",
      (engine: Awaited<ReturnType<typeof sent>>) => engine.show(at(3), { ended: "Closed." }),
    ],
  ])("drops the entry when %s", async (_, change) => {
    const engine = await answeredRun()
    await engine.answer("GetBlock", at(9, RUNNING))
    expect(engine.following.pressed.held.get().size).toBe(1)
    await change(engine)
    expect(engine.following.pressed.held.get().size).toBe(0)
  })

  it("shows the engine's own words once the view no longer offers Run", async () => {
    const { show } = await sent()
    await show(
      at(4, {
        status: {
          _tag: "Blocked",
          by: [{ _tag: "WaitingFor", block: "azure", capability: "env" }],
        },
        actions: [],
      }),
    )
    expect(lines()).toEqual(["Waiting for azure to be done."])
    expect(stateOf(button("Run"))).toBe("off")
    expect(screen.queryByRole("button", seenAs("Stop"))).toBeNull()
  })
})

const WITH_FORM = (before: boolean) =>
  Schema.decodeUnknownSync(DocumentView)({
    hash: HASH,
    tree: {
      type: "root",
      children: (before ? [0, 1, 2, 3] : [0, 1, 2]).map((index) => ({
        type: "block",
        index,
        children: [],
      })),
    },
    blocks: [...(before ? ["added"] : []), "config", "azure", "other"].map((id, index) => ({
      ...placed(index, id, id === "config" || id === "added" ? "form" : "credential"),
      effects: [],
    })),
    warnings: [],
  })

const FORM = Schema.decodeUnknownSync(BlockView)(
  withCanRun({
    block: "config",
    tag: "Example",
    class: "form",
    status: { _tag: "Idle" },
    actions: ["run", "setValues"],
    outputs: {},
    fields: [
      {
        name: "region",
        type: "string",
        description: { type: "root", children: [] },
        required: false,
        sensitive: false,
        validations: [],
        reviewed: false,
        linkedDefault: false,
        unresolved: [],
        value: { _tag: "Shown", value: "eu" },
      },
    ],
  }),
)

describe("what is typed while a sign-in's action waits", () => {
  const typing = async () => {
    const engine = await opened(WITH_FORM(false), true)
    await engine.show(FORM)
    const Shown = () => {
      const document = useDocument()
      return document === undefined ? null : (
        <Markdown document={document} runbook="/work/runbook.mdx" session="s-1" />
      )
    }
    render(
      <FollowingContext value={engine.following}>
        <Shown />
      </FollowingContext>,
    )
    await holdSignOut(engine)
    const field = () => screen.getByRole<HTMLInputElement>("textbox")
    fireEvent.change(field(), { target: { value: "us-east" } })
    await turns()
    return { ...engine, field }
  }
  const entered = [
    { block: "other", values: {} },
    { block: "config", values: { region: "us-east" } },
  ]
  const sentValues = (engine: Awaited<ReturnType<typeof typing>>) =>
    engine.payloads().filter((_, at) => engine.asked()[at] === "SetValues")

  it("stands in the field at once and all through the wait, and is sent at once", async () => {
    const engine = await typing()
    expect(engine.field().value).toBe("us-east")
    expect(engine.asked()).toEqual(["SetValues", "ActOnCredential", "SetValues"])
    expect(sentValues(engine)).toMatchObject(entered)
    await wait(5_000)
    await engine.answer("SetValues", ENTERED)
    expect(engine.field().value).toBe("us-east")
  })
})
