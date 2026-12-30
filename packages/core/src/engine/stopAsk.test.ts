import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import {
  BlockSummary,
  type ScriptCheck,
  scriptsRunningIn,
  type Stopping,
  stopAsk,
} from "./protocol.ts"

const summary = (cls: string, block: string, status: unknown): BlockSummary =>
  Schema.decodeUnknownSync(BlockSummary)({
    block,
    tag: "Example",
    class: cls,
    actions: [],
    ...(cls === "display" ? {} : { status }),
    ...(cls === "task" ? { canRun: { _tag: "Ready" } } : {}),
  })

const RUNNING = { _tag: "Running" }
const IDLE = { _tag: "Idle" }
const DONE = { _tag: "Done", outcome: "success" }

describe("scriptsRunningIn", () => {
  it("counts no script in a session with no blocks", () => {
    expect(scriptsRunningIn([])).toBe(0)
  })

  it("counts each running task", () => {
    expect(scriptsRunningIn([summary("task", "a", RUNNING)])).toBe(1)
    expect(
      scriptsRunningIn([
        summary("task", "a", RUNNING),
        summary("task", "b", IDLE),
        summary("task", "c", RUNNING),
      ]),
    ).toBe(2)
  })

  it("counts no sign-in and no form at work", () => {
    expect(
      scriptsRunningIn([summary("credential", "a", RUNNING), summary("form", "b", RUNNING)]),
    ).toBe(0)
  })

  it("counts nothing where every block is idle, done or has no status", () => {
    expect(
      scriptsRunningIn([
        summary("task", "a", IDLE),
        summary("task", "b", DONE),
        summary("display", "d", undefined),
      ]),
    ).toBe(0)
  })
})

const WORDS: ReadonlyArray<readonly [Stopping, string, string]> = [
  ["switch", "Switching sessions", "Stop and switch"],
  ["start new", "Starting a new session", "Stop and start new session"],
  ["close", "Closing the runbook", "Stop and close"],
  ["open", "Opening another runbook", "Stop and open"],
  ["quit", "Closing Runbooks", "Stop and close"],
  ["restart", "Restarting Runbooks", "Stop and restart"],
]

const asks = (check: ScriptCheck) => WORDS.map(([stopping]) => stopAsk(stopping, check))

const asked = (title: string, detail: (doing: string) => string) =>
  WORDS.map(([, doing, stop]) => ({ title, detail: detail(doing), keep: "Keep running", stop }))

describe("stopAsk", () => {
  it("asks nothing when no script is running", () => {
    for (const ask of asks(0)) expect(ask).toBeUndefined()
  })

  it("asks about the one script that is running, saying what stops it", () => {
    expect(asks(1)).toEqual(
      asked("Stop the running script?", (doing) => `A script is still running. ${doing} stops it.`),
    )
  })

  it("asks about several running scripts in the plural, with their number", () => {
    expect(asks(2)).toEqual(
      asked(
        "Stop the running scripts?",
        (doing) => `2 scripts are still running. ${doing} stops them.`,
      ),
    )
  })

  it("says Runbooks couldn't check when it can't tell whether a script is running", () => {
    expect(asks("unknown")).toEqual(
      asked(
        "Stop a script that may be running?",
        (doing) =>
          `Runbooks couldn't check whether a script is running. ${doing} stops one that is.`,
      ),
    )
  })
})
