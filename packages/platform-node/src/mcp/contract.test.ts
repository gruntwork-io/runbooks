import { describe, expect, expectTypeOf, it } from "bun:test"
import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { RpcSchema } from "effect/rpc"
import {
  AGENT_ACTIONS,
  BASELINE_MCP_TOOLS,
  BlockAction,
  EngineProtocol,
  PERSON_ONLY,
} from "@runbooks/core/protocol"
import { type AgentCommand, TOOLS, type ToolsServed, toolsFor } from "./contract.ts"
import { makeToolServer } from "./tools.ts"

const snakeCase = (tag: string) => tag.replace(/(?<!^)([A-Z])/g, "_$1").toLowerCase()

const instructionsOf = async (served: ToolsServed) => {
  const [near, far] = InMemoryTransport.createLinkedPair()
  const answer = () => Promise.resolve({ content: [] })
  await makeToolServer(answer, "0.0.0", served, "checked").connect(far)
  const client = new Client({ name: "test", version: "0.0.0" })
  await client.connect(near)
  const instructions = client.getInstructions() ?? ""
  await client.close()
  return instructions
}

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

  it("names the ten baseline tools as 0.35's in-app server does, and every other by its command in snake case", () => {
    const baseline = new Map<string, string>(
      Object.entries(BASELINE_MCP_TOOLS).map(([name, tag]) => [tag, name]),
    )
    for (const [tag, { name }] of Object.entries(TOOLS))
      expect(`${tag}: ${name}`).toBe(`${tag}: ${baseline.get(tag) ?? snakeCase(tag)}`)
    const names = Object.values(TOOLS).map(({ name }) => name)
    expect(new Set(names).size).toBe(names.length)
  })

  it("says a tool is not read only exactly when the window names its command as what an agent last did", () => {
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
    expect(window).toMatch(
      /`AwaitingApproval`[^.]*`ApprovalResolved`[^.]*`approved: true`[^.]*`CredentialChanged`/,
    )
    expect(window).toMatch(/`AwaitingApproval`, never `ListingFailed`/)
    expect(window).toMatch(/no `CredentialChanged`[^.]*`Ready`/)
    expect(headless).not.toContain("CredentialChanged")
  })

  it("tells an agent beside the window that ApprovalResolved, not the block's status, shows what became of a request that waited for approval, and says none of it where no window is open", async () => {
    const wordsOf = async (served: ToolsServed) => {
      const tools = toolsFor(served)
      return {
        instructions: await instructionsOf(served),
        run_block: tools.RunBlock.description,
        reset_block: tools.ResetBlock.description,
        cancel_block: tools.CancelBlock.description,
        wait_for_block: tools.WaitForBlock.description,
        act_on_block: tools.ActOnCredential.description,
      }
    }
    const outcomeIn = (words: Record<string, string>) =>
      Object.entries(words).map(([where, text]) => ({
        where,
        event: text.includes("ApprovalResolved"),
        status: /status alone doesn't show|not the status/.test(text),
      }))
    const window = await wordsOf("window")
    const headless = await wordsOf("headless")
    expect(outcomeIn(window)).toEqual(
      Object.keys(window).map((where) => ({ where, event: true, status: true })),
    )
    expect(outcomeIn(headless)).toEqual(
      Object.keys(headless).map((where) => ({ where, event: false, status: false })),
    )
    for (const text of [window.instructions, window.run_block])
      expect(text).toMatch(/`sequence` before you ask/)
    expect(window.act_on_block).not.toMatch(/wait_for_block,? or read_events/)
  })

  it("sends no agent to a window where none is open, in act_on_block and set_inputs", () => {
    const headless = toolsFor("headless")
    for (const tool of [headless.ActOnCredential, headless.SetValues])
      expect({ name: tool.name, said: /in the window/i.test(tool.description) }).toEqual({
        name: tool.name,
        said: false,
      })
  })

  it("tells an agent that a task's run keeps set_inputs from its own form until it ends, and leaves confirm_inputs", () => {
    for (const served of ["window", "headless"] as const) {
      const tools = toolsFor(served)
      expect(tools.SetValues.description).toMatch(
        /While a task runs, or has its sign-ins checked[^]*`actions` lack `setValues`[^.]*`rejected`[^.]*\. Try again when the run ends/,
      )
      expect(tools.ConfirmValues.description).toContain("It works while the task runs too.")
    }
  })

  const WORDINGS = ["window", "headless"] as const

  it("keeps each description under where Claude Code cuts it: 4,096 characters, and 2,048 for get_session", () => {
    for (const served of WORDINGS) {
      const tools = toolsFor(served)
      for (const { name, description } of Object.values(tools))
        expect({ served, name, over: description.length > 4_096 }).toEqual({
          served,
          name,
          over: false,
        })
      expect(tools.GetSession.description.length).toBeLessThanOrEqual(2_048)
    }
  })

  it("sends no agent to an output schema, which a model is not given", () => {
    for (const served of WORDINGS)
      for (const { name, description } of Object.values(toolsFor(served)))
        expect({ served, name, said: /output schema/i.test(description) }).toEqual({
          served,
          name,
          said: false,
        })
  })

  it("says first in run_block that it runs scripts for real, and not in act_on_block", () => {
    const warning =
      "It runs the block's scripts on the person's machine, with their environment and credentials: they can create, change or destroy real resources."
    for (const served of WORDINGS) {
      const tools = toolsFor(served)
      expect(tools.RunBlock.description.slice(0, 250)).toContain(warning)
      expect(tools.ActOnCredential.description).not.toContain(warning)
    }
  })

  it("names in get_session the tool for each of a block's actions", () => {
    for (const served of WORDINGS) {
      const tools = toolsFor(served)
      const names = Object.values(tools).map(({ name }) => name)
      for (const action of BlockAction.literals) {
        const [, tool] = new RegExp(`\\x60${action}\\x60 (\\w+)`).exec(
          tools.GetSession.description,
        ) ?? [undefined, ""]
        expect({ served, action, named: names.includes(tool ?? "") }).toEqual({
          served,
          action,
          named: true,
        })
      }
    }
  })

  it("sends an agent beside the window to a session the person opened, and speaks of none where no window is open", () => {
    const window = toolsFor("window")
    const headless = toolsFor("headless")
    expect(window.ListSessions.description).toMatch(/before open_session/)
    expect(window.OpenSession.description).toMatch(/window doesn't show it[^]*list_sessions first/)
    for (const tool of ["OpenSession", "RunBlock", "CancelBlock", "ResetBlock"] as const) {
      expect(window[tool].description).toContain("OpenedByAgent")
      expect(headless[tool].description).not.toContain("OpenedByAgent")
    }
    expect(headless.ListSessions.description).not.toMatch(/window/)
  })

  it("says open_session is idempotent only where it answers with the session that is open", () => {
    expect(toolsFor("headless").OpenSession.hints.idempotentHint).toBe(true)
    expect(toolsFor("window").OpenSession.hints.idempotentHint).toBe(false)
  })
})
