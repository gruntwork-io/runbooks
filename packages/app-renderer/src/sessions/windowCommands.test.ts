import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { WINDOW_COMMANDS } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fakeMain } from "../fakeMain.ts"
import { makeWindowCommands } from "../palette/windowCommands.ts"
import type { SessionRequests } from "./requests.ts"

const stops: Array<() => void> = []
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
})
const scope = Effect.runSync(Scope.make())
afterAll(() => Effect.runSync(Scope.close(scope, Exit.void)))

const SESSION_COMMANDS: Array<string> = ["switchSession", "renameSession", "resetSession"]

/** What each command asked of the sessions: the requests' listeners, in order. */
function asked(requests: SessionRequests): string[] {
  const heard: string[] = []
  stops.push(requests.onSwitchSession(() => heard.push("switch")))
  stops.push(requests.onRenameSession(() => heard.push("rename")))
  stops.push(requests.onResetSession(() => heard.push("reset")))
  return heard
}

/** The window's commands, from every package's source, as the page makes them. */
function windowCommands() {
  const engine = Effect.runSync(
    Scope.provide(makeEngineClient(fakeMain(() => undefined).bridge), scope),
  )
  return makeWindowCommands(engine)
}

/** The window's commands with a runbook open: it publishes its places (`navigation.ts`). */
function withRunbook() {
  const commands = windowCommands()
  commands.publish("navigation", {
    sections: () => [],
    jump: () => undefined,
    pages: undefined,
    showHidden: () => false,
  })
  return commands
}

describe("the sessions package's window commands", () => {
  it("opens the Sessions dialog for switchSession, the name's field for renameSession, and starts over for resetSession", () => {
    const commands = withRunbook()
    const heard = asked(commands.sessions)
    expect(commands.run("switchSession")).toBe(true)
    expect(heard).toEqual(["switch"])
    expect(commands.run("renameSession")).toBe(true)
    expect(heard).toEqual(["switch", "rename"])
    expect(commands.run("resetSession")).toBe(true)
    expect(heard).toEqual(["switch", "rename", "reset"])
  })

  it("ask only their own window, of two", () => {
    const one = windowCommands()
    const other = windowCommands()
    const heardByOne = asked(one.sessions)
    const heardByOther = asked(other.sessions)
    expect(other.run("switchSession")).toBe(true)
    expect(heardByOther).toEqual(["switch"])
    expect(heardByOne).toEqual([])
  })

  it("with no runbook open, open the Sessions dialog, and neither rename nor reset", () => {
    const commands = windowCommands()
    const heard = asked(commands.sessions)
    expect(commands.run("renameSession")).toBe(false)
    expect(commands.run("resetSession")).toBe(false)
    expect(commands.run("switchSession")).toBe(true)
    expect(heard).toEqual(["switch"])
  })

  it("are the Header menu's Session section, as today's: Switch Session… always, Rename Session, Reset Session and Close Runbook while a runbook is open", () => {
    const listed = (commands: ReturnType<typeof windowCommands>) =>
      commands
        .commands(commands.now())
        .flatMap((command) =>
          command._tag === "Action" && command.headerMenu === "Session"
            ? [[command.label, command.headerMenu, command.disabled === true]]
            : [],
        )
    expect(listed(windowCommands())).toEqual([
      ["Switch Session…", "Session", false],
      ["Rename Session", "Session", true],
      ["Reset Session", "Session", true],
      ["Close Runbook", "Session", true],
    ])
    expect(listed(withRunbook())).toEqual([
      ["Switch Session…", "Session", false],
      ["Rename Session", "Session", false],
      ["Reset Session", "Session", false],
      ["Close Runbook", "Session", false],
    ])
  })

  it("are window commands main sends, which the palette doesn't list", () => {
    const commands = windowCommands()
    const ours = commands
      .commands(commands.now())
      .filter((command) => SESSION_COMMANDS.includes(command.id))
    expect(ours.map((command) => command.id)).toEqual(SESSION_COMMANDS)
    expect(ours.map((command) => command._tag === "Action" && command.unlisted)).toEqual(
      SESSION_COMMANDS.map(() => true),
    )
    expect(
      SESSION_COMMANDS.filter((id) => !WINDOW_COMMANDS.some((command) => command === id)),
    ).toEqual([])
  })
})
