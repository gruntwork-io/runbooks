import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { WINDOW_COMMANDS } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fakeMain } from "../fakeMain.ts"
import { makeWindowCommands } from "../palette/windowCommands.ts"
import { onRenameSession, onSwitchSession } from "./requests.ts"

const stops: Array<() => void> = []
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
})
const scope = Effect.runSync(Scope.make())
afterAll(() => Effect.runSync(Scope.close(scope, Exit.void)))

/** What each command asked of the sessions: the requests' listeners, in order. */
function asked(): string[] {
  const heard: string[] = []
  stops.push(onSwitchSession(() => heard.push("switch")))
  stops.push(onRenameSession(() => heard.push("rename")))
  return heard
}

/** The window's commands, from every package's source, as the page makes them. */
function windowCommands() {
  const engine = Effect.runSync(
    Scope.provide(makeEngineClient(fakeMain(() => undefined).bridge), scope),
  )
  return makeWindowCommands(engine)
}

describe("the sessions package's window commands", () => {
  it("opens the Sessions dialog for switchSession, and the name's field for renameSession", () => {
    const heard = asked()
    const commands = windowCommands()
    expect(commands.run("switchSession")).toBe(true)
    expect(heard).toEqual(["switch"])
    expect(commands.run("renameSession")).toBe(true)
    expect(heard).toEqual(["switch", "rename"])
  })

  it("are window commands main sends, which the palette doesn't list", () => {
    const commands = windowCommands()
    const ours = commands
      .commands(commands.now())
      .filter((command) => command.id === "switchSession" || command.id === "renameSession")
    expect(ours.map((command) => command.id)).toEqual(["switchSession", "renameSession"])
    expect(ours.map((command) => command._tag === "Action" && command.unlisted)).toEqual([
      true,
      true,
    ])
    expect(WINDOW_COMMANDS).toContain("switchSession")
    expect(WINDOW_COMMANDS).toContain("renameSession")
  })
})
