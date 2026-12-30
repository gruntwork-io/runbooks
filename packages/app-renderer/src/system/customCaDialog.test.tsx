import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import type { CustomCaView } from "@runbooks/core/protocol"
import { makeEngineClient } from "../engine.ts"
import { fails, fakeMain } from "../fakeMain.ts"
import { installDom } from "../testDom.ts"
import { SETTINGS } from "../test-utils/settings.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { CustomCaDialog, customCaCommands, makeDialogOpener } = await import("./customCaDialog.tsx")
const { makeWindowCommands } = await import("../palette/windowCommands.ts")
const { COMMAND_SOURCES } = await import("../palette/commands.ts")
const { App } = await import("../app.tsx")
const { findTextRanges } = await import("../find/matches.ts")

const scopes: Scope.Closeable[] = []
afterEach(async () => {
  // React's queued updates (an answer's alert) run while the page is there, not after afterAll takes `window`.
  await act(() => Bun.sleep(0))
  cleanup()
  for (const scope of scopes.splice(0)) Effect.runSync(Scope.close(scope, Exit.void))
})

const settings = (caBundleFile: string | null) => ({
  settings: { ...SETTINGS, caBundleFile },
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

const opened = (
  views: ReadonlyArray<CustomCaView | Promise<CustomCaView>>,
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
  const { container } = render(<CustomCaDialog engine={engine} opener={opener} />)
  act(() => opener.open())
  return { main, opener, container }
}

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
    expect(findTextRanges(document.body, "No custom CA")).toEqual([])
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

  it("has its list of certificates, named for a screen reader, take the focus by Tab", async () => {
    const user = userEvent.setup()
    const { main } = opened([{ path: "/certs/corp.pem", certificates: [ROOT, LEAF] }])
    main.stream("WatchSettings", [settings("/certs/corp.pem")])
    await until(() => screen.queryByRole("button", { name: "Remove" }) !== null)
    screen.getByRole("button", { name: "Remove" }).focus()
    await user.tab({ shift: true })
    expect(document.activeElement).toBe(screen.getByRole("list", { name: "Certificates" }))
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
    const slowRead = Bun.sleep(50).then((): CustomCaView => ({ certificates: [] }))
    const { main } = opened([slowRead], (tag) =>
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
    const choose = () => screen.getByRole("button", { name: "Choose File…" })
    await until(() => !choose().hasAttribute("disabled"))
    await user.click(choose())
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

  it("takes focus as it opens, gives it back to what had it as it closes, and adds no <style>, which the CSP would refuse", async () => {
    const run = document.body.appendChild(document.createElement("button"))
    run.textContent = "Run"
    try {
      run.focus()
      const styles = document.querySelectorAll("style").length
      const user = userEvent.setup()
      const { opener, container } = opened([{ certificates: [] }])
      const dialog = () => screen.getByRole("dialog", { name: "Custom CA Certificate" })
      await until(() => dialog().contains(document.activeElement))
      const backdrop = screen.getByTestId("custom-ca-backdrop")
      expect(container.contains(backdrop)).toBe(false)
      expect(container.contains(dialog())).toBe(false)
      expect(document.body.contains(backdrop)).toBe(true)
      expect(dialog().getAttribute("aria-modal")).toBe("true")
      expect(document.querySelectorAll("style").length).toBe(styles)
      expect(document.activeElement).not.toBe(run)
      await user.keyboard("{Escape}")
      await until(() => screen.queryByRole("dialog") === null)
      await until(() => document.activeElement === run)

      act(() => opener.open())
      await until(() => dialog().contains(document.activeElement))
      await user.click(screen.getByTestId("custom-ca-backdrop"))
      await until(() => screen.queryByRole("dialog") === null)
      await until(() => document.activeElement === run)
    } finally {
      run.remove()
    }
  })

  it("closes when focus leaves it for the page behind its backdrop, and gives focus back to what had it, as the window's other dialogs do", async () => {
    const run = document.body.appendChild(document.createElement("button"))
    const elsewhere = document.body.appendChild(document.createElement("button"))
    try {
      run.focus()
      opened([{ certificates: [] }])
      const dialog = () => screen.getByRole("dialog", { name: "Custom CA Certificate" })
      await until(() => dialog().contains(document.activeElement))
      await act(async () => {
        elsewhere.focus()
        await Bun.sleep(10)
      })
      await until(() => screen.queryByRole("dialog") === null)
      await act(() => Bun.sleep(10))
      expect(document.activeElement).toBe(run)
    } finally {
      run.remove()
      elsewhere.remove()
    }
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

  it("keeps its buttons below what scrolls, with the focus on Done each time it opens", async () => {
    const { opener } = opened([{ certificates: [] }])
    const done = () => screen.getByRole("button", { name: "Done" })
    for (let opening = 0; opening < 2; opening++) {
      await until(() => document.activeElement === done())
      const body = screen.getByRole("dialog").querySelector('[data-slot="dialog-body"]')!
      expect(body.contains(screen.getByRole("heading"))).toBe(true)
      expect(body.contains(done())).toBe(false)
      expect(body.contains(screen.getByRole("button", { name: "Choose File…" }))).toBe(false)
      act(() => opener.close())
      await until(() => screen.queryByRole("dialog") === null)
      act(() => opener.open())
    }
  })

  it("opens when the window runs the menu's customCa command", () => {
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
  })
})

describe("the window's Custom CA Certificate… items", () => {
  const windowWithDialog = async () => {
    const main = fakeMain(
      (tag) => {
        if (tag === "ListSessions") return []
        if (tag === "ListSavedSessions") return { sessions: [], more: false }
        if (tag === "GetCustomCa") return { certificates: [] }
        return undefined
      },
      new Set(["Events", "WatchSettings", "WatchWindowCommands"]),
    )
    const scope = Effect.runSync(Scope.make())
    scopes.push(scope)
    const engine = Effect.runSync(Scope.provide(makeEngineClient(main.bridge), scope))
    const opener = makeDialogOpener()
    const commands = makeWindowCommands(engine, [...COMMAND_SOURCES, customCaCommands(opener)])
    render(
      <>
        <App engine={engine} commands={commands} version="0.31.0" />
        <CustomCaDialog engine={engine} opener={opener} />
      </>,
    )
    await screen.findByRole("heading", { name: "Open a runbook to get started." })
  }
  const dialog = () => screen.queryByRole("dialog", { name: "Custom CA Certificate" })

  it("open the dialog from the palette's Preferences group, found by its keywords", async () => {
    const user = userEvent.setup()
    await windowWithDialog()
    await user.keyboard("{Control>}k{/Control}")
    const palette = screen.getByRole("dialog", { name: "Command Palette" })
    const preferences = [...palette.querySelectorAll("[cmdk-group]")].find(
      (group) => group.querySelector("[cmdk-group-heading]")?.textContent === "Preferences",
    )
    expect(
      [...(preferences?.querySelectorAll("[role=option]") ?? [])].map((each) => each.textContent),
    ).toContain("Custom CA Certificate…")
    await user.keyboard("tls{Enter}")
    await until(() => dialog() !== null)
  })

  it("open the dialog from the Header menu's Preferences", async () => {
    const user = userEvent.setup()
    await windowWithDialog()
    await user.click(screen.getByRole("button", { name: "Menu" }))
    const items = [
      ...screen.getByRole("menu").querySelectorAll("[role=menuitem], [role=separator]"),
    ].map((each) => each.textContent || "separator")
    const at = items.indexOf("Custom CA Certificate…")
    expect(items.slice(at - 1, at + 1)).toEqual(["separator", "Custom CA Certificate…"])
    await user.click(screen.getByRole("menuitem", { name: "Custom CA Certificate…" }))
    await until(() => dialog() !== null)
  })
})
