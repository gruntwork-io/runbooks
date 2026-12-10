import { describe, expect, it } from "bun:test"
import { EngineProtocol, takenInInstructionMode } from "./protocol.ts"

// Instruction mode's rule, which the engine refuses by and the window reads:
// a request that would start, stop or undo something on the machine or at a
// provider is refused; every other request goes through.

type Asked = Parameters<typeof takenInInstructionMode>[0]

/** Each request the mode refuses, but approving an agent's run, which depends on its answer. */
const REFUSED = ["ActOnCredential", "CancelBlock", "Lookup", "ResetBlock", "RunBlock"]

describe("instruction mode's rule", () => {
  it("refuses a run, a cancel, a reset, a credential action and a lookup, and takes every other request", () => {
    const tags = [...EngineProtocol.requests.keys()].filter((tag) => tag !== "ResolveApproval")
    expect(tags.length).toBeGreaterThan(50)
    const refused = tags.filter((tag) => !takenInInstructionMode({ _tag: tag } as Asked))
    expect(refused.sort()).toEqual(REFUSED)
  })

  it("refuses approving an agent's run, which would start it, and takes denying one", () => {
    expect(takenInInstructionMode({ _tag: "ResolveApproval", approve: true })).toBe(false)
    expect(takenInInstructionMode({ _tag: "ResolveApproval", approve: false })).toBe(true)
  })

  it("takes a session's requests, its reset and closing among them, and every read and setting", () => {
    for (const _tag of [
      "OpenSession",
      "CloseSession",
      "ResetSession",
      "TrustSession",
      "SetValues",
      "ConfirmValues",
      "EnterOutputs",
      "MarkDone",
      "ReloadFiles",
      "ReviewGeneratedFiles",
      "GetBlock",
      "GetNextFiles",
      "ChangeSettings",
    ] as const)
      expect([_tag, takenInInstructionMode({ _tag })]).toEqual([_tag, true])
  })
})
