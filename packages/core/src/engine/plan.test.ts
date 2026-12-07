/**
 * A run's plan (`BlockView.plan`): what a process task's script left in
 * `$RUNBOOK_PLAN_DIR`, read once the script has exited, whatever its exit
 * code, or once its block's time limit has stopped it, as today's app reads
 * it; on the block's view until its next run starts or it is reset. A run
 * the person cancels has none, as today's has none.
 */
import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import { type UseEnvSession, withEnvSession } from "../test-utils/envSessions.ts"
import { makeTestFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestSpawner } from "../test-utils/TestSpawner.ts"
import { asTask } from "../test-utils/views.ts"
import { LIMITS } from "./protocol.ts"
import { MAX_SAVED_PLAN_CHARS } from "./sessionStore.ts"

const RUNBOOK = "/rb/runbook.mdx"

const withSession = <A>(runbook: string, use: UseEnvSession<A>): Promise<A> =>
  withEnvSession(
    {
      file: RUNBOOK,
      workingFolders: "/work",
      processEnvironment: {},
      fileSystem: makeTestFileSystem({ [RUNBOOK]: runbook }),
      spawner: makeTestSpawner(),
    },
    use,
  )

/** A Script that writes a plan for `app` and `db`, and ends as `ends` says. */
const planner = (ends: string, more = "") =>
  `<Script id="p" label="p" plans={["live/app", "live/db"]} ends={${ends}}${more} />`

const ADDS_TWO = { add: 2, change: 0, destroy: 0, replace: 0, import: 0, forget: 0, move: 0 }

describe("a run's plan", () => {
  it("is on the block's view once its script exits 0", async () => {
    await withSession(planner("[0]"), (rb) =>
      Effect.gen(function* () {
        expect(yield* rb.run("p")).toEqual({ _tag: "Done", outcome: "success" })
        const { plan } = asTask(yield* rb.view("p"))
        expect(plan?.summary.units.map((u) => u.name)).toEqual(["live/app", "live/db"])
        expect(plan?.summary.totals).toEqual(ADDS_TWO)
        expect(plan).not.toHaveProperty("fromEarlierRun")
      }),
    )
  })

  it("is on the view of a run whose script exits with a warning or a failure", async () => {
    for (const code of [2, 1]) {
      await withSession(planner(`[${code}]`), (rb) =>
        Effect.gen(function* () {
          const ended = yield* rb.run("p")
          expect(ended?._tag).toBe(code === 1 ? "Failed" : "Done")
          expect(asTask(yield* rb.view("p")).plan?.summary.totals).toEqual(ADDS_TWO)
        }),
      )
    }
  })

  it("is absent for a run whose script wrote none", async () => {
    await withSession('<Script id="p" label="p" />', (rb) =>
      Effect.gen(function* () {
        yield* rb.run("p")
        expect(asTask(yield* rb.view("p"))).not.toHaveProperty("plan")
      }),
    )
  })

  it("goes as the block's next run starts, and a cancelled run leaves none", async () => {
    await withSession(planner('[0, "never"]'), (rb) =>
      Effect.gen(function* () {
        yield* rb.run("p")
        expect(asTask(yield* rb.view("p")).plan).toBeDefined()
        yield* rb.start("p")
        while (rb.wrote("p") < 2) yield* Effect.sleep("1 millis")
        expect(asTask(yield* rb.view("p"))).not.toHaveProperty("plan")
        expect(yield* rb.stop("p")).toMatchObject({
          _tag: "Failed",
          error: { _tag: "TaskCancelled" },
        })
        expect(asTask(yield* rb.view("p"))).not.toHaveProperty("plan")
      }),
    )
  })

  it("is on the view of a run stopped at its block's time limit, as what it wrote by then", async () => {
    await withSession(planner('["never"]', " timeLimitMillis={50}"), (rb) =>
      Effect.gen(function* () {
        expect(yield* rb.run("p")).toMatchObject({
          _tag: "Failed",
          error: { _tag: "TaskTimedOut" },
        })
        const { plan } = asTask(yield* rb.view("p"))
        expect(plan?.summary.units.map((u) => u.name)).toEqual(["live/app", "live/db"])
        expect(plan?.summary.totals).toEqual(ADDS_TWO)
      }),
    )
  })

  it("keeps the outputs of a run that exited 0 when its plan nests too deeply to read, and shows the plan as unread", async () => {
    const runbook =
      '<Script id="p" label="p" plans={["live/app"]} planDepth={20000} writesOutput={["greeting=hi"]} declares={["greeting"]} />'
    await withSession(runbook, (rb) =>
      Effect.gen(function* () {
        expect(yield* rb.run("p")).toEqual({ _tag: "Done", outcome: "success" })
        expect(yield* rb.outputs).toEqual({ p: { greeting: { _tag: "Shown", value: "hi" } } })
        const { plan } = asTask(yield* rb.view("p"))
        expect(plan?.summary.units).toMatchObject([
          {
            name: "live/app",
            planned: false,
            error: "The plan file nests deeper than 100 levels, more than Runbooks reads.",
          },
        ])
      }),
    )
  })

  it("goes with a reset", async () => {
    await withSession(planner("[0]"), (rb) =>
      Effect.gen(function* () {
        yield* rb.run("p")
        yield* rb.reset("p")
        expect(asTask(yield* rb.view("p"))).not.toHaveProperty("plan")
      }),
    )
  })

  it("is held to 1 MiB of JSON on the block's view, and 256 KiB in the saved run", () => {
    expect([LIMITS.maxPlanChars, MAX_SAVED_PLAN_CHARS]).toEqual([1_048_576, 262_144])
  })

  it("is cut to LIMITS.maxPlanChars of JSON from its last unit back, its totals whole", async () => {
    const units = Array.from({ length: 8 }, (_, i) => `"u${i}"`).join(", ")
    const runbook = `<Script id="p" label="p" plans={[${units}]} planResources={500} />`
    await withSession(runbook, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("p")
        const summary = asTask(yield* rb.view("p")).plan?.summary
        expect(JSON.stringify(summary).length).toBeLessThanOrEqual(LIMITS.maxPlanChars)
        expect(summary?.totals.add).toBe(4_000)
        expect(summary?.units[0]?.resources).toHaveLength(500)
        expect(summary?.units[0]?.resources[0]?.attributes).toHaveLength(1)
        const last = summary?.units.at(-1)
        expect(last?.resources.flatMap((r) => r.attributes)).toEqual([])
      }),
    )
  })
})
