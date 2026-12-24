import { describe, expect, it } from "bun:test"
import { Effect, Fiber, Schema, type Scope } from "effect"
import { NextFilesVersion } from "@runbooks/core/protocol"
import { fails } from "./fakeMain.ts"
import {
  APPROVAL,
  blockId,
  type Engine,
  SESSION,
  heldEngine,
  SETTLE,
} from "./test-utils/heldMain.ts"

const refused = (reason: unknown) => ({ _tag: "Refused", reason })

const waitingFor = (block: string, capability = "values") => ({
  _tag: "WaitingFor",
  block,
  capability,
})
const blockedBy = (...by: ReadonlyArray<unknown>) => ({ _tag: "Blocked", by })

const stepView = (block: string, status: unknown) => ({
  block,
  tag: "Example",
  class: "task",
  status,
  actions: [],
  sequence: 1,
  instruction: [],
  outputs: {},
})

const IDLE = { _tag: "Idle" }
const NOT_SUBMITTED = refused({ _tag: "NeedsInput", fields: ["Name"] })
const SUBMITTED = { _tag: "Submitted" }
const WAITING = "It didn't run: it is waiting, as it says above."

interface Subject {
  readonly name: string
  readonly block: string
  /** How main knows the request. */
  readonly asked: string
  readonly start: string
  /** Makes the request and gives what the window says of its answer. */
  readonly press: (
    engine: Engine,
  ) => Effect.Effect<Effect.Effect<string | undefined>, never, Scope.Scope>
}

const said = (
  name: string,
  block: string,
  asked: string,
  start: string,
  request: (engine: Engine) => Effect.Effect<string | undefined>,
): Subject => ({
  name,
  block,
  asked,
  start,
  press: (engine) => Effect.map(engine.ask(request(engine)), Fiber.join),
})

const RUN = said("a run", "a", "RunBlock a", "It didn't run", ({ following }) =>
  following.act(blockId("a"), { _tag: "RunBlock" }),
)

const SUBJECTS: ReadonlyArray<Subject> = [
  RUN,
  said("a Submit", "owner", "RunBlock owner", "It wasn't submitted", ({ following }) =>
    following.act(blockId("owner"), { _tag: "RunBlock" }),
  ),
  said("an approval", "b", "ResolveApproval", "It didn't run", ({ following }) =>
    Effect.suspend(() => {
      let line: string | undefined
      return Effect.map(
        following.resolve(blockId("b"), APPROVAL, true, (stopped) => {
          line = stopped
        }),
        () => line,
      )
    }),
  ),
  said("accepted files", "c", "AcceptNextFiles c", "It didn't run", ({ following }) =>
    following.act(blockId("c"), {
      _tag: "AcceptNextFiles",
      nextFilesVersion: Schema.decodeSync(NextFilesVersion)("0".repeat(32)),
      files: ["out.txt"],
    }),
  ),
]

interface Behind {
  /** What each followed Submit answered, in the order pressed. */
  readonly submits: ReadonlyArray<readonly ["config" | "size", unknown]>
  /** What the request answered. */
  readonly answer: unknown
  /** What main answers the window's read of the step; none where it must not be asked for one. */
  readonly step?: unknown
}

const lineFor = async (subject: Subject, { submits, answer, step }: Behind) => {
  let line: string | undefined
  await Effect.runPromise(
    heldEngine((engine) =>
      Effect.gen(function* () {
        for (const [form] of submits)
          yield* engine.ask(engine.following.act(blockId(form), { _tag: "RunBlock" }))
        const saying = yield* subject.press(engine)
        yield* SETTLE
        for (const [form, result] of submits) yield* engine.answer(`RunBlock ${form}`, result)
        yield* engine.answer(subject.asked, answer)
        const read = `GetBlock ${subject.block}`
        expect(engine.sent().filter((name) => name === read)).toEqual(
          step === undefined ? [] : [read],
        )
        if (step !== undefined) yield* engine.answer(read, step)
        line = yield* saying
      }),
    ),
  )
  return line
}

const ONE: Behind["submits"] = [["config", NOT_SUBMITTED]]
const TWO: Behind["submits"] = [
  ["config", NOT_SUBMITTED],
  ["size", NOT_SUBMITTED],
]
const ONE_UNSAID: Behind["submits"] = [["config", SUBMITTED]]
const TWO_UNSAID: Behind["submits"] = [
  ["config", SUBMITTED],
  ["size", SUBMITTED],
]

