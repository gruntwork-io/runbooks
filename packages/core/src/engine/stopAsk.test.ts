import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { BlockSummary, scriptRunningIn, stopAsk } from "./protocol.ts"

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

describe("scriptRunningIn", () => {
  it("is false for a session with no blocks", () => {
    expect(scriptRunningIn([])).toBe(false)
  })

  it("is true when a task, a form or a credential block is running, whichever place it is in", () => {
    for (const cls of ["task", "form", "credential"])
      expect([
        cls,
        scriptRunningIn([summary("task", "a", IDLE), summary(cls, "b", RUNNING)]),
      ]).toEqual([cls, true])
  })

  it("is false when every block is idle or done", () => {
    expect(
      scriptRunningIn([
        summary("task", "a", IDLE),
        summary("form", "b", DONE),
        summary("credential", "c", DONE),
        summary("display", "d", undefined),
      ]),
    ).toBe(false)
  })

  it("is false for a display block, which has no status to run", () => {
    expect(scriptRunningIn([summary("display", "d", undefined)])).toBe(false)
  })
})

describe("stopAsk", () => {
  it("asks about switching sessions, naming none, when a script is running, and offers to keep it running or stop it and switch", () => {
    expect(stopAsk("brave-badger", "running")).toEqual({
      title: "Stop the running script?",
      detail: "A script is still running. Switching sessions stops it.",
      keep: "Keep running",
      stop: "Stop and switch",
    })
  })

  it("asks about starting a new session when a script is running and there is no session to switch to", () => {
    expect(stopAsk(undefined, "running")).toEqual({
      title: "Stop the running script?",
      detail: "A script is still running. Starting a new session stops it.",
      keep: "Keep running",
      stop: "Stop and start new session",
    })
  })

  it("says Runbooks couldn't check, for switching sessions, when it can't tell whether a script is running", () => {
    expect(stopAsk("brave-badger", "unknown")).toEqual({
      title: "Stop a script that may be running?",
      detail:
        "Runbooks couldn't check whether a script is running. Switching sessions stops one that is.",
      keep: "Keep running",
      stop: "Stop and switch",
    })
  })

  it("says Runbooks couldn't check, for a new session, when it can't tell whether a script is running", () => {
    expect(stopAsk(undefined, "unknown")).toEqual({
      title: "Stop a script that may be running?",
      detail:
        "Runbooks couldn't check whether a script is running. Starting a new session stops one that is.",
      keep: "Keep running",
      stop: "Stop and start new session",
    })
  })
})
