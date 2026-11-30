import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import type { CustomCaView } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fails, fakeMain } from "../fakeMain.ts"
import { installDom } from "../testDom.ts"

// The Custom CA Certificate dialog over a main that answers as the test
// says, in a jsdom page (testDom.ts).
const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { CustomCaDialog, customCaCommands, makeDialogOpener } = await import("./customCaDialog.tsx")
const { makeWindowCommands } = await import("../palette/windowCommands.ts")

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  // React's updates still queued (an answer's alert) run while the page is
  // there: after the last test, afterAll takes `window` away.
  await act(() => Bun.sleep(0))
  cleanup()
  for (const scope of scopes.splice(0)) Effect.runSync(Scope.close(scope, Exit.void))
})

/** The settings view main streams, with `caBundleFile`, as the engine encodes it. */
const settings = (caBundleFile: string | null) => ({
  settings: {
    theme: "system",
    instructionMode: false,
    runbookWidth: null,
    askAboutGeneratedFiles: true,
    caBundleFile,
    proxy: null,
    agentAccess: false,
    confirmAgentRuns: true,
    recentGitHubHosts: [],
    lastSelectedGitHubHost: null,
    recentGitLabHosts: [],
    lastSelectedGitLabHost: null,
    hiddenInRunbooks: [],
  },
  file: "/data/settings.json",
  problems: [],
})

const ROOT = {
  subject: "Corp Root CA",
  issuer: "Corp Root CA",
  validFrom: "2025-01-01T00:00:00.000Z",
  validTo: "2999-01-01T00:00:00.000Z",
  fingerprint256: "AB:CD",
  isCa: true,
}
const LEAF = {
  subject: "corp.example",
  issuer: "Corp Root CA",
  validFrom: "2020-01-01T00:00:00.000Z",
  validTo: "2021-01-01T00:00:00.000Z",
  fingerprint256: "EF:01",
  isCa: false,
}

/**
 * The dialog, opened, over a main that gives `views` to GetCustomCa in
 * turn (the last for the rest) and `answer` to the other commands.
 */
const opened = (
  views: ReadonlyArray<CustomCaView>,
  answer: (tag: string) => unknown = () => null,
) => {
  let read = 0
  const main = fakeMain((tag) =>
    tag === "GetCustomCa" ? views[Math.min(read++, views.length - 1)] : answer(tag),
  )
  const scope = Effect.runSync(Scope.make())
  scopes.push(scope)
  const engine = Effect.runSync(Scope.provide(makeEngineClient(main.bridge), scope))
  const opener = makeDialogOpener()
  render(<CustomCaDialog engine={engine} opener={opener} />)
  act(() => opener.open())
  return { main, opener }
}

/** Waits a turn at a time until `holds`, as main's answers arrive on later turns. */
const until = async (holds: () => boolean) => {
  for (let i = 0; i < 200 && !holds(); i++) await act(() => Bun.sleep(5))
  if (!holds()) throw new Error("It did not happen within a second.")
}

const sent = (main: ReturnType<typeof fakeMain>, tag: string) =>
  main.asked.filter((asked) => asked.tag === tag).map(({ payload }) => payload)