describe("what the window says of a request behind a Submit that didn't go through", () => {
  for (const subject of SUBJECTS) {
    const blocked = (...forms: ReadonlyArray<string>) =>
      refused(blockedBy(...forms.map((form) => waitingFor(form))))
    const view = stepView(subject.block, IDLE)

    it(`${subject.name}, one form that has a line of its own`, async () => {
      expect(await lineFor(subject, { submits: ONE, answer: blocked("config") })).toBe(
        `${subject.start}: config wasn't submitted. The form says why. Submit it, then try again.`,
      )
    })

    it(`${subject.name}, two forms that have lines of their own`, async () => {
      expect(await lineFor(subject, { submits: TWO, answer: blocked("config", "size") })).toBe(
        `${subject.start}: config, size weren't submitted. The forms say why. Submit them, then try again.`,
      )
    })

    it(`${subject.name}, one form with no line`, async () => {
      expect(
        await lineFor(subject, { submits: ONE_UNSAID, answer: blocked("config"), step: view }),
      ).toBe(`${subject.start}: config wasn't submitted. Submit it, then try again.`)
    })

    it(`${subject.name}, two forms with no line`, async () => {
      expect(
        await lineFor(subject, {
          submits: TWO_UNSAID,
          answer: blocked("config", "size"),
          step: view,
        }),
      ).toBe(`${subject.start}: config, size weren't submitted. Submit them, then try again.`)
    })
  }

  it("names only the followed forms that have a line of their own, where some have", async () => {
    expect(
      await lineFor(RUN, {
        submits: [
          ["config", SUBMITTED],
          ["size", NOT_SUBMITTED],
        ],
        answer: refused(blockedBy(waitingFor("config"), waitingFor("size"))),
      }),
    ).toBe("It didn't run: size wasn't submitted. The form says why. Submit it, then try again.")
  })

  it("says it is waiting where the step, read again, still waits for that form's values", async () => {
    expect(
      await lineFor(RUN, {
        submits: ONE_UNSAID,
        answer: refused(blockedBy(waitingFor("config"))),
        step: stepView("a", blockedBy(waitingFor("config"))),
      }),
    ).toBe(WAITING)
  })

  it("says it is waiting where the step, read again, waits for that form's changes to be submitted", async () => {
    expect(
      await lineFor(RUN, {
        submits: ONE_UNSAID,
        answer: refused(blockedBy(waitingFor("config"))),
        step: stepView("a", blockedBy({ _tag: "Unsubmitted", block: "config" })),
      }),
    ).toBe(WAITING)
  })

  it("says it is waiting where the step that has run, read again, says it waits for that form's Submit", async () => {
    const done = stepView("a", { _tag: "Done", outcome: "success" })
    const after = (form: string) =>
      lineFor(RUN, {
        submits: ONE_UNSAID,
        answer: refused(blockedBy(waitingFor("config"))),
        step: { ...done, waitsForSubmit: [{ _tag: "Unsubmitted", block: form }] },
      })
    expect([await after("config"), await after("size")]).toEqual([
      WAITING,
      "It didn't run: config wasn't submitted. Submit it, then try again.",
    ])
  })

  it("says it is waiting where the read of the step fails", async () => {
    expect(
      await lineFor(RUN, {
        submits: ONE_UNSAID,
        answer: refused(blockedBy(waitingFor("config"))),
        step: fails({ _tag: "UnknownBlock", session: SESSION, block: "a" }),
      }),
    ).toBe(WAITING)
  })

  for (const [what, by] of [
    ["a form it didn't follow", [waitingFor("size")]],
    ["something besides the followed form", [waitingFor("config"), waitingFor("g", "run")]],
    ["the followed form's run", [waitingFor("config", "run")]],
  ] as const)
    it(`keeps the usual line where the run is blocked by ${what}`, async () => {
      expect(await lineFor(RUN, { submits: ONE, answer: refused(blockedBy(...by)) })).toBe(WAITING)
    })

  for (const subject of SUBJECTS)
    it(`says of ${subject.name} refused ValueChanged that a value changed while it was waiting`, async () => {
      expect(
        await lineFor(subject, { submits: [], answer: refused({ _tag: "ValueChanged" }) }),
      ).toBe(
        `${subject.start}: a value it uses changed while it was waiting. Check the values, then try again.`,
      )
    })
})
