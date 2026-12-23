import { describe, expect, it } from "bun:test"
import { EngineProtocol, takenInInstructionMode } from "./protocol.ts"

type Asked = Parameters<typeof takenInInstructionMode>[0]

const REFUSED = [
  "AcceptNextFiles",
  "ActOnCredential",
  "CancelBlock",
  "Lookup",
  "ResetBlock",
  "RunBlock",
  "Suggest",
]

describe("instruction mode's rule", () => {
  it("refuses a run, an accept of next files, a cancel, a reset, a credential action, a lookup and a suggestion, and takes every other request", () => {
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
      "KeepNextFiles",
      "ChangeSettings",
    ] as const)
      expect([_tag, takenInInstructionMode({ _tag })]).toEqual([_tag, true])
  })
})
