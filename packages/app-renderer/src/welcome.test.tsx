import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { makeEngineClient } from "./engine.ts"
import { fakeMain } from "./fakeMain.ts"
import { installDom } from "./testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { cleanup, render, screen, within } = await import("@testing-library/react")
const { Welcome } = await import("./welcome.tsx")
const { makeSessionRequests } = await import("./sessions/requests.ts")

const scopes: Scope.Closeable[] = []
afterEach(() => {
  cleanup()
  for (const scope of scopes.splice(0)) Effect.runSync(Scope.close(scope, Exit.void))
})

const welcome = () => {
  const scope = Effect.runSync(Scope.make())
  scopes.push(scope)
  const engine = Effect.runSync(
    Scope.provide(makeEngineClient(fakeMain(() => undefined).bridge), scope),
  )
  render(
    <Welcome
      engine={engine}
      requests={makeSessionRequests()}
      openFromUrl={() => {}}
      onOpened={() => {}}
      version="0.34.0"
    />,
  )
  return screen.getByRole("region", { name: "Open a runbook to get started." })
}

describe("the welcome screen", () => {
  it("shows the Runbooks logo above the line that says to open a runbook", () => {
    const region = welcome()
    const logo = within(region).getByRole("img", { name: "Gruntwork Runbooks" })
    const line = within(region).getByRole("heading", { name: "Open a runbook to get started." })
    expect(logo.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it("offers Open Runbook, Open from URL and Install command line tool, with no card for the command line beside Install command line tool", () => {
    const region = welcome()
    expect(region.textContent).not.toContain("on the command line")
    expect(within(region).queryByText("runbooks path/to/runbook")).toBeNull()
    expect(
      within(region)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual([
      "Open RunbookBrowse for a runbook file or directory, or press ⌘O",
      "Open from URLPaste a GitHub or GitLab URL to a runbook",
      "Install command line tool Install the runbooks command in your PATH to open runbooks from the terminal",
    ])
  })

  it("says, in a card after Install command line tool, that a runbook dropped onto the window opens", () => {
    const region = welcome()
    const card = within(region).getByText("Drag & drop").closest(".welcome-way")
    if (card === null) throw new Error("Drag & drop is in no card.")
    expect(card.textContent).toBe("Drag & dropDrop a runbook file or directory onto this window")
    expect(card.tagName).not.toBe("BUTTON")
    const install = within(region).getByRole("button", { name: /^Install command line tool/ })
    expect(install.compareDocumentPosition(card)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })

  it("says the app's version under the ways", () => {
    const region = welcome()
    const version = within(region).getByText("Runbooks v0.34.0")
    const ways = within(region).getAllByRole("button")
    const last = ways[ways.length - 1]
    expect(last?.compareDocumentPosition(version)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })
})
