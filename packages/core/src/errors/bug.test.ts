import { describe, expect, it } from "bun:test"
import { Cause, Effect, Exit, Option } from "effect"
import { bugInRunbooks, bugInRunbooksError, neverRejects } from "./bug.ts"

describe("bugInRunbooks", () => {
  it("ends the Effect with a defect, not a failure, whose message says the fault is in Runbooks and then what broke", async () => {
    const exit = await Effect.runPromiseExit(
      bugInRunbooks("a block was ready in an untrusted session"),
    )
    if (!Exit.isFailure(exit)) throw new Error("bugInRunbooks succeeded")
    expect(Cause.hasDies(exit.cause)).toBe(true)
    expect(Option.isNone(Cause.findErrorOption(exit.cause))).toBe(true)
    const defect = Cause.squash(exit.cause)
    expect(defect).toBeInstanceOf(Error)
    const message = defect instanceof Error ? defect.message : ""
    expect(message).toStartWith("This is a bug in Runbooks, not in the runbook: ")
    expect(message).toEndWith("a block was ready in an untrusted session.")
  })
})

describe("bugInRunbooksError", () => {
  it("is the error bugInRunbooks dies with, for code that can only throw it", async () => {
    const exit = await Effect.runPromiseExit(bugInRunbooks("a block was ready"))
    if (!Exit.isFailure(exit)) throw new Error("bugInRunbooks succeeded")
    expect(bugInRunbooksError("a block was ready").message).toBe(
      (Cause.squash(exit.cause) as Error).message,
    )
  })

  it("keeps the error the state came of as its cause, and ends its message with one full stop", () => {
    const cause = new Error("EACCES")
    const error = bugInRunbooksError("a block was ready.", { cause })
    expect(error.cause).toBe(cause)
    expect(error.message).toEndWith("a block was ready.")
    expect(error.message).not.toContain("..")
    expect(bugInRunbooksError("a block was ready").cause).toBeUndefined()
  })
})

describe("neverRejects", () => {
  it("gives what the promise resolves with, and passes its abort signal on", async () => {
    expect(await Effect.runPromise(neverRejects("a count", () => Promise.resolve(3)))).toBe(3)
    const seen = await Effect.runPromise(
      neverRejects("a signal", (signal) => Promise.resolve(signal.aborted)),
    )
    expect(seen).toBe(false)
  })

  // Effect.promise ends the Effect with what the promise was rejected with: the OS's own words, which a person reads as the runbook's.
  it("ends the Effect with a bug in Runbooks, naming the promise and what it was rejected with, when the promise rejects", async () => {
    for (const rejection of [new Error("EACCES: permission denied"), "a string"]) {
      const exit = await Effect.runPromiseExit(
        neverRejects("closing the watcher", () => Promise.reject(rejection)),
      )
      if (!Exit.isFailure(exit)) throw new Error("neverRejects succeeded")
      expect(Option.isNone(Cause.findErrorOption(exit.cause))).toBe(true)
      const defect = Cause.squash(exit.cause)
      expect(defect).toBeInstanceOf(Error)
      const message = defect instanceof Error ? defect.message : ""
      expect(message).toStartWith("This is a bug in Runbooks, not in the runbook: ")
      expect(message).toContain("closing the watcher rejected")
      expect(message).toContain(rejection instanceof Error ? rejection.message : rejection)
    }
  })

  /** What `neverRejects` dies with, when `rejection` is what its promise was rejected with. */
  const defectOf = async (rejection: unknown): Promise<Error> => {
    const exit = await Effect.runPromiseExit(
      neverRejects("reading the file", () => Promise.reject(rejection)),
    )
    if (!Exit.isFailure(exit)) throw new Error("neverRejects succeeded")
    const defect = Cause.squash(exit.cause)
    if (!(defect instanceof Error)) throw new Error("neverRejects died with no Error")
    return defect
  }

  // A rejected readFile has the OS's code and syscall, and the stack of the call that failed: the cause is how a reader gets to them.
  it("keeps what the promise was rejected with as the defect's cause, so its code and syscall stay reachable", async () => {
    const rejection = Object.assign(new Error("ENOENT: no such file or directory, open 'x'"), {
      code: "ENOENT",
      syscall: "open",
    })
    const defect = await defectOf(rejection)
    expect(defect.cause).toBe(rejection)
    expect(defect.cause).toMatchObject({ code: "ENOENT", syscall: "open" })
    expect(await defectOf("a string")).toHaveProperty("cause", "a string")
  })

  it("reads a rejection that is a plain object, not as [object Object]", async () => {
    const defect = await defectOf({ code: "ENOENT", path: "x" })
    expect(defect.message).not.toContain("[object Object]")
    expect(defect.message).toContain("ENOENT")
    expect(defect.message).toContain("x")
  })

  it("ends its message with one full stop when the rejection's message ends with one", async () => {
    const defect = await defectOf(new Error("It broke."))
    expect(defect.message).not.toContain("..")
    expect(defect.message).toEndWith("rejected with It broke.")
  })
})