describe("the Custom CA Certificate dialog", () => {
  it("shows nothing until opened, then that no custom CA is set, and asks main to choose a file", async () => {
    const user = userEvent.setup()
    const { main } = opened([{ certificates: [] }])
    expect(screen.getByRole("dialog", { name: "Custom CA Certificate" })).toBeDefined()
    expect(screen.getByText("Loading…")).toBeDefined()
    main.stream("WatchSettings", [settings(null)])
    await until(() => screen.queryByText("No custom CA certificate is set.") !== null)
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull()
    await user.click(screen.getByRole("button", { name: "Choose File…" }))
    await until(() => sent(main, "SendAppCommand").length === 1)
    expect(sent(main, "SendAppCommand")).toEqual([{ command: "chooseCustomCa" }])
  })

  it("shows the file's certificates, and removes the setting", async () => {
    const user = userEvent.setup()
    const { main } = opened([{ path: "/certs/corp.pem", certificates: [ROOT, LEAF] }])
    main.stream("WatchSettings", [settings("/certs/corp.pem")])
    await until(() => screen.queryByText("/certs/corp.pem") !== null)
    expect(screen.getByText("/certs/corp.pem").getAttribute("title")).toBe("/certs/corp.pem")
    const [root, leaf] = screen.getAllByRole("listitem").map((item) => item.textContent)
    expect(root).toContain("Corp Root CA")
    expect(root).toContain("Self-signed · Expires ")
    expect(root).not.toContain("Not a CA certificate")
    expect(leaf).toContain("Issued by Corp Root CA · Expired ")
    expect(leaf).toContain(" · Not a CA certificate")
    expect(screen.getAllByTitle("SHA-256 fingerprint").map((print) => print.textContent)).toEqual([
      "AB:CD",
      "EF:01",
    ])
    await user.click(screen.getByRole("button", { name: "Remove" }))
    await until(() => sent(main, "ChangeSettings").length === 1)
    expect(sent(main, "ChangeSettings")).toEqual([{ changes: { caBundleFile: null } }])
    expect(screen.getByRole("button", { name: "Choose Another File…" })).toBeDefined()
  })

  it("reads the custom CA again after each change to the settings", async () => {
    const { main } = opened([
      { certificates: [] },
      { path: "/certs/key.pem", certificates: [], error: "The file has no certificates." },
    ])
    main.stream("WatchSettings", [settings(null)])
    await until(() => screen.queryByText("No custom CA certificate is set.") !== null)
    main.stream("WatchSettings", [settings("/certs/key.pem")])
    await until(() => screen.queryByText("Not trusted: The file has no certificates.") !== null)
    expect(sent(main, "GetCustomCa")).toHaveLength(2)
  })

  it("says why main refused what was asked, and that nothing changed", async () => {
    const user = userEvent.setup()
    const { main } = opened([{ certificates: [] }], (tag) =>
      tag === "SendAppCommand"
        ? fails({
            _tag: "Forbidden",
            command: "SendAppCommand",
            origin: "agent",
            reason: "personOnly",
          })
        : null,
    )
    main.stream("WatchSettings", [settings(null)])
    await until(() => screen.queryByRole("button", { name: "Choose File…" }) !== null)
    await user.click(screen.getByRole("button", { name: "Choose File…" }))
    await until(() => screen.queryByRole("alert") !== null)
    expect(screen.getByRole("alert").textContent).toContain("so nothing changed")
  })

  it("says why the settings file took no Remove", async () => {
    const user = userEvent.setup()
    const { main } = opened([{ path: "/certs/corp.pem", certificates: [ROOT] }], (tag) =>
      tag === "ChangeSettings"
        ? { _tag: "ReadOnly", problem: { _tag: "Newer", version: 2 } }
        : null,
    )
    main.stream("WatchSettings", [settings("/certs/corp.pem")])
    await until(() => screen.queryByRole("button", { name: "Remove" }) !== null)
    await user.click(screen.getByRole("button", { name: "Remove" }))
    await until(() => screen.queryByRole("alert") !== null)
    expect(screen.getByRole("alert").textContent).toBe(
      "The setting can't be saved: a newer Runbooks wrote the settings file.",
    )
  })

  it("closes on Done and on Escape", async () => {
    const user = userEvent.setup()
    const { opener } = opened([{ certificates: [] }])
    await user.click(screen.getByRole("button", { name: "Done" }))
    expect(screen.queryByRole("dialog")).toBeNull()
    act(() => opener.open())
    expect(screen.getByRole("dialog")).toBeDefined()
    await user.keyboard("{Escape}")
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("opens when the window runs the menu's customCa command, which the palette doesn't list", () => {
    const main = fakeMain(() => ({ certificates: [] }))
    const scope = Effect.runSync(Scope.make())
    scopes.push(scope)
    const engine = Effect.runSync(Scope.provide(makeEngineClient(main.bridge), scope))
    const opener = makeDialogOpener()
    const commands = makeWindowCommands(engine, [customCaCommands(opener)])
    render(<CustomCaDialog engine={engine} opener={opener} />)
    expect(screen.queryByRole("dialog")).toBeNull()
    let ran = false
    act(() => {
      ran = commands.run("customCa")
    })
    expect(ran).toBe(true)
    expect(screen.getByRole("dialog")).toBeDefined()
    const listed = commands.commands(commands.now()).filter((command) => command.id === "customCa")
    expect(listed.map((command) => command._tag === "Action" && command.unlisted)).toEqual([true])
  })
})
