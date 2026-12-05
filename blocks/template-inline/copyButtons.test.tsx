import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from "bun:test"
import { Schema } from "effect"
import { installClipboard, installDom } from "@runbooks/ui/test-dom"
import { RenderedFile } from "./block.ts"

// TemplateInline's two copy buttons, today's (CodeFileHeader.tsx), in a
// jsdom page (@runbooks/ui/test-dom): what a click puts on the clipboard,
// and what the button says of it. The clipboard is the test's own
// (`installClipboard`), which writes what the buttons copy to a list; the
// timers are fake, so the check mark's two seconds hold under any load.
const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { TemplateInlineView } = await import("./View.tsx")
afterEach(cleanup)
beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

const decode = Schema.decodeUnknownSync(RenderedFile)

/** The view of the file the engine rendered, `file`, as its view data. */
const draw = (file: unknown) =>
  render(<TemplateInlineView viewData={{ _tag: "Read", data: decode(file) }} />)

/** The view while the engine reads the file. */
const drawReading = () => render(<TemplateInlineView viewData={{ _tag: "Reading" }} />)

const button = (name: string) => screen.getByRole("button", { name })
const checked = (name: string) => button(name).querySelector(".lucide-check") !== null

/** Clicks `name`, and lets the copy it makes end. */
const click = (name: string) => act(async () => void fireEvent.click(button(name)))

/** Lets `ms` milliseconds pass: each timer due by then runs. */
const wait = (ms: number) => act(() => void jest.advanceTimersByTime(ms))

describe("TemplateInline's copy buttons", () => {
  it("copy the file's text and its path as the block shows them, each saying it did with a check mark", async () => {
    const written = installClipboard()
    draw({ _tag: "Rendered", file: "config/edge.yaml", text: "name: edge\nkey: <redacted>\n" })

    await click("Copy raw file")
    expect(written).toEqual(["name: edge\nkey: <redacted>\n"])
    expect(checked("Copy raw file")).toBe(true)
    expect(button("Copy raw file").title).toBe("Copied!")
    expect(screen.getByRole("status", { name: "Copy raw file" }).textContent).toBe("Copied!")
    // The other button says nothing of it.
    expect(checked("Copy local path")).toBe(false)
    expect(button("Copy local path").title).toBe("Copy local path")

    await click("Copy local path")
    expect(written.at(-1)).toBe("config/edge.yaml")
    expect(checked("Copy local path")).toBe(true)
  })

  it("copy the file's own text, not the marks the block shows for an invisible character, which the file doesn't hold", async () => {
    const written = installClipboard()
    draw({
      _tag: "Rendered",
      file: "app.yaml",
      text: "name:[U+200B] edge\n",
      raw: "name:\u200B edge\n",
    })
    await click("Copy raw file")
    expect(written).toEqual(["name:\u200B edge\n"])
  })

  it("show the check mark for two seconds, as today's", async () => {
    installClipboard()
    draw({ _tag: "Rendered", file: "app.yaml", text: "a" })
    await click("Copy local path")
    expect(checked("Copy local path")).toBe(true)
    wait(1999)
    expect(checked("Copy local path")).toBe(true)
    wait(1)
    expect(checked("Copy local path")).toBe(false)
    expect(button("Copy local path").title).toBe("Copy local path")
    expect(screen.getByRole("status", { name: "Copy local path" }).textContent).toBe("")
  })

  it("offer no Copy raw file for a file cut to show, which would copy part of it", () => {
    draw({ _tag: "Rendered", file: "big.txt", text: "x".repeat(10), cut: 5 })
    expect(screen.queryByRole("button", { name: "Copy raw file" })).toBeNull()
    expect(button("Copy local path")).toBeDefined()
  })

  it("are not there before the file renders, or when it can't", () => {
    drawReading()
    expect(screen.queryAllByRole("button")).toEqual([])
    cleanup()
    for (const file of [
      { _tag: "Failed", file: "app.yaml", message: "boom" },
      { _tag: "TookTooLong", file: "app.yaml" },
    ]) {
      draw(file)
      expect(screen.queryAllByRole("button")).toEqual([])
      cleanup()
    }
  })

  it("say why when the clipboard takes nothing, with no check mark, for as long as it takes to read", async () => {
    installClipboard(() => Promise.reject(new Error("Clipboard is busy.")))
    draw({ _tag: "Rendered", file: "app.yaml", text: "a" })
    await click("Copy raw file")
    expect(button("Copy raw file").title).toBe("Not copied: Clipboard is busy.")
    expect(screen.getByRole("status", { name: "Copy raw file" }).textContent).toBe(
      "Not copied: Clipboard is busy.",
    )
    expect(checked("Copy raw file")).toBe(false)
    wait(5999)
    expect(button("Copy raw file").title).toBe("Not copied: Clipboard is busy.")
    wait(1)
    expect(button("Copy raw file").title).toBe("Copy raw file")
  })
})
