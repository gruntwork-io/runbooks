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

function asked(requests: SessionRequests): string[] {
  const heard: string[] = []
  stops.push(requests.onSwitchSession(() => heard.push("switch")))
  stops.push(requests.onRenameSession(() => heard.push("rename")))
  stops.push(requests.onResetSession(() => heard.push("reset")))
  return heard
}

function windowCommands() {
  const engine = Effect.runSync(
    Scope.provide(makeEngineClient(fakeMain(() => undefined).bridge), scope),
  )
  return makeWindowCommands(engine)
}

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

  it("are Reload and Close Runbook in the Header menu's Runbook section, the others in its Session section, all but Switch Session… off with no runbook open", () => {
    const listed = (commands: ReturnType<typeof windowCommands>) =>
      commands
        .commands(commands.now())
        .flatMap((command) =>
          command._tag === "Action" &&
          (command.headerMenu === "Session" ||
            command.id === "reloadRunbook" ||
            command.id === "closeRunbook")
            ? [[command.label, command.headerMenu, command.disabled === true]]
            : [],
        )
    expect(listed(windowCommands())).toEqual([
      ["Reload", "Runbook", true],
      ["Switch Session…", "Session", false],
      ["Rename Session", "Session", true],
      ["Start New Session", "Session", true],
      ["Close Runbook", "Runbook", true],
    ])
    expect(listed(withRunbook())).toEqual([
      ["Reload", "Runbook", false],
      ["Switch Session…", "Session", false],
      ["Rename Session", "Session", false],
      ["Start New Session", "Session", false],
      ["Close Runbook", "Runbook", false],
    ])
  })

  it("copy and open for the session, asking their own window, and only with a runbook open", () => {
    const COPIES = ["copySessionName", "openSessionFolder", "copySessionFolder", "copyRunbookPath"]
    const listed = (commands: ReturnType<typeof windowCommands>) =>
      commands
        .commands(commands.now())
        .flatMap((command) =>
          command._tag === "Action" && COPIES.includes(command.id)
            ? [[command.label, command.unlisted === true, command.disabled === true]]
            : [],
        )
    const labels = [
      "Copy Session Name",
      "Open Session Folder",
      "Copy Session Folder Path",
      "Copy Runbook Path",
    ]
    expect(listed(windowCommands())).toEqual(labels.map((label) => [label, true, true]))
    const commands = withRunbook()
    expect(listed(commands).map(([, , disabled]) => disabled)).toEqual([false, false, true, false])
    commands.publish("sessionFolder", "/data/v1/sessions/1")
    expect(listed(commands)).toEqual(labels.map((label) => [label, false, false]))
    const actions: string[] = []
    stops.push(commands.sessions.onSessionAction((action) => actions.push(action)))
    for (const id of COPIES) expect(commands.run(id)).toBe(true)
    expect(actions).toEqual(["copyName", "openFolder", "copyFolder", "copyRunbook"])
  })

  it("are window commands main sends, which the palette lists, but for those that need a runbook with none open", () => {
    const unlisted = (commands: ReturnType<typeof windowCommands>) =>
      commands
        .commands(commands.now())
        .filter((command) => SESSION_COMMANDS.includes(command.id))
        .map((command) => [command.id, command._tag === "Action" && command.unlisted === true])
    expect(unlisted(windowCommands())).toEqual([
      ["switchSession", false],
      ["renameSession", true],
      ["resetSession", true],
    ])
    expect(unlisted(withRunbook())).toEqual(SESSION_COMMANDS.map((id) => [id, false]))
    expect(
      SESSION_COMMANDS.filter((id) => !WINDOW_COMMANDS.some((command) => command === id)),
    ).toEqual([])
  })
})
