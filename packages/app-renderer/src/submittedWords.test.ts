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
  /** What the request answered. */
  readonly answer: unknown
  /** The document on screen by then, where it is no longer the one the session opened. */
  readonly drawn?: DocumentView
}

const lineFor = async (subject: Subject, { answer, drawn }: Behind) => {
  let line: string | undefined
  await Effect.runPromise(
    heldEngine((engine) =>
      Effect.gen(function* () {
        const saying = yield* subject.press(engine)
        yield* SETTLE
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

describe("what the window says of a request the engine refused behind a Submit", () => {
  for (const subject of SUBJECTS) {
    const blocked = (forms: ReadonlyArray<string>, refusedForms?: ReadonlyArray<string>) =>
      refused({
        ...blockedBy(...forms.map((form) => waitingFor(form))),
        ...(refusedForms && { refusedForms }),
      })
    it(`${subject.name}, one form whose Submit was refused`, async () => {
      expect(await lineFor(subject, { answer: blocked(["config"], ["config"]) })).toBe(
        `${subject.start}: config wasn't submitted. The form says why. Submit it, then try again.`,
      )
    })

    it(`${subject.name}, two forms whose Submits were refused`, async () => {
      const both = ["config", "size"]
      expect(await lineFor(subject, { answer: blocked(both, both) })).toBe(
        `${subject.start}: config, size weren't submitted. The forms say why. Submit them, then try again.`,
      )
    })

    it(`${subject.name}, one form with no Submit refused`, async () => {
      expect(await lineFor(subject, { answer: blocked(["config"]) })).toBe(
        `${subject.start}: it was waiting for values in config.`,
      )
    })

    it(`${subject.name}, two forms with no Submit refused`, async () => {
      expect(await lineFor(subject, { answer: blocked(["config", "size"]) })).toBe(
        `${subject.start}: it was waiting for values in config, and for 1 more step.`,
      )
    })
  }

  it("names only the forms the engine gives as refused, where it waited for more", async () => {
    const answer = refused({
      ...blockedBy(waitingFor("config"), waitingFor("size")),
      refusedForms: ["size"],
    })
    expect(await lineFor(RUN, { answer })).toBe(
      "It didn't run: size wasn't submitted. The form says why. Submit it, then try again.",
    )
  })

  for (const subject of SUBJECTS)
    it(`says of ${subject.name} refused ValueChanged that a value changed while it was waiting`, async () => {
      expect(await lineFor(subject, { answer: refused({ _tag: "ValueChanged" }) })).toBe(
        `${subject.start}: a value it uses changed while it was waiting. Check the values, then try again.`,
      )
    })
})

const INVISIBLE = String.fromCodePoint(0x200b)

const documentOf = (
  blocks: ReadonlyArray<readonly [id: string, step: boolean, title?: string]>,
): DocumentView =>
  Schema.decodeUnknownSync(DocumentView)({
    hash: `sha256:${"1".repeat(64)}`,
    tree: { type: "root", children: [] },
    blocks: blocks.map(([id, step, title], index) => ({
      _tag: "Configured",
      ...(title === undefined ? {} : { title }),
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
  ["a run", [waitingFor("a", "run")], "it was waiting for a to be done."],
  ["an environment", [waitingFor("a", "env")], "it was waiting for a to be done."],
  ["a Git sign-in", [waitingFor("a", "git-credential")], "it was waiting for a to be done."],
  ["a repository", [waitingFor("a", "repository")], "it was waiting for a to be done."],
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
    "it was waiting for deploy to be done, and for 1 more block.",
    documentOf([
      ["deploy", true],
      ["inner", false],
    ]),
  ],
  [
    "two more, one a form inside a step",
    [waitingFor("deploy", "run"), waitingFor("inner"), waitingFor("test", "run")],
    "it was waiting for deploy to be done, and for 2 more blocks.",
    documentOf([
      ["deploy", true],
      ["inner", false],
      ["test", true],
    ]),
  ],
  [
    "blocks that changed places since the session was opened",
    [waitingFor("config"), waitingFor("a", "run")],
    "it was waiting for a to be done, and for 1 more step.",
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
          answer: refused(blockedBy(...by)),
          ...(drawn && { drawn }),
        }),
      ).toBe(`It didn't run: ${line}`)
    })

  for (const subject of SUBJECTS)
    it(`starts the line of ${subject.name} its own way`, async () => {
      expect(await lineFor(subject, { answer: refused(blockedBy(waitingFor("g", "run"))) })).toBe(
        `${subject.start}: it was waiting for g to be done.`,
      )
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
    expect(line).toBe("It didn't run: it was waiting for g to be done.")
  })
})

const TITLED = documentOf([
  ["a", true, "Deploy"],
  ["config", true, `Set${INVISIBLE}tings`],
  ["size", true, "Pick a size"],
  ["owner", true, "Sign in"],
])

const SETTINGS = "Set[U+200B]tings"

const TITLED_ROWS: ReadonlyArray<readonly [what: string, answer: unknown, line: string]> = [
  [
    "forms whose Submits were refused",
    refused({
      ...blockedBy(waitingFor("config"), waitingFor("size")),
      refusedForms: ["config", "size"],
    }),
    `It didn't run: ${SETTINGS}, Pick a size weren't submitted. The forms say why. Submit them, then try again.`,
  ],
  [
    "fields not reviewed",
    refused({ _tag: "NeedsReview", form: "config", fields: [], unreviewed: ["Region"] }),
    `It didn't run: Region in ${SETTINGS} are not reviewed.`,
  ],
  [
    "a step waited for",
    refused(blockedBy(waitingFor("owner", "env"))),
    "It didn't run: it was waiting for Sign in to be done.",
  ],
]

describe("what the window says by the steps' names", () => {
  for (const [what, answer, line] of TITLED_ROWS)
    it(`names the steps after a refused run: ${what}`, async () => {
      expect(await lineFor(RUN, { answer, drawn: TITLED })).toBe(line)
    })

  it("names the steps that run with a login it can't change", async () => {
    let line: string | undefined
    await Effect.runPromise(
      heldEngine((engine) =>
        Effect.gen(function* () {
          const live = engine.following.live as ReturnType<typeof makeLiveStore>
          live.set({ ...live.get(), document: TITLED })
          const saying = yield* engine.ask(
            engine.following.act(blockId("owner"), {
              _tag: "ActOnCredential",
              action: { _tag: "SignOut" },
            }),
          )
          yield* SETTLE
          yield* engine.answer("ActOnCredential owner", { _tag: "InUse", by: ["a", "config"] })
          line = yield* Fiber.join(saying)
        }),
      ),
    )
    expect(line).toBe(
      `It can't change this login while Deploy, ${SETTINGS} are running with it. Try again once they end.`,
    )
  })
})
