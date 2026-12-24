import { describe, expect, it } from "bun:test"
import { Effect, Fiber, Schema, type Scope } from "effect"
import { DocumentView, NextFilesVersion } from "@runbooks/core/protocol"
import { APPROVAL, blockId, type Engine, heldEngine, SETTLE } from "./test-utils/heldMain.ts"
import type { makeLiveStore } from "./live.ts"
import { quickTimers } from "./test-utils/quickTimers.ts"
quickTimers()

const refused = (reason: unknown) => ({ _tag: "Refused", reason })

const waitingFor = (block: string, capability = "values") => ({
  _tag: "WaitingFor",
  block,
  capability,
})
const blockedBy = (...by: ReadonlyArray<unknown>) => ({ _tag: "Blocked", by })

const NOT_SUBMITTED = refused({ _tag: "NeedsInput", fields: ["Name"] })
const SUBMITTED = { _tag: "Submitted" }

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
  /** The document on screen by then, where it is no longer the one the session opened. */
  readonly drawn?: DocumentView
}

const lineFor = async (subject: Subject, { submits, answer, drawn }: Behind) => {
  let line: string | undefined
  await Effect.runPromise(
    heldEngine((engine) =>
      Effect.gen(function* () {
        for (const [form] of submits)
          yield* engine.ask(engine.following.act(blockId(form), { _tag: "RunBlock" }))
        const saying = yield* subject.press(engine)
        yield* SETTLE
        for (const [form, result] of submits) yield* engine.answer(`RunBlock ${form}`, result)
        if (drawn !== undefined) {
          const live = engine.following.live as ReturnType<typeof makeLiveStore>
          live.set({ ...live.get(), document: drawn })
        }
        yield* engine.answer(subject.asked, answer)
        expect(engine.sent().filter((name) => name.startsWith("GetBlock"))).toEqual([])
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
      expect(await lineFor(subject, { submits: ONE_UNSAID, answer: blocked("config") })).toBe(
        `${subject.start}: it was waiting for values in config.`,
      )
    })

    it(`${subject.name}, two forms with no line`, async () => {
      expect(
        await lineFor(subject, { submits: TWO_UNSAID, answer: blocked("config", "size") }),
      ).toBe(`${subject.start}: it was waiting for values in config, and for 1 more step.`)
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

  for (const [what, by, line] of [
    ["a form it didn't follow", [waitingFor("size")], "it was waiting for values in size."],
    [
      "something besides the followed form",
      [waitingFor("config"), waitingFor("g", "run")],
      "it was waiting for values in config, and for 1 more step.",
    ],
    [
      "the followed form's run",
      [waitingFor("config", "run")],
      "it was waiting for config to run successfully.",
    ],
  ] as const)
    it(`says what it waited for where the run is blocked by ${what}`, async () => {
      expect(await lineFor(RUN, { submits: ONE, answer: refused(blockedBy(...by)) })).toBe(
        `It didn't run: ${line}`,
      )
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

const INVISIBLE = String.fromCodePoint(0x200b)

const documentOf = (blocks: ReadonlyArray<readonly [id: string, step: boolean]>): DocumentView =>
  Schema.decodeUnknownSync(DocumentView)({
    hash: `sha256:${"1".repeat(64)}`,
    tree: { type: "root", children: [] },
    blocks: blocks.map(([id, step], index) => ({
      _tag: "Configured",
      index,
      id,
      tag: "Example",
      block: "Example",
      class: step ? "task" : "form",
      span: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
      step,
      ...(step ? {} : { nestedIn: index - 1 }),
      effects: [],
    })),
    warnings: [],
  })

const emptyInput = (block: string, input: string) => ({ _tag: "EmptyInput", block, input })
const unsubmitted = (block: string) => ({ _tag: "Unsubmitted", block })
const UNTRUSTED = { _tag: "Untrusted" }

const ROWS: ReadonlyArray<
  readonly [what: string, by: ReadonlyArray<unknown>, line: string, drawn?: DocumentView]
> = [
  ["a run", [waitingFor("a", "run")], "it was waiting for a to run successfully."],
  ["an environment", [waitingFor("a", "env")], "it was waiting for a to run successfully."],
  ["a Git sign-in", [waitingFor("a", "git-credential")], "it was waiting for a to sign in to Git."],
  [
    "a repository",
    [waitingFor("a", "repository")],
    "it was waiting for a to clone its repository.",
  ],
  ["a form's values", [waitingFor("config")], "it was waiting for values in config."],
  ["an empty field", [emptyInput("config", "Region")], "it was waiting for Region in config."],
  [
    "a target",
    [{ _tag: "TargetUnreachable", block: "a", role: "prod" }],
    "it was waiting for a to reach the prod target.",
  ],
  [
    "a block that runs alone",
    [{ _tag: "Exclusive", block: "a", runsAlone: "running" }],
    "it was waiting for a to finish.",
  ],
  ["unsubmitted changes", [unsubmitted("config")], "config has changes that aren't submitted."],
  [
    "trust, listed last",
    [waitingFor("config"), waitingFor("a", "run"), UNTRUSTED],
    "nothing runs until you trust this runbook.",
  ],
  [
    "three blocks out of the runbook's order",
    [waitingFor("b", "run"), waitingFor("a", "run"), waitingFor("config")],
    "it was waiting for values in config, and for 2 more steps.",
  ],
  [
    "unsubmitted changes and two more",
    [waitingFor("b", "run"), waitingFor("a", "run"), unsubmitted("config")],
    "config has changes that aren't submitted, and it was waiting for 2 more steps.",
  ],
  [
    "two fields of one form",
    [emptyInput("config", "Region"), emptyInput("config", "Name")],
    "it was waiting for Region in config.",
  ],
  [
    "two reasons of the first block and one more block",
    [emptyInput("config", "Region"), emptyInput("config", "Name"), waitingFor("a", "run")],
    "it was waiting for Region in config, and for 1 more step.",
  ],
  [
    "a form inside a step",
    [waitingFor("deploy", "run"), waitingFor("inner")],
    "it was waiting for deploy to run successfully, and for 1 more block.",
    documentOf([
      ["deploy", true],
      ["inner", false],
    ]),
  ],
  [
    "two more, one a form inside a step",
    [waitingFor("deploy", "run"), waitingFor("inner"), waitingFor("test", "run")],
    "it was waiting for deploy to run successfully, and for 2 more blocks.",
    documentOf([
      ["deploy", true],
      ["inner", false],
      ["test", true],
    ]),
  ],
  [
    "blocks that changed places since the session was opened",
    [waitingFor("config"), waitingFor("a", "run")],
    "it was waiting for a to run successfully, and for 1 more step.",
    documentOf([
      ["a", true],
      ["config", true],
    ]),
  ],
  [
    "names with an invisible character",
    [emptyInput("config", `Re${INVISIBLE}gion`), waitingFor("a", "run")],
    "it was waiting for Re[U+200B]gion in config, and for 1 more step.",
  ],
  [
    "a target with an invisible character",
    [{ _tag: "TargetUnreachable", block: "a", role: `pr${INVISIBLE}od` }],
    "it was waiting for a to reach the pr[U+200B]od target.",
  ],
]

describe("what the window says of a request refused as blocked", () => {
  for (const [what, by, line, drawn] of ROWS)
    it(`names what a run waited for: ${what}`, async () => {
      expect(
        await lineFor(RUN, {
          submits: [],
          answer: refused(blockedBy(...by)),
          ...(drawn && { drawn }),
        }),
      ).toBe(`It didn't run: ${line}`)
    })

  for (const subject of SUBJECTS)
    it(`starts the line of ${subject.name} its own way`, async () => {
      expect(
        await lineFor(subject, { submits: [], answer: refused(blockedBy(waitingFor("g", "run"))) }),
      ).toBe(`${subject.start}: it was waiting for g to run successfully.`)
    })

  it("names what kept files waited for", async () => {
    let line: string | undefined
    await Effect.runPromise(
      heldEngine((engine) =>
        Effect.gen(function* () {
          const saying = yield* engine.ask(
            engine.following.act(blockId("c"), {
              _tag: "KeepNextFiles",
              nextFilesVersion: Schema.decodeSync(NextFilesVersion)("0".repeat(32)),
              files: ["out.txt"],
            }),
          )
          yield* SETTLE
          yield* engine.answer("KeepNextFiles c", refused(blockedBy(waitingFor("g", "run"))))
          line = yield* Fiber.join(saying)
        }),
      ),
    )
    expect(line).toBe("It didn't run: it was waiting for g to run successfully.")
  })
})
