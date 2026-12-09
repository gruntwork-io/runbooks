import { describe, expect, it } from "bun:test"
import { Clock, DateTime, Deferred, Effect, Result, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { parseRunbook } from "@runbooks/core/document/parse"
import {
  BlockView,
  DocumentView,
  EventEnvelope,
  EventPage,
  Forbidden,
  GetBlock,
  LIMITS,
  RunResult,
  SessionId,
  SessionView,
  UnknownSession,
} from "@runbooks/core/protocol"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { statusOf } from "@runbooks/core/test-utils/views"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { boundTestFile, parseTestFile, targetsOf } from "./testFile.ts"
import { type CaseClient, type Loaded, runCase, streamLogs } from "./testRun.ts"

// One test case through `runCase`, over a client that answers as the
// engine would at a moment a real session can't be made to hit on cue:
// what testCommand.test.ts can't reach through the real engine.

const FILE = "/rb/runbook.mdx"

/** `mdx` and its `runbook_test.yml`, loaded as `runbooks test` loads them. */
const loadedOf = (mdx: string, yaml: string, bound = true) =>
  Effect.gen(function* () {
    const parsed = parseRunbook(mdx, TOY_REGISTRY, { file: FILE, appVersion: "0.31.0" })
    if (parsed._tag !== "Parsed") return yield* Effect.die("the runbook did not parse")
    const targets = targetsOf(parsed.document)
    const testFile = yield* parseTestFile(
      "/rb/runbook_test.yml",
      yaml,
      bound ? boundTestFile(targets) : undefined,
    )
    const loaded: Loaded = { file: FILE, label: FILE, document: parsed.document, targets, testFile }
    return loaded
  })

/** A document with no block misconfigured, as a case reads it for its blocks' errors. */
const NO_MISCONFIGURED = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"0".repeat(64)}`,
  tree: { type: "root", children: [] },
  blocks: [],
  warnings: [],
})

/** A command the test case must not send. */
const unsent = (command: string) => () => Effect.die(`${command} was sent`)

/**
 * The report of a test case of one step, `block`, in a runbook of `<Run>`
 * blocks, over a client that shows the block as `shown` and answers its
 * run with `refusal`. With `answer`, the step gives it, in a test file
 * read unbound to the runbook's blocks, as one whose block changed since.
 */
const reportOf = (block: string, shown: unknown, refusal: unknown, answer?: string) => {
  const client: CaseClient = {
    GetBlock: () => Effect.succeed(Schema.decodeUnknownSync(BlockView)(shown)),
    RunBlock: () =>
      Effect.succeed(Schema.decodeUnknownSync(RunResult)({ _tag: "Refused", reason: refusal })),
    SetValues: unsent("SetValues"),
    WaitForBlock: unsent("WaitForBlock"),
    CancelBlock: unsent("CancelBlock"),
    GetOutputs: unsent("GetOutputs"),
    ActOnCredential: unsent("ActOnCredential"),
    ReadEvents: unsent("ReadEvents"),
    // No block is misconfigured: the case reads the document for those only.
    GetDocument: () => Effect.succeed(NO_MISCONFIGURED),
  }
  return caseReport(
    `<Run id="${block}" command="${block}" />`,
    block,
    client,
    undefined,
    undefined,
    answer,
  )
}

const SESSION = Schema.decodeSync(SessionId)("1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed")

/** The live clock, but for its monotonic time, which `nanos` gives, and its `sleep`. */
const clockOf = (nanos: () => bigint, sleep: Clock.Clock["sleep"]): Clock.Clock => {
  const live = Effect.runSync(Clock.clockWith(Effect.succeed))
  return {
    currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe(),
    currentTimeMillis: live.currentTimeMillis,
    currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(),
    currentTimeNanos: live.currentTimeNanos,
    monotonicTimeNanosUnsafe: nanos,
    monotonicTimeNanos: Effect.sync(nanos),
    sleep,
  }
}

/**
 * The report of a test case of one step, `block` of `mdx`, over `client`,
 * on Effect's clock or `clock`, stopped as Ctrl-C stops it when `stop` is
 * done.
 */
const caseReport = (
  mdx: string,
  block: string,
  client: CaseClient,
  clock?: Clock.Clock,
  stop?: Deferred.Deferred<void>,
  answer?: string,
) => {
  const report = Effect.gen(function* () {
    const loaded = yield* loadedOf(
      mdx,
      `version: 1\ntests:\n  - name: race\n    steps:\n      - block: ${block}\n${answer === undefined ? "" : `        answer: ${answer}\n`}`,
      answer === undefined,
    )
    return yield* runCase(
      {
        registry: TOY_REGISTRY,
        verbose: false,
        stop: stop ?? (yield* Deferred.make<void>()),
        fuzzSeed: "race",
        log: () => Effect.void,
      },
      loaded,
      loaded.testFile.tests[0]!,
      () =>
        Effect.succeed(
          Result.succeed({
            client,
            session: SESSION,
            generated: "/rb/generated",
            environment: {},
          }),
        ),
    )
  }).pipe(Effect.provide(NodeFileSystemLive))
  return Effect.runPromise(
    clock === undefined ? report : Effect.provideService(report, Clock.Clock, clock),
  )
}

describe("a test case's step, as the engine answers", () => {
  it("is hidden, not failed, when its task hid between the look and the run", async () => {
    // The look saw it shown, with Run; the engine then refused the run, as it had hidden by then.
    const report = await reportOf(
      "fix",
      {
        block: "fix",
        tag: "Run",
        class: "task",
        status: { _tag: "Idle" },
        actions: ["run"],
        outputs: {},
      },
      { _tag: "Hidden" },
    )
    expect(report.steps.map((step) => [step.block, step.actual, step.message])).toEqual([
      ["fix", "hidden", "Expected success, got hidden: The block is hidden."],
    ])
    expect(report.message).toBe("fix: Expected success, got hidden: The block is hidden.")
  })

  it("passes as its task did when the task stays done and the engine refuses another run", async () => {
    // A task that passed, as a Finish with no final check, has nothing more to run.
    const report = await reportOf(
      "finish",
      {
        block: "finish",
        tag: "Run",
        class: "task",
        status: { _tag: "Done", outcome: "success" },
        actions: ["reset"],
        outputs: {},
      },
      { _tag: "AlreadyDone" },
    )
    expect(report.steps.map((step) => [step.block, step.actual])).toEqual([["finish", "success"]])
  })

  it("fails, saying so, if the engine refuses its run as changed since shown, which a test never sends", async () => {
    const report = await reportOf(
      "fix",
      {
        block: "fix",
        tag: "Run",
        class: "task",
        status: { _tag: "Idle" },
        actions: ["run"],
        outputs: {},
      },
      { _tag: "NextRunChanged" },
    )
    expect(report.steps.map((step) => [step.block, step.actual, step.message])).toEqual([
      ["fix", "fail", "Expected success, got fail: The block's next run changed."],
    ])
  })

  it("fails, saying why, when an agent driving it is refused the run: in words of its own for an answer only a person gives", async () => {
    const forbidden = (reason: "personOnlyChoice" | "agentAccessOff") =>
      caseReport('<Run id="fix" command="fix" />', "fix", {
        GetBlock: () =>
          Effect.succeed(
            Schema.decodeUnknownSync(BlockView)({
              block: "fix",
              tag: "Run",
              class: "task",
              status: { _tag: "Idle" },
              actions: ["run"],
              outputs: {},
            }),
          ),
        RunBlock: () =>
          Effect.fail(new Forbidden({ command: "RunBlock", origin: "agent", reason })),
        SetValues: unsent("SetValues"),
        WaitForBlock: unsent("WaitForBlock"),
        CancelBlock: unsent("CancelBlock"),
        GetOutputs: unsent("GetOutputs"),
        ActOnCredential: unsent("ActOnCredential"),
        ReadEvents: unsent("ReadEvents"),
        GetDocument: () => Effect.succeed(NO_MISCONFIGURED),
      })
    const messages = []
    for (const reason of ["personOnlyChoice", "agentAccessOff"] as const)
      messages.push((await forbidden(reason)).steps.map((step) => [step.actual, step.message]))
    expect(messages).toEqual([
      [
        [
          "fail",
          "Expected success, got fail: Only a person gives that answer: an agent's is refused.",
        ],
      ],
      [["fail", "Expected success, got fail: The agent may not run it: agentAccessOff."]],
    ])
  })

  it("fails, saying so, if the engine refuses its answer to a question as gone, which a test, naming no subject, never meets", async () => {
    const report = await reportOf(
      "clone",
      {
        block: "clone",
        tag: "Clone",
        class: "task",
        status: { _tag: "Idle" },
        actions: ["run"],
        outputs: {},
      },
      { _tag: "QuestionGone" },
    )
    expect(report.steps.map((step) => [step.block, step.actual, step.message])).toEqual([
      ["clone", "fail", "Expected success, got fail: The question the run asked is gone."],
    ])
  })

  it("fails, saying so, if the engine couldn't tell in time whether the question still holds, which it checks of a reply only", async () => {
    const report = await reportOf(
      "clone",
      {
        block: "clone",
        tag: "Clone",
        class: "task",
        status: { _tag: "Idle" },
        actions: ["run"],
        outputs: {},
      },
      { _tag: "QuestionUnchecked" },
    )
    expect(report.steps.map((step) => [step.block, step.actual, step.message])).toEqual([
      [
        "clone",
        "fail",
        "Expected success, got fail: Runbooks couldn't tell in time whether the block's question still holds.",
      ],
    ])
  })

  it("fails a step whose answer its block takes only as a person's reply, which its test file refuses as it loads", async () => {
    const shown = {
      block: "clone",
      tag: "Clone",
      class: "task",
      status: { _tag: "Idle" },
      actions: ["run"],
      outputs: {},
    }
    const report = await reportOf("clone", shown, { _tag: "ReplyOnly" }, "seed")
    expect(report.steps.map((step) => [step.actual, step.message])).toEqual([
      [
        "fail",
        "Expected success, got fail: The block takes answer: seed only as a person's reply: it does more than the block declares.",
      ],
    ])
  })

  it("fails a step whose run meets a question it doesn't answer, naming only the choices a test may give", async () => {
    const asking = (choices: ReadonlyArray<object>) =>
      caseReport('<Run id="clone" command="clone" />', "clone", {
        GetBlock: () =>
          Effect.succeed(
            Schema.decodeUnknownSync(BlockView)({
              block: "clone",
              tag: "Clone",
              class: "task",
              status: { _tag: "Idle" },
              actions: ["run", "cancel"],
              outputs: {},
              question: {
                subject: "/work/s/repo",
                heading: "This repository has no commits yet",
                message: "Create its default branch, or clone again.",
                choices,
                origin: "person",
              },
            }),
          ),
        RunBlock: () => Effect.succeed({ _tag: "Asked", subject: "/work/s/repo" } as const),
        SetValues: unsent("SetValues"),
        WaitForBlock: unsent("WaitForBlock"),
        CancelBlock: unsent("CancelBlock"),
        GetOutputs: unsent("GetOutputs"),
        ActOnCredential: unsent("ActOnCredential"),
        ReadEvents: unsent("ReadEvents"),
        GetDocument: () => Effect.succeed(NO_MISCONFIGURED),
      })
    const seed = {
      key: "seed",
      label: "Create default branch",
      personOnly: true,
      effects: ["push"],
    }
    const remove = { key: "delete", label: "Delete & Clone", personOnly: true, destructive: true }
    const messages = []
    for (const choices of [[seed, remove], [seed]])
      messages.push((await asking(choices)).steps.map((step) => step.message))
    expect(messages).toEqual([
      [
        "Expected success, got fail: This repository has no commits yet: /work/s/repo. The step doesn't answer it: give it answer: delete.",
      ],
      [
        "Expected success, got fail: This repository has no commits yet: /work/s/repo. The step doesn't answer it, and no answer it offers is a test's to give.",
      ],
    ])
  })

  it("fails a step whose answer its block no longer takes, naming the answer and what the block offers, if anything", async () => {
    const shown = {
      block: "fix",
      tag: "Run",
      class: "task",
      status: { _tag: "Idle" },
      actions: ["run"],
      outputs: {},
    }
    const messages = []
    for (const offered of [[], ["use"]]) {
      const report = await reportOf("fix", shown, { _tag: "NotOffered", offered }, "delete")
      messages.push(report.steps.map((step) => [step.actual, step.message]))
    }
    expect(messages).toEqual([
      [
        [
          "fail",
          "Expected success, got fail: The block asks no question, so it takes no answer: delete.",
        ],
      ],
      [
        [
          "fail",
          "Expected success, got fail: The block doesn't offer answer: delete. It offers use.",
        ],
      ],
    ])
  })
})

describe("a sign-in step, as the engine answers", () => {
  const identity = { principal: "fake-key@example.com", kind: "user", method: "env", targets: {} }
  const viewOf = (credential: unknown, status: unknown) =>
    Schema.decodeUnknownSync(BlockView)({
      block: "cloud",
      tag: "CloudLogin",
      class: "credential",
      status,
      actions: ["credential"],
      outputs: {},
      credential,
    })
  const detecting = viewOf({ _tag: "Detecting" }, { _tag: "Running" })
  const found = viewOf({ _tag: "Found", identity, source: "env" }, { _tag: "Idle" })
  const confirming = viewOf({ _tag: "Confirming", identity, source: "env" }, { _tag: "Running" })
  // Starting over: no state, and Idle until the engine starts it again, as of event 5.
  const startingOver = Schema.decodeUnknownSync(BlockView)({
    block: "cloud",
    tag: "CloudLogin",
    class: "credential",
    status: { _tag: "Idle" },
    actions: [],
    outputs: {},
    sequence: 5,
  })

  /** A page of the session's events, `[sequence, event]` each, as ReadEvents answers it. */
  const pageOf = (next: number, ...events: ReadonlyArray<readonly [number, unknown]>) =>
    Schema.decodeUnknownSync(Schema.toCodecJson(EventPage))({
      events: events.map(([sequence, event]) => ({
        session: SESSION,
        sequence,
        at: "2026-12-03T00:00:00.000Z",
        event,
      })),
      next,
    })

  /** A client that shows the block as `look` gives it, never running, and answers ReadEvents with `readEvents`. */
  const startingOverClient = (
    look: Effect.Effect<BlockView, UnknownSession>,
    readEvents: CaseClient["ReadEvents"],
  ): CaseClient => ({
    GetBlock: () => look,
    WaitForBlock: () => Effect.map(look, (block) => ({ block, timedOut: false })),
    ReadEvents: readEvents,
    RunBlock: unsent("RunBlock"),
    SetValues: unsent("SetValues"),
    CancelBlock: unsent("CancelBlock"),
    GetOutputs: unsent("GetOutputs"),
    ActOnCredential: unsent("ActOnCredential"),
    GetDocument: () => Effect.succeed(NO_MISCONFIGURED),
  })

  /** Time stands still: a step moves only when the engine answers. */
  const still = clockOf(
    () => 0n,
    () => Effect.never,
  )

  const CLOUD = '<CloudLogin id="cloud" />'

  /**
   * A step over a block that shows `before` until confirmed, then
   * `confirmed`, each still running at the end of every wait, on a clock
   * that moves only by what the step waits. Gives the report, the
   * milliseconds the step waited after its Confirm, if it sent one, and in
   * all.
   */
  const waitedOut = async (before: BlockView, confirmed: BlockView) => {
    let now = 0
    let confirmedAt: number | undefined
    const view = () => (confirmedAt === undefined ? before : confirmed)
    const client: CaseClient = {
      GetBlock: () => Effect.sync(view),
      WaitForBlock: ({ timeoutMillis }) =>
        Effect.sync(() => {
          const shown = view()
          if (statusOf(shown)._tag !== "Running") return { block: shown, timedOut: false }
          now += timeoutMillis ?? 0
          return { block: shown, timedOut: true }
        }),
      ActOnCredential: () =>
        Effect.sync(() => {
          confirmedAt = now
          return { _tag: "Accepted" } as const
        }),
      RunBlock: unsent("RunBlock"),
      SetValues: unsent("SetValues"),
      // A credential block has no run to cancel: the engine refuses CancelBlock for it.
      CancelBlock: unsent("CancelBlock"),
      GetOutputs: unsent("GetOutputs"),
      ReadEvents: unsent("ReadEvents"),
      GetDocument: () => Effect.succeed(NO_MISCONFIGURED),
    }
    const live = Effect.runSync(Clock.clockWith(Effect.succeed))
    const waiting = clockOf(
      () => BigInt(now) * 1_000_000n,
      (duration) => live.sleep(duration),
    )
    const report = await caseReport('<CloudLogin id="cloud" />', "cloud", client, waiting)
    return {
      report,
      afterConfirm: confirmedAt === undefined ? undefined : now - confirmedAt,
      waited: now,
    }
  }

  it("is still running after 30 seconds of the block confirming the login it found, saying so, and cancels nothing", async () => {
    const { report, afterConfirm } = await waitedOut(found, confirming)
    expect(afterConfirm).toBe(30_000)
    expect(report.steps.map((step) => [step.block, step.actual, step.message])).toEqual([
      [
        "cloud",
        "running",
        "Expected success, got running: The block was still confirming the login it found at the end of the step's 30-second wait.",
      ],
    ])
  })

  it("looks again at a block that starts over once the engine logs its next event, with no time passing", async () => {
    const signedIn = { _tag: "Ready", identity, source: "env" }
    const ready = { ...viewOf(signedIn, { _tag: "Done", outcome: "success" }), sequence: 6 }
    // The engine starts the block again while the step waits on its events, and logs that as event 6.
    let moved = false
    const asked: Array<number | undefined> = []
    const client = startingOverClient(
      Effect.sync(() => (moved ? ready : startingOver)),
      ({ after }) => {
        asked.push(after)
        // None comes after event 6.
        if ((after ?? 0) >= 6) return Effect.never
        moved = true
        return Effect.succeed(
          pageOf(6, [6, { _tag: "CredentialChanged", block: "cloud", state: signedIn }]),
        )
      },
    )
    const report = await caseReport(CLOUD, "cloud", client, still)
    expect(report.steps.map((step) => [step.block, step.actual, step.message])).toEqual([
      ["cloud", "success", "It found a login: fake-key@example.com, from env."],
    ])
    // After the look that showed it starting over, so no event logged since is missed.
    expect(asked).toEqual([5])
  })

  // While a closing session's last save is held, the engine still finds it:
  // each look shows the block as of SessionClosed, and a read after that
  // answers at once with no event (engine.test.ts, "ends an event stream
  // asked for after SessionClosed, and a page after it does not wait").
  const CLOSED = "Expected success, got idle: The session closed before the block started again."

  /** A read that fails the step past the 10th, so a step that reads again and again fails at once. */
  const atMostTen = (asked: Array<number | undefined>, read: CaseClient["ReadEvents"]) =>
    ((payload) => {
      asked.push(payload.after)
      return asked.length > 10
        ? Effect.die("ReadEvents was sent more than 10 times")
        : read(payload)
    }) satisfies CaseClient["ReadEvents"]

  it("ends, saying the session closed, when it closes while the step waits for the block to start again", async () => {
    let closed = false
    const asked: Array<number | undefined> = []
    const client = startingOverClient(
      Effect.sync(() => (closed ? { ...startingOver, sequence: 6 } : startingOver)),
      atMostTen(asked, ({ after }) => {
        if ((after ?? 0) >= 6) return Effect.succeed(pageOf(after ?? 0))
        closed = true
        return Effect.succeed(pageOf(6, [6, { _tag: "SessionClosed" }]))
      }),
    )
    const report = await caseReport(CLOUD, "cloud", client, still)
    expect(report.steps.map((step) => [step.block, step.actual, step.message])).toEqual([
      ["cloud", "idle", CLOSED],
    ])
    expect(asked).toEqual([5])
  })

  it("ends, saying the session closed, when the engine has forgotten the session by the time the step's end is reported", async () => {
    let closed = false
    const client = startingOverClient(
      // The last look is the one before the close: after it, the session is not found.
      Effect.suspend(() =>
        closed
          ? Effect.fail(new UnknownSession({ session: SESSION }))
          : Effect.succeed(startingOver),
      ),
      ({ after }) => {
        if ((after ?? 0) >= 6) return Effect.succeed(pageOf(after ?? 0))
        closed = true
        return Effect.succeed(pageOf(6, [6, { _tag: "SessionClosed" }]))
      },
    )
    const report = await caseReport(CLOUD, "cloud", client, still)
    expect(report.message).not.toContain("could not run it")
    expect(report.steps.map((step) => [step.block, step.actual, step.message])).toEqual([
      ["cloud", "idle", CLOSED],
    ])
  })

  it("ends, saying the session closed, when the look that shows the block starting over came after it closed", async () => {
    const asked: Array<number | undefined> = []
    const client = startingOverClient(
      Effect.succeed({ ...startingOver, sequence: 6 }),
      atMostTen(asked, ({ after }) => Effect.succeed(pageOf(after ?? 0))),
    )
    const report = await caseReport(CLOUD, "cloud", client, still)
    expect(report.steps.map((step) => [step.block, step.actual, step.message])).toEqual([
      ["cloud", "idle", CLOSED],
    ])
    expect(asked).toEqual([6])
  })

  it("did not run after 30 seconds of the block starting over, if every event that moves it leaves it starting over", async () => {
    let now = 0
    let sequence = 5
    const reads: Array<number | undefined> = []
    // Each read takes a second and finds the block's status logged again, still Idle with no state.
    const client = startingOverClient(
      Effect.sync(() => ({ ...startingOver, sequence })),
      ({ after }) =>
        Effect.sync(() => {
          reads.push(after)
          now += 1000
          sequence += 1
          return pageOf(sequence, [
            sequence,
            { _tag: "BlockStatusChanged", block: "cloud", status: { _tag: "Idle" } },
          ])
        }).pipe(
          Effect.flatMap((page) =>
            reads.length > 40
              ? Effect.die("ReadEvents was sent more than 40 times")
              : Effect.succeed(page),
          ),
        ),
    )
    const report = await caseReport(
      CLOUD,
      "cloud",
      client,
      clockOf(
        () => BigInt(now) * 1_000_000n,
        () => Effect.never,
      ),
    )
    expect(report.steps.map((step) => [step.block, step.actual, step.message])).toEqual([
      ["cloud", "idle", "Expected success, got idle: The block did not run."],
    ])
    expect({ now, reads: reads.length }).toEqual({ now: 30_000, reads: 30 })
  })

  it("reads on, page after page, past other blocks' events to the one that moves its block", async () => {
    const signedIn = { _tag: "Ready", identity, source: "env" }
    const ready = { ...viewOf(signedIn, { _tag: "Done", outcome: "success" }), sequence: 8 }
    let moved = false
    const asked: Array<number | undefined> = []
    const deploy = (sequence: number) =>
      [
        sequence,
        { _tag: "BlockStatusChanged", block: "deploy", status: { _tag: "Running" } },
      ] as const
    const client = startingOverClient(
      Effect.sync(() => (moved ? ready : startingOver)),
      atMostTen(asked, ({ after }) => {
        if (after === 5) return Effect.succeed(pageOf(6, deploy(6)))
        if (after !== 6) return Effect.never
        moved = true
        return Effect.succeed(
          pageOf(8, deploy(7), [8, { _tag: "CredentialChanged", block: "cloud", state: signedIn }]),
        )
      }),
    )
    const report = await caseReport(CLOUD, "cloud", client, still)
    expect(report.steps.map((step) => [step.block, step.actual])).toEqual([["cloud", "success"]])
    expect(asked).toEqual([5, 6])
  })

  it("ends at once on Ctrl-C or SIGTERM while it waits on the engine's events, and stops reading them", async () => {
    const stop = Effect.runSync(Deferred.make<void>())
    let interrupted = false
    // Ctrl-C comes while the read waits, and no event ever does.
    const client = startingOverClient(Effect.succeed(startingOver), () =>
      Deferred.succeed(stop, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            interrupted = true
          }),
        ),
      ),
    )
    const report = await caseReport(CLOUD, "cloud", client, still, stop)
    expect(report.steps.map((step) => [step.block, step.actual, step.message])).toEqual([
      ["cloud", "idle", "Expected success, got idle: The block did not run."],
    ])
    expect(interrupted).toBe(true)
  })

  it("did not run after 30 seconds of the block starting over, if the engine logs nothing that moves it", async () => {
    let now = 0
    // Each read waits out its time and finds no event.
    const client = startingOverClient(Effect.succeed(startingOver), ({ after, timeoutMillis }) =>
      Effect.sync(() => {
        now += timeoutMillis ?? 0
        return pageOf(after ?? 0)
      }),
    )
    const report = await caseReport(
      CLOUD,
      "cloud",
      client,
      clockOf(
        () => BigInt(now) * 1_000_000n,
        () => Effect.never,
      ),
    )
    expect(now).toBe(30_000)
    expect(report.steps.map((step) => [step.block, step.actual, step.message])).toEqual([
      ["cloud", "idle", "Expected success, got idle: The block did not run."],
    ])
  })

  it("is still running after 30 seconds of the block looking for a login, saying so", async () => {
    const { report, afterConfirm, waited } = await waitedOut(detecting, detecting)
    expect({ afterConfirm, waited }).toEqual({ afterConfirm: undefined, waited: 30_000 })
    expect(report.steps.map((step) => [step.block, step.actual, step.message])).toEqual([
      [
        "cloud",
        "running",
        "Expected success, got running: The block was still looking for a login at the end of the step's 30-second wait.",
      ],
    ])
  })
})

describe("--verbose's log, when a block's lines miss its events", () => {
  const AT = DateTime.makeUnsafe("2026-12-03T00:00:00Z")
  const envelopeOf = Schema.decodeUnknownSync(EventEnvelope)
  const blockViewOf = Schema.decodeUnknownSync(BlockView)
  const sessionViewOf = Schema.decodeUnknownSync(SessionView)

  /** A block's latest run's log as the session holds it: `lines` from place `start`, older ones dropped. */
  interface Held {
    readonly run: string
    readonly start: number
    readonly lines: ReadonlyArray<string>
    /** Whether the run is still going. */
    readonly running?: boolean
  }

  /** Every fiber's turn, a few times over. */
  const settle = Effect.gen(function* () {
    for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow
  })

  /** A `LogLines` event of `block`'s run `run`, its lines from place `offset`. */
  const logged = (block: string, run: string, offset: number, lines: ReadonlyArray<string>) => ({
    _tag: "LogLines",
    block,
    run,
    offset,
    lines: lines.map((text) => ({ stream: "stdout", text, at: AT })),
  })

  /** `count` lines of a run's log from place `from`, each naming its place. */
  const linesFrom = (from: number, count: number) =>
    Array.from({ length: count }, (_, at) => `line ${from + at}`)

  type Segment =
    | { readonly lines: readonly [number, number] }
    | { readonly dropped: number }
    | { readonly other: string }

  /**
   * What the log printed of `linesFrom` lines, in order: each run of lines
   * whose places follow one another, as its first and last place; each note
   * that the block's log dropped lines, as its count; anything else as is.
   */
  const segmentsOf = (printed: ReadonlyArray<string>): ReadonlyArray<Segment> => {
    const segments: Segment[] = []
    for (const entry of printed) {
      const text = entry.slice(entry.indexOf(" | ") + 3)
      const line = /^line (\d+)$/u.exec(text)?.[1]
      const dropped =
        /^\[Runbooks dropped (\d+) lines? here: the block's log kept only its newest\]$/u.exec(
          text,
        )?.[1]
      const last = segments.at(-1)
      if (line === undefined) {
        segments.push(dropped === undefined ? { other: text } : { dropped: Number(dropped) })
      } else if (last !== undefined && "lines" in last && last.lines[1] + 1 === Number(line)) {
        segments[segments.length - 1] = { lines: [last.lines[0], Number(line)] }
      } else {
        segments.push({ lines: [Number(line), Number(line)] })
      }
    }
    return segments
  }

  /** The lines `segments` printed or counted. */
  const totalOf = (segments: ReadonlyArray<Segment>) =>
    segments.reduce(
      (total, segment) =>
        total +
        ("lines" in segment
          ? segment.lines[1] - segment.lines[0] + 1
          : "dropped" in segment
            ? segment.dropped
            : 0),
      0,
    )

  /** What a fake session does besides keeping `events` and holding its blocks' logs. */
  interface Fake {
    /** The events it logs once closed, before SessionClosed. */
    readonly closing?: ReadonlyArray<unknown>
    /** Whether a block's log can be read while the session is open. */
    readonly readable?: boolean
    /** The sequence `GetSession` gives: by default, the last of `events`. */
    readonly sequence?: number
    /** Whether its events stop, with an error, after `events`. */
    readonly fails?: boolean
    /**
     * Events it logs once the log starts a read of lines. The read answers
     * once the log has them in hand.
     */
    readonly duringRead?: ReadonlyArray<readonly [number, unknown]>
  }

  /**
   * A fake engine's session for the log: it kept `events` (each with its
   * sequence: one left out was dropped), and logs `closing` and then
   * SessionClosed once it is closed; its blocks hold `held`, and a closed
   * session's can't be read. `reads` counts the reads that asked for
   * lines. A read the engine's schema refuses kills the log, as it does
   * over the in-process client.
   */
  const fakeSession = (
    events: ReadonlyArray<readonly [number, unknown]>,
    held: Readonly<Record<string, Held>>,
    fake: Fake = {},
  ) =>
    Effect.gen(function* () {
      const closed = yield* Deferred.make<void>()
      const reading = yield* Deferred.make<void>()
      const inHand = yield* Deferred.make<void>()
      const envelopesOf = (kept: ReadonlyArray<readonly [number, unknown]>) =>
        kept.map(([sequence, event]) => envelopeOf({ session: SESSION, sequence, at: AT, event }))
      const last = [...events, ...(fake.duringRead ?? [])].at(-1)?.[0] ?? 0
      const late = [...(fake.closing ?? []), { _tag: "SessionClosed" }].map((event, at) =>
        envelopeOf({ session: SESSION, sequence: last + 1 + at, at: AT, event }),
      )
      const summary = (block: string) => ({
        block,
        tag: "Run",
        class: "task",
        status:
          held[block]?.running === true
            ? { _tag: "Running" }
            : { _tag: "Done", outcome: "success" },
        actions: [],
      })
      let reads = 0
      const kept = Stream.fromIterable(envelopesOf(events))
      const whileReading = Stream.unwrap(
        Effect.as(
          Deferred.await(reading),
          Stream.fromIterable(envelopesOf(fake.duringRead ?? [])).pipe(
            Stream.tap(() => Deferred.succeed(inHand, undefined)),
          ),
        ),
      )
      // As over a transport, the events after the close come on a later turn than the close's answer.
      const closing = Stream.unwrap(
        Deferred.await(closed).pipe(
          Effect.andThen(Effect.yieldNow),
          Effect.as(Stream.fromIterable(late)),
        ),
      )
      const client = {
        Events: () =>
          fake.fails === true
            ? Stream.concat(kept, Stream.fail(new UnknownSession({ session: SESSION })))
            : fake.duringRead === undefined
              ? Stream.concat(kept, closing)
              : kept.pipe(Stream.concat(whileReading), Stream.concat(closing)),
        GetSession: () =>
          Effect.succeed(
            sessionViewOf({
              session: SESSION,
              name: "rb",
              path: FILE,
              sequence: fake.sequence ?? events.at(-1)?.[0] ?? 0,
              trust: { trusted: true, hash: `sha256:${"0".repeat(64)}` },
              blocks: Object.keys(held).map(summary),
              shown: [],
              warnings: [],
            }),
          ),
        GetBlock: (payload: unknown) =>
          Effect.gen(function* () {
            const {
              block,
              logOffset = 0,
              logLimit = LIMITS.defaultLogLimit,
            } = Schema.decodeUnknownSync(GetBlock.payloadSchema)(payload)
            if (logLimit > 0) {
              reads++
              if (fake.duringRead !== undefined) {
                yield* Deferred.succeed(reading, undefined)
                yield* Deferred.await(inHand)
              }
            }
            if (fake.readable === false || (yield* Deferred.isDone(closed)))
              return yield* new UnknownSession({ session: SESSION })
            const log = held[block]!
            const from = Math.max(logOffset, log.start)
            return blockViewOf({
              ...summary(block),
              outputs: {},
              log: {
                run: log.run,
                offset: from,
                total: log.start + log.lines.length,
                lines: log.lines
                  .slice(from - log.start, from - log.start + logLimit)
                  .map((text) => ({ stream: "stdout", text, at: AT })),
              },
            })
          }),
        CloseSession: () => Deferred.succeed(closed, undefined),
      }
      return { client, reads: () => reads, isClosed: Deferred.isDone(closed) }
    })

  /**
   * What the log printed, as `block | text`, of a `fakeSession` by the time
   * its close ended, to a consumer that takes a turn to print each line.
   */
  const printedOf = (
    events: ReadonlyArray<readonly [number, unknown]>,
    held: Readonly<Record<string, Held>>,
    fake: Fake = {},
  ) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { client, reads } = yield* fakeSession(events, held, fake)
          const printed: string[] = []
          const log = yield* streamLogs(client, SESSION, (block, text) =>
            Effect.andThen(
              Effect.yieldNow,
              Effect.sync(() => printed.push(`${block} | ${text}`)),
            ),
          )
          yield* log.close
          // What it printed by the time the close ended: its fiber ends with the scope.
          return { printed: [...printed], reads: reads() }
        }),
      ),
    )

  it("reads no lines from a block's log while no event is dropped", async () => {
    const { printed, reads } = await printedOf(
      [
        [0, logged("deploy", "r1", 0, ["one"])],
        [1, logged("deploy", "r1", 1, ["two"])],
      ],
      { deploy: { run: "r1", start: 0, lines: ["one", "two"] } },
    )
    expect({ printed, reads }).toEqual({ printed: ["deploy | one", "deploy | two"], reads: 0 })
  })

  it("prints a line whose event was dropped from the block's log, in its place", async () => {
    const { printed } = await printedOf(
      [
        [0, logged("deploy", "r1", 0, ["one"])],
        [2, logged("deploy", "r1", 2, ["three"])],
      ],
      { deploy: { run: "r1", start: 0, lines: ["one", "two", "three"] } },
    )
    expect(printed).toEqual(["deploy | one", "deploy | two", "deploy | three"])
  })

  it("reads the first lines of a run whose first event it took came after a drop", async () => {
    const { printed } = await printedOf(
      [
        [0, logged("setup", "r1", 0, ["a"])],
        [2, logged("deploy", "r2", 1, ["y"])],
      ],
      {
        setup: { run: "r1", start: 0, lines: ["a"] },
        deploy: { run: "r2", start: 0, lines: ["x", "y"] },
      },
    )
    expect(printed).toEqual(["setup | a", "deploy | x", "deploy | y"])
  })

  it("prints every line of the event after those it read", async () => {
    const { printed } = await printedOf(
      [
        [0, logged("deploy", "r1", 0, ["one"])],
        [2, logged("deploy", "r1", 3, ["four", "five", "six"])],
      ],
      { deploy: { run: "r1", start: 0, lines: ["one", "two", "three", "four", "five", "six"] } },
    )
    expect(printed).toEqual([
      "deploy | one",
      "deploy | two",
      "deploy | three",
      "deploy | four",
      "deploy | five",
      "deploy | six",
    ])
  })

  it("says how many lines are missing where the block's log dropped them too", async () => {
    const { printed } = await printedOf(
      [
        [0, logged("deploy", "r1", 0, ["one"])],
        [3, logged("deploy", "r1", 3, ["four"])],
      ],
      { deploy: { run: "r1", start: 2, lines: ["three", "four"] } },
    )
    expect(printed).toEqual([
      "deploy | one",
      expect.stringMatching(/^deploy \| \[.*\b1 line\b.*kept only its newest\]$/),
      "deploy | three",
      "deploy | four",
    ])
  })

  it("says how many lines the block's log dropped before an event held them, with no event dropped, and reads none of them", async () => {
    // A script that writes more than the block's log keeps between two of the engine's sends of
    // its lines: the next event starts past them, though its sequence follows the last. The
    // engine sends a run's lines from the oldest the block holds, so the block holds none of them.
    const { printed, reads } = await printedOf(
      [
        [0, logged("deploy", "r1", 0, ["one"])],
        [1, logged("deploy", "r1", 3, ["four"])],
      ],
      { deploy: { run: "r1", start: 3, lines: ["four"] } },
    )
    expect({ printed, reads }).toEqual({
      printed: [
        "deploy | one",
        expect.stringMatching(/^deploy \| \[.*\b2 lines\b.*kept only its newest\]$/),
        "deploy | four",
      ],
      reads: 0,
    })
  })

  it("prints a burst's lines the block kept in order after one line counting the rest, and reads no lines, with no event dropped", async () => {
    // 30,000 lines between two of the engine's sends: the block keeps the newest 10,000, and
    // its first event starts there.
    const { printed, reads } = await printedOf(
      [
        [0, logged("deploy", "r1", 20_000, linesFrom(20_000, 5000))],
        [1, logged("deploy", "r1", 25_000, linesFrom(25_000, 5000))],
      ],
      { deploy: { run: "r1", start: 20_000, lines: linesFrom(20_000, 10_000) } },
    )
    const segments = segmentsOf(printed)
    expect({ segments, total: totalOf(segments), reads }).toEqual({
      segments: [{ dropped: 20_000 }, { lines: [20_000, 29_999] }],
      total: 30_000,
      reads: 0,
    })
  })

  it("says how many lines it could not read when the block's log can't be read", async () => {
    const { printed } = await printedOf(
      [
        [0, logged("deploy", "r1", 0, ["one"])],
        [3, logged("deploy", "r1", 3, ["four"])],
      ],
      { deploy: { run: "r1", start: 0, lines: ["one", "two", "three", "four"] } },
      { readable: false },
    )
    expect(printed).toEqual([
      "deploy | one",
      expect.stringMatching(/^deploy \| \[.*could not read 2 lines\b.*\]$/),
      "deploy | four",
    ])
  })

  it("prints, before the session closes, what a block holds that no later event brought", async () => {
    const { printed } = await printedOf(
      [
        [0, logged("setup", "r1", 0, ["a"])],
        [3, logged("deploy", "r2", 0, ["x"])],
      ],
      {
        setup: { run: "r1", start: 0, lines: ["a", "b"] },
        check: { run: "r3", start: 0, lines: ["c"] },
        deploy: { run: "r2", start: 0, lines: ["x"] },
      },
    )
    expect(printed).toEqual(["setup | a", "deploy | x", "setup | b", "check | c"])
  })

  it("prints no line twice that it read and then took from an event", async () => {
    const { printed } = await printedOf(
      [
        [0, logged("setup", "r1", 0, ["a"])],
        [2, logged("deploy", "r2", 0, ["x"])],
      ],
      {
        setup: { run: "r1", start: 0, lines: ["a", "b"] },
        deploy: { run: "r2", start: 0, lines: ["x"] },
      },
      { closing: [logged("setup", "r1", 1, ["b"])] },
    )
    expect(printed).toEqual(["setup | a", "deploy | x", "setup | b"])
  })

  it("prints or counts each of a burst's lines in order, reading the block's in pages, when events are dropped", async () => {
    // 30,000 lines; the block keeps the newest 10,000. The log takes three of the events: the
    // gap before the second ends before the block's oldest line, and the block holds more of
    // the gap before the third than one read takes.
    const { printed } = await printedOf(
      [
        [0, logged("deploy", "r1", 0, linesFrom(0, 100))],
        [2, logged("deploy", "r1", 1000, linesFrom(1000, 100))],
        [6, logged("deploy", "r1", 29_000, linesFrom(29_000, 1000))],
      ],
      { deploy: { run: "r1", start: 20_000, lines: linesFrom(20_000, 10_000) } },
    )
    const segments = segmentsOf(printed)
    expect(29_000 - 20_000).toBeGreaterThan(LIMITS.maxLogLimit)
    expect({ segments, total: totalOf(segments) }).toEqual({
      segments: [
        { lines: [0, 99] },
        { dropped: 900 },
        { lines: [1000, 1099] },
        { dropped: 18_900 },
        { lines: [20_000, 29_999] },
      ],
      total: 30_000,
    })
  })

  it("says how many lines are missing where the block ran again since, and prints none of the later run's in their place", async () => {
    const { printed } = await printedOf(
      [
        [0, logged("deploy", "r1", 0, ["one"])],
        [2, logged("deploy", "r1", 2, ["three"])],
      ],
      { deploy: { run: "r2", start: 0, lines: ["again", "and again"] } },
    )
    expect(printed).toEqual([
      "deploy | one",
      expect.stringMatching(/^deploy \| \[.*\b1 line\b.*kept only its newest\]$/),
      "deploy | three",
      "deploy | again",
      "deploy | and again",
    ])
  })

  it("prints no line twice that it reads before the session closes as the line's event comes", async () => {
    const { printed } = await printedOf(
      [
        [0, logged("setup", "r1", 0, ["a"])],
        [2, logged("deploy", "r2", 0, ["x"])],
      ],
      {
        setup: { run: "r1", start: 0, lines: ["a", "b"] },
        deploy: { run: "r2", start: 0, lines: ["x"] },
      },
      { duringRead: [[3, logged("setup", "r1", 1, ["b"])]] },
    )
    expect(printed).toEqual(["setup | a", "deploy | x", "setup | b"])
  })

  it("prints, before the close ends, the lines of events the session logs as it closes", async () => {
    const { printed } = await printedOf(
      [[0, logged("deploy", "r1", 0, ["one"])]],
      { deploy: { run: "r1", start: 0, lines: ["one", "two"] } },
      { closing: [logged("deploy", "r1", 1, ["two"])] },
    )
    expect(printed).toEqual(["deploy | one", "deploy | two"])
  })

  it("closes with no time passing when its events stop before the session's last", async () => {
    const closed = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { client } = yield* fakeSession(
            [[0, logged("deploy", "r1", 0, ["one"])]],
            { deploy: { run: "r1", start: 0, lines: ["one"] } },
            { sequence: 3, fails: true },
          )
          const log = yield* streamLogs(client, SESSION, () => Effect.void)
          const closing = yield* Effect.forkChild(log.close)
          yield* settle
          return closing.pollUnsafe() !== undefined
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    )
    expect(closed).toBe(true)
  })

  it("says lines of a block's earlier run may be missing when its next run starts after a drop", async () => {
    const { printed } = await printedOf(
      [
        [0, logged("deploy", "r1", 0, ["one"])],
        [2, logged("deploy", "r2", 0, ["again"])],
      ],
      { deploy: { run: "r2", start: 0, lines: ["again"] } },
    )
    expect(printed).toEqual([
      "deploy | one",
      expect.stringMatching(/^deploy \| \[.*\bmay\b.*\]$/),
      "deploy | again",
    ])
  })

  /** How long the slow consumer of `slowlyPrintedOf` takes to print a line. */
  const PRINT_MILLIS = 1500

  /**
   * What a consumer that takes PRINT_MILLIS to print each line printed of a
   * `fakeSession`, on a test clock from the start of the log's close: each
   * line it finished, as `[millis it started, "block | text"]`, when the
   * close ended, and whether the session was closed by then. It looks every
   * 100 milliseconds, for a minute.
   */
  const slowlyPrintedOf = (
    events: ReadonlyArray<readonly [number, unknown]>,
    held: Readonly<Record<string, Held>>,
    fake: Fake = {},
  ) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { client, isClosed } = yield* fakeSession(events, held, fake)
          const printed: Array<readonly [number, string]> = []
          const log = yield* streamLogs(client, SESSION, (block, text) =>
            Effect.gen(function* () {
              const started = yield* Clock.currentTimeMillis
              yield* Effect.sleep(PRINT_MILLIS)
              printed.push([started, `${block} | ${text}`])
            }),
          )
          const closing = yield* Effect.forkChild(log.close)
          for (let millis = 0; millis <= 60_000; millis += 100) {
            yield* settle
            if (closing.pollUnsafe() !== undefined)
              return { printed, closedAt: millis, sessionClosed: yield* isClosed }
            yield* TestClock.adjust(100)
          }
          return { printed, closedAt: undefined, sessionClosed: yield* isClosed }
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    )

  /** The note the log prints for a block in place of `count` lines it stopped waiting for, if it knows how many. */
  const stoppedFor = (block: string, count?: number) =>
    expect.stringMatching(
      new RegExp(
        count === undefined
          ? `^${block} \\| \\[Runbooks stopped waiting: lines of the log may be missing\\]$`
          : `^${block} \\| \\[Runbooks stopped waiting: ${count} ${count === 1 ? "line" : "lines"} of the log may be missing\\]$`,
        "u",
      ),
    )

  it("stops waiting 5 seconds into the close, and says for each block how many lines it did not print", async () => {
    const { printed, closedAt, sessionClosed } = await slowlyPrintedOf(
      [
        [0, logged("a", "r1", 0, linesFrom(0, 10))],
        [1, logged("b", "r2", 0, ["b0", "b1", "b2"])],
      ],
      {
        a: { run: "r1", start: 0, lines: linesFrom(0, 10) },
        b: { run: "r2", start: 0, lines: ["b0", "b1", "b2"] },
      },
    )
    expect({ printed, closedAt, sessionClosed }).toEqual({
      printed: [
        [0, "a | line 0"],
        [1500, "a | line 1"],
        [3000, "a | line 2"],
        [5000, stoppedFor("a", 7)],
        [6500, stoppedFor("b", 3)],
      ],
      closedAt: 8000,
      sessionClosed: true,
    })
  })

  it("says one line, not one lines, for a block it stopped waiting for with one line left", async () => {
    const { printed } = await slowlyPrintedOf(
      [
        [0, logged("a", "r1", 0, linesFrom(0, 10))],
        [1, logged("b", "r2", 0, ["b0"])],
      ],
      {
        a: { run: "r1", start: 0, lines: linesFrom(0, 10) },
        b: { run: "r2", start: 0, lines: ["b0"] },
      },
    )
    expect(printed.at(-1)).toEqual([6500, stoppedFor("b", 1)])
  })

  it("stops waiting 5 seconds into the close for the events the session logs as it closes too", async () => {
    const { printed, closedAt } = await slowlyPrintedOf(
      [[0, logged("a", "r1", 0, ["line 0"])]],
      { a: { run: "r1", start: 0, lines: linesFrom(0, 10) } },
      { closing: [logged("a", "r1", 1, linesFrom(1, 9))] },
    )
    expect({ printed, closedAt }).toEqual({
      printed: [
        [0, "a | line 0"],
        [1500, "a | line 1"],
        [3000, "a | line 2"],
        [5000, stoppedFor("a", 7)],
      ],
      closedAt: 6500,
    })
  })

  it("says lines may be missing, with no count, of a block still running or run again when it stops waiting", async () => {
    const { printed } = await slowlyPrintedOf(
      [
        [0, logged("d", "r1", 0, ["d0"])],
        [1, logged("a", "r1", 0, linesFrom(0, 10))],
      ],
      {
        a: { run: "r1", start: 0, lines: linesFrom(0, 10) },
        c: { run: "r3", start: 0, lines: ["c0"], running: true },
        d: { run: "r2", start: 0, lines: ["e0"] },
      },
    )
    expect(printed).toEqual([
      [0, "d | d0"],
      [1500, "a | line 0"],
      [3000, "a | line 1"],
      [5000, stoppedFor("a", 8)],
      [6500, stoppedFor("c")],
      [8000, stoppedFor("d")],
    ])
  })

  it("stops waiting 5 seconds into the close while it reads what dropped events held, and prints no line after its note", async () => {
    const { printed, closedAt, sessionClosed } = await slowlyPrintedOf(
      [
        [0, logged("a", "r1", 0, ["line 0"])],
        [2, logged("b", "r2", 0, ["b0"])],
      ],
      {
        a: { run: "r1", start: 0, lines: linesFrom(0, 10) },
        b: { run: "r2", start: 0, lines: ["b0"] },
      },
    )
    expect({ printed, closedAt, sessionClosed }).toEqual({
      printed: [
        [0, "a | line 0"],
        [1500, "b | b0"],
        [3000, "a | line 1"],
        [5000, stoppedFor("a", 8)],
      ],
      closedAt: 6500,
      sessionClosed: true,
    })
  })
})

describe("a test case the engine's answer ends", () => {
  /** A client that sends no command but those in `commands`, and finds no block misconfigured. */
  const clientOf = (commands: Partial<CaseClient>): CaseClient => ({
    GetDocument: () => Effect.succeed(NO_MISCONFIGURED),
    GetBlock: unsent("GetBlock"),
    SetValues: unsent("SetValues"),
    RunBlock: unsent("RunBlock"),
    WaitForBlock: unsent("WaitForBlock"),
    CancelBlock: unsent("CancelBlock"),
    GetOutputs: unsent("GetOutputs"),
    ActOnCredential: unsent("ActOnCredential"),
    ReadEvents: unsent("ReadEvents"),
    ...commands,
  })

  it("reports how long it ran when the engine fails it, not 0", async () => {
    let nanos = 0n
    const report = await caseReport(
      '<Run id="fix" command="fix" />',
      "fix",
      // 7 ms pass, then the engine dies.
      clientOf({
        GetDocument: () =>
          Effect.suspend(() => {
            nanos = 7_000_000n
            return Effect.die("the engine died")
          }),
      }),
      clockOf(
        () => nanos,
        () => Effect.never,
      ),
    )
    expect([report.outcome, report.durationMillis]).toEqual(["failed", 7])
    expect(report.message).toStartWith("runbooks test could not run it: ")
  })
})
