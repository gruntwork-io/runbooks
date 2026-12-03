import { describe, it, expect, vi, beforeEach } from "vitest"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useState, type ReactNode } from "react"
import { ApiProvider } from "@/contexts/ApiContext"
import { makeTestApi, type TestApi } from "@/test/test-api"
import { SessionMenu } from "../SessionMenu"

// The IPC boundary is the only thing faked: the main process owns the
// session and knows the other sessions' names.
let testApi: TestApi
const withApi = {
  wrapper: ({ children }: { children: ReactNode }) => (
    <ApiProvider api={testApi.api}>{children}</ApiProvider>
  ),
}

/** The menu as the header holds it: the name is the app's state. */
function Harness({
  onRenamed,
  onOpenSessions = vi.fn(),
}: {
  onRenamed: (name: string) => void
  onOpenSessions?: () => void
}) {
  const [name, setName] = useState("elegant-elephant")
  return (
    <>
      <SessionMenu
        sessionName={name}
        sessionDir="/sessions/0190-elegant"
        onSessionRenamed={(renamed) => {
          setName(renamed)
          onRenamed(renamed)
        }}
        onOpenSessions={onOpenSessions}
      />
      <button>Elsewhere</button>
    </>
  )
}

/** The session's name on the menu's button. */
const shownName = () => screen.getByTestId("session-name")

/** Render the menu and pick Rename Session; returns the field and the onRenamed spy. */
async function startRenaming() {
  const onRenamed = vi.fn()
  render(<Harness onRenamed={onRenamed} />, withApi)
  await userEvent.click(screen.getByRole("button", { name: /^Session/ }))
  await userEvent.click(await screen.findByRole("menuitem", { name: "Rename Session" }))
  const field = await screen.findByRole("textbox", { name: "Session name" })
  await waitFor(() => expect(field).toHaveFocus())
  return { field, onRenamed }
}

