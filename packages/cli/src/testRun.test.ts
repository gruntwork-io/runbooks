import { describe, expect, it } from "bun:test"
import { Clock, Deferred, Effect, Result, Schema } from "effect"
import { parseRunbook } from "@runbooks/core/document/parse"
import { BlockView, DocumentView, RunResult, SessionId } from "@runbooks/core/protocol"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"
import { boundTestFile, parseTestFile, targetsOf } from "./testFile.ts"
import { type CaseClient, type Loaded, runCase } from "./testRun.ts"

// One test case through `runCase`, over a client that answers as the
// engine would at a moment a real session can't be made to hit on cue:
// what testCommand.test.ts can't reach through the real engine.

const FILE = "/rb/runbook.mdx"

/** `mdx` and its `runbook_test.yml`, loaded as `runbooks test` loads them. */
const loadedOf = (mdx: string, yaml: string) =>
  Effect.gen(function* () {
    const parsed = parseRunbook(mdx, TOY_REGISTRY, { file: FILE, appVersion: "0.31.0" })
    if (parsed._tag !== "Parsed") return yield* Effect.die("the runbook did not parse")
    const targets = targetsOf(parsed.document, TOY_REGISTRY)
    const testFile = yield* parseTestFile("/rb/runbook_test.yml", yaml, boundTestFile(targets))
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
 * run with `refusal`.
 */
const reportOf = (block: string, shown: unknown, refusal: unknown) => {
  const client: CaseClient = {
    GetBlock: () => Effect.succeed(Schema.decodeUnknownSync(BlockView)(shown)),
    RunBlock: () =>
      Effect.succeed(Schema.decodeUnknownSync(RunResult)({ _tag: "Refused", reason: refusal })),
    SetValues: unsent("SetValues"),
    WaitForBlock: unsent("WaitForBlock"),
    CancelBlock: unsent("CancelBlock"),
    GetOutputs: unsent("GetOutputs"),
    ActOnCredential: unsent("ActOnCredential"),
    // No block is misconfigured: the case reads the document for those only.
    GetDocument: () => Effect.succeed(NO_MISCONFIGURED),
  }
  return caseReport(`<Run id="${block}" command="${block}" />`, block, client)
}

/** The report of a test case of one step, `block` of `mdx`, over `client`, on Effect's clock or `clock`. */
const caseReport = (mdx: string, block: string, client: CaseClient, clock?: Clock.Clock) => {
  const report = Effect.gen(function* () {
    const loaded = yield* loadedOf(
      mdx,
      `version: 1\ntests:\n  - name: race\n    steps:\n      - block: ${block}\n`,
    )
    const stop = yield* Deferred.make<void>()
    return yield* runCase(
      { registry: TOY_REGISTRY, verbose: false, stop, fuzzSeed: "race" },
      loaded,
      loaded.testFile.tests[0]!,
      () =>
        Effect.succeed(
          Result.succeed({
            client,
            session: Schema.decodeSync(SessionId)("1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed"),
            generated: "/rb/generated",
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
})

describe("a sign-in step, as the engine answers", () => {
  it("is still running at the end of its wait while the block confirms the login it found, and cancels nothing", async () => {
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
    const found = viewOf({ _tag: "Found", identity, source: "env" }, { _tag: "Idle" })
    const confirming = viewOf({ _tag: "Confirming", identity, source: "env" }, { _tag: "Running" })
    let confirmed = false
    const client: CaseClient = {
      GetBlock: () => Effect.succeed(confirmed ? confirming : found),
      // Found at once; once confirmed, still confirming at the end of every wait.
      WaitForBlock: () =>
        Effect.succeed(
          confirmed ? { block: confirming, timedOut: true } : { block: found, timedOut: false },
        ),
      ActOnCredential: () =>
        Effect.sync(() => {
          confirmed = true
          return { _tag: "Accepted" } as const
        }),
      RunBlock: unsent("RunBlock"),
      SetValues: unsent("SetValues"),
      // A credential block has no run to cancel: the engine refuses CancelBlock for it.
      CancelBlock: unsent("CancelBlock"),
      GetOutputs: unsent("GetOutputs"),
      GetDocument: () => Effect.succeed(NO_MISCONFIGURED),
    }
    // Ten seconds pass at each read, so the step's 30-second wait ends after a few.
    const live = Effect.runSync(Clock.clockWith(Effect.succeed))
    let monotonic = 0n
    const leap = () => (monotonic += 10_000_000_000n)
    const leaping: Clock.Clock = {
      currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe(),
      currentTimeMillis: live.currentTimeMillis,
      currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(),
      currentTimeNanos: live.currentTimeNanos,
      monotonicTimeNanosUnsafe: leap,
      monotonicTimeNanos: Effect.sync(leap),
      sleep: (duration) => live.sleep(duration),
    }
    const report = await caseReport('<CloudLogin id="cloud" />', "cloud", client, leaping)
    expect(confirmed).toBe(true)
    expect(report.steps.map((step) => [step.block, step.actual, step.message])).toEqual([
      ["cloud", "running", "Expected success, got running: The block is still running."],
    ])
  })
})
