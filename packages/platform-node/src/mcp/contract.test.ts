import { describe, expect, expectTypeOf, it } from "bun:test"
import { RpcSchema } from "effect/rpc"
import {
  AGENT_ACTIONS,
  BASELINE_MCP_TOOLS,
  EngineProtocol,
  PERSON_ONLY,
} from "@runbooks/core/protocol"
import { type AgentCommand, TOOLS, toolsFor } from "./contract.ts"

const snakeCase = (tag: string) => tag.replace(/(?<!^)([A-Z])/g, "_$1").toLowerCase()

describe("the MCP tools' contract", () => {
  it("has a tool for each command an agent may send that answers once, and none for a person's or a stream", () => {
    const unary = Array.from(EngineProtocol.requests.values())
      .filter((rpc) => !RpcSchema.isStreamSchema(rpc.successSchema))
      .map((rpc) => rpc._tag)
    const personOnly: ReadonlyArray<string> = PERSON_ONLY
    const expected = unary.filter((tag) => !personOnly.includes(tag))
    expect(Object.keys(TOOLS).sort()).toEqual(expected.sort())
    expectTypeOf<AgentCommand>().toEqualTypeOf<keyof typeof TOOLS>()
    expectTypeOf<
      "Events" | "WatchSettings" | "WatchAgentListener" | "TrustSession"
    >().not.toExtend<AgentCommand>()
  })

  it("names the ten baseline tools as today's in-app server does, and every other by its command in snake case", () => {
    const baseline = new Map<string, string>(
      Object.entries(BASELINE_MCP_TOOLS).map(([name, tag]) => [tag, name]),
    )
    for (const [tag, { name }] of Object.entries(TOOLS))
      expect(`${tag}: ${name}`).toBe(`${tag}: ${baseline.get(tag) ?? snakeCase(tag)}`)
    const names = Object.values(TOOLS).map(({ name }) => name)
    expect(new Set(names).size).toBe(names.length)
  })

  it("says a tool is not read only exactly when the window names its command as what an agent last did", () => {
    // Each is a command an agent's tool sends.
    const actions: ReadonlyArray<string> = AGENT_ACTIONS satisfies ReadonlyArray<AgentCommand>
    const changing = Object.entries(TOOLS)
      .filter(([, { hints }]) => !hints.readOnlyHint)
      .map(([tag]) => tag)
    expect([...actions].sort()).toEqual(changing.sort())
  })

  it("tells an agent that act_on_block answers ListingFailed, and that set_inputs refuses its parts of a field only the person sets", () => {
    for (const served of ["window", "headless"] as const) {
      const tools = toolsFor(served)
      expect(tools.ActOnCredential.description).toMatch(/`ListingFailed`/)
      expect(tools.SetValues.description).toMatch(/`setBy: "person"`[^.]*`parts`[^.]*`rejected`/)
    }
  })

  it("tells an agent that act_on_block answers ListingFailed to a call answered at once, and beside the window where it reads the outcome of one the person approved", () => {
    const window = toolsFor("window").ActOnCredential.description
    const headless = toolsFor("headless").ActOnCredential.description
    for (const text of [window, headless])
      expect(text).toMatch(/`ListingFailed`[^.]*when the call is answered at once/)
    // Beside the window a call that waits for approval is answered AwaitingApproval: the agent reads the rest in read_events and get_block.
    expect(window).toMatch(
      /`AwaitingApproval`[^.]*`ApprovalResolved`[^.]*`approved: true`[^.]*`CredentialChanged`/,
    )
    expect(window).toMatch(/`AwaitingApproval`, never `ListingFailed`/)
    expect(window).toMatch(/no `CredentialChanged`[^.]*`Ready`/)
    // Where no window is open nothing waits for approval, so none of that.
    expect(headless).not.toContain("CredentialChanged")
  })

  it("sends no agent to a window where none is open, in act_on_block and set_inputs", () => {
    const headless = toolsFor("headless")
    for (const tool of [headless.ActOnCredential, headless.SetValues])
      expect({ name: tool.name, said: /in the window/i.test(tool.description) }).toEqual({
        name: tool.name,
        said: false,
      })
  })
})