describe("SessionMenu", () => {
  beforeEach(() => {
    testApi = makeTestApi()
  })

  it("names the session on its button, with no button to copy the name", () => {
    render(<Harness onRenamed={vi.fn()} />, withApi)

    expect(shownName()).toHaveTextContent("elegant-elephant")
    expect(screen.queryByRole("button", { name: "Copy session name" })).not.toBeInTheDocument()
  })

  it("copies the session's directory from the menu, and says so", async () => {
    const user = userEvent.setup()
    render(<Harness onRenamed={vi.fn()} />, withApi)

    await user.click(screen.getByRole("button", { name: /^Session/ }))
    await user.click(await screen.findByRole("menuitem", { name: "Copy session directory" }))

    expect(await navigator.clipboard.readText()).toBe("/sessions/0190-elegant")
    expect(
      await screen.findByRole("menuitem", { name: "Session directory copied" }),
    ).toBeInTheDocument()
    expect(testApi.invoke).not.toHaveBeenCalled()
  })

  it("opens the Sessions dialog once the menu has closed", async () => {
    const onOpenSessions = vi.fn()
    render(<Harness onRenamed={vi.fn()} onOpenSessions={onOpenSessions} />, withApi)

    await userEvent.click(screen.getByRole("button", { name: /^Session/ }))
    await userEvent.click(await screen.findByRole("menuitem", { name: "Switch Session…" }))

    await waitFor(() => expect(onOpenSessions).toHaveBeenCalledTimes(1))
  })

  it("resets the session from the menu", async () => {
    testApi.handle("native:reset-session", () => ({ ok: true as const }))
    render(<Harness onRenamed={vi.fn()} />, withApi)

    await userEvent.click(screen.getByRole("button", { name: /^Session/ }))
    await userEvent.click(await screen.findByRole("menuitem", { name: "Reset Session" }))

    expect(testApi.invoke).toHaveBeenCalledWith("native:reset-session")
  })

  it("turns into a field with the name selected when Rename is chosen", async () => {
    const { field } = await startRenaming()

    expect(field).toHaveValue("elegant-elephant")
    expect(field).toHaveFocus()
    // Typing replaces the selected name.
    await userEvent.keyboard("x")
    expect(field).toHaveValue("x")
  })

  it("renames the session on Enter and shows the name the main process returns", async () => {
    testApi.handle("session:rename", () => ({ name: "prod-deploy" }))
    const { onRenamed } = await startRenaming()

    await userEvent.keyboard("prod-deploy{Enter}")

    expect(testApi.invoke).toHaveBeenCalledWith("session:rename", { name: "prod-deploy" })
    await waitFor(() => expect(shownName()).toHaveTextContent("prod-deploy"))
    expect(onRenamed).toHaveBeenCalledWith("prod-deploy")
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument()
  })

  it("lowercases what is typed and stops at 63 characters", async () => {
    const { field } = await startRenaming()

    await userEvent.keyboard("Prod-Deploy")
    expect(field).toHaveValue("prod-deploy")

    await userEvent.clear(field)
    await userEvent.type(field, "a".repeat(70))
    expect(field).toHaveValue("a".repeat(63))
  })

  it("explains a name that is not allowed without asking the main process", async () => {
    const { field, onRenamed } = await startRenaming()

    await userEvent.keyboard("prod deploy{Enter}")

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Use lowercase letters, digits and hyphens",
    )
    expect(field).toBeInvalid()
    expect(testApi.invoke).not.toHaveBeenCalled()
    expect(onRenamed).not.toHaveBeenCalled()

    // The message goes once the name is edited.
    await userEvent.keyboard("{Backspace}")
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("shows the main process's reason when it refuses the name, and keeps the field open", async () => {
    testApi.handle("session:rename", () => {
      throw new Error("Another session is already named brave-otter.")
    })
    const { field, onRenamed } = await startRenaming()

    await userEvent.keyboard("brave-otter{Enter}")

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Another session is already named brave-otter.",
    )
    expect(onRenamed).not.toHaveBeenCalled()
    await waitFor(() => expect(field).toHaveFocus())
    expect(field).toHaveValue("brave-otter")
  })

  it("leaves the name as it was on Escape", async () => {
    const { onRenamed } = await startRenaming()

    await userEvent.keyboard("prod-deploy{Escape}")

    await waitFor(() => expect(shownName()).toHaveTextContent("elegant-elephant"))
    expect(testApi.invoke).not.toHaveBeenCalled()
    expect(onRenamed).not.toHaveBeenCalled()
  })

  it("gives the focus back to the Session button once the rename ends", async () => {
    await startRenaming()

    await userEvent.keyboard("{Escape}")

    await waitFor(() => expect(screen.getByRole("button", { name: /^Session/ })).toHaveFocus())
  })

  it("leaves the name as it was when the field loses focus", async () => {
    await startRenaming()

    await userEvent.keyboard("prod-deploy")
    await userEvent.click(screen.getByRole("button", { name: "Elsewhere" }))

    await waitFor(() => expect(shownName()).toHaveTextContent("elegant-elephant"))
    expect(testApi.invoke).not.toHaveBeenCalled()
  })

  it("drops the spaces around a name before checking or sending it", async () => {
    testApi.handle("session:rename", () => ({ name: "prod-deploy" }))
    await startRenaming()

    await userEvent.keyboard("  prod-deploy {Enter}")

    expect(testApi.invoke).toHaveBeenCalledWith("session:rename", { name: "prod-deploy" })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("treats the name with spaces around it as unchanged", async () => {
    const { field } = await startRenaming()

    await userEvent.clear(field)
    await userEvent.keyboard(" elegant-elephant {Enter}")

    await waitFor(() => expect(shownName()).toHaveTextContent("elegant-elephant"))
    expect(testApi.invoke).not.toHaveBeenCalled()
  })

  it("keeps the field, disabled, while the main process renames, even if it loses focus", async () => {
    const renames = testApi.hold("session:rename")
    const { field, onRenamed } = await startRenaming()
    expect(field).toHaveAttribute("aria-invalid", "false")

    await userEvent.keyboard("prod-deploy{Enter}")
    expect(field).toBeDisabled()
    fireEvent.blur(field)
    expect(screen.getByRole("textbox", { name: "Session name" })).toBe(field)

    renames[0]!.resolve({ name: "prod-deploy" })
    await waitFor(() => expect(shownName()).toHaveTextContent("prod-deploy"))
    expect(onRenamed).toHaveBeenCalledWith("prod-deploy")
  })

  it("lets the user edit again after the main process refuses the name", async () => {
    const renames = testApi.hold("session:rename")
    const { field } = await startRenaming()

    await userEvent.keyboard("brave-otter{Enter}")
    // The page takes focus from the disabled field at its next frame, so a
    // main process slower than a frame answers a field without focus.
    await waitFor(() => expect(field).not.toHaveFocus())
    renames[0]!.reject(new Error("Another session is already named brave-otter."))

    await screen.findByRole("alert")
    expect(field).toBeEnabled()
    expect(field).toHaveFocus()
    expect(field).toHaveAttribute("aria-invalid", "true")
    await userEvent.keyboard("{Backspace}")
    expect(field).toHaveValue("brave-otte")
    expect(field).toHaveAttribute("aria-invalid", "false")
  })

  it("closes the field without a rename when Enter is pressed on the unchanged name", async () => {
    await startRenaming()

    await userEvent.keyboard("{Enter}")

    await waitFor(() => expect(shownName()).toHaveTextContent("elegant-elephant"))
    expect(testApi.invoke).not.toHaveBeenCalled()
  })
})
