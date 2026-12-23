import { afterAll, describe, expect, it } from "bun:test"
import { Effect, Exit, Schema, Scope } from "effect"
import { TrustState } from "@runbooks/core/protocol"
import { makeEngineClient } from "./engine.ts"
import { fakeMain } from "./fakeMain.ts"
import { makeLiveStore } from "./live.ts"
import { makeWindowCommands } from "./palette/windowCommands.ts"

const scope = Effect.runSync(Scope.make())
afterAll(() => Effect.runSync(Scope.close(scope, Exit.void)))

const HASH = `sha256:${"0".repeat(64)}`

function showing(trust: Record<string, unknown>) {
  const engine = Effect.runSync(
    Scope.provide(makeEngineClient(fakeMain(() => undefined).bridge), scope),
  )
  const commands = makeWindowCommands(engine)
  const live = makeLiveStore()
  live.set({
    blocks: new Map(),
    trust: Schema.decodeUnknownSync(TrustState)({ ...trust, hash: HASH }),
  })
  let forgets = 0
  commands.publish("trust", {
    live,
    forget: () =>
      Effect.sync(() => {
        forgets += 1
      }),
  })
  const listed = () =>
    commands
      .commands(commands.now())
      .filter((command) => command._tag === "Action" && command.unlisted !== true)
      .map((command) => command.id)
  return { commands, listed, forgets: () => forgets }
}

describe("Stop Trusting This Runbook", () => {
  it("has that name, and says at its right that this session stays trusted", () => {
    const { commands } = showing({ trusted: true, remembered: true })
    const forget = commands.commands(commands.now()).find(({ id }) => id === "forgetTrust")
    expect(forget?._tag === "Action" ? [forget.label, forget.hint] : undefined).toEqual([
      "Stop Trusting This Runbook",
      "This session stays trusted",
    ])
  })

  it("is listed, and runs, while the shown session's trust is remembered: it asks to forget it", () => {
    const { commands, listed, forgets } = showing({ trusted: true, remembered: true })
    expect(listed()).toContain("forgetTrust")
    expect(commands.run("forgetTrust")).toBe(true)
    expect(forgets()).toBe(1)
  })

  it.each([
    ["a trust not remembered", { trusted: true }],
    ["an untrusted session", { trusted: false }],
    ["a runbook that changed since", { trusted: false, changed: { _tag: "Unnamed" } }],
  ])("is neither listed nor run for %s", (_, trust) => {
    const { commands, listed, forgets } = showing(trust)
    expect(listed()).not.toContain("forgetTrust")
    expect(commands.run("forgetTrust")).toBe(false)
    expect(forgets()).toBe(0)
  })

  it("is neither listed nor run with no runbook shown", () => {
    const engine = Effect.runSync(
      Scope.provide(makeEngineClient(fakeMain(() => undefined).bridge), scope),
    )
    const commands = makeWindowCommands(engine)
    expect(commands.run("forgetTrust")).toBe(false)
  })
})
