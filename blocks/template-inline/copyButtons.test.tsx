import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { installDom } from "@runbooks/ui/test-dom"
import { RenderedFile } from "./block.ts"

// TemplateInline's two copy buttons, today's (CodeFileHeader.tsx), in a
// jsdom page (@runbooks/ui/test-dom): what a click puts on the clipboard,
// and what the button says of it. user-event's setup gives the page its
// clipboard.
const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { TemplateInlineView } = await import("./View.tsx")
afterEach(cleanup)

const decode = Schema.decodeUnknownSync(RenderedFile)

/** The view of the file the engine rendered, `file`, as its view data. */
const draw = (file: unknown) =>
  render(<TemplateInlineView viewData={{ _tag: "Read", data: decode(file) }} />)

/** The view while the engine reads the file. */
const drawReading = () => render(<TemplateInlineView viewData={{ _tag: "Reading" }} />)

const button = (name: string) => screen.getByRole("button", { name })
const checked = (name: string) => button(name).querySelector(".lucide-check") !== null

/** Waits until `done` holds, for up to `millis`, each wait in `act`, as the page's updates are. */
const until = async (done: () => boolean, millis = 5000) => {
  const deadline = performance.now() + millis
  while (!done()) {
    if (performance.now() > deadline) throw new Error("It never held.")
    await act(
      () =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, 10)
        }),
    )
  }
}

describe("TemplateInline's copy buttons", () => {
  it("copy the file's text and its path as the block shows them, each saying it did with a check mark", async () => {
    draw({ _tag: "Rendered", file: "config/edge.yaml", text: "name: edge\nkey: <redacted>\n" })
    const user = userEvent.setup()

    await user.click(button("Copy raw file"))
    expect(await window.navigator.clipboard.readText()).toBe("name: edge\nkey: <redacted>\n")
    expect(checked("Copy raw file")).toBe(true)
    expect(button("Copy raw file").title).toBe("Copied!")
    expect(screen.getByRole("status", { name: "Copy raw file" }).textContent).toBe("Copied!")
    // The other button says nothing of it.
    expect(checked("Copy local path")).toBe(false)
    expect(button("Copy local path").title).toBe("Copy local path")

    await user.click(button("Copy local path"))
    expect(await window.navigator.clipboard.readText()).toBe("config/edge.yaml")
    expect(checked("Copy local path")).toBe(true)
  })

  it("copy the file's own text, not the marks the block shows for an invisible character, which the file doesn't hold", async () => {
    draw({
      _tag: "Rendered",
      file: "app.yaml",
      text: "name:[U+200B] edge\n",
      raw: "name:\u200B edge\n",
    })
    const user = userEvent.setup()
    await user.click(button("Copy raw file"))
    expect(await window.navigator.clipboard.readText()).toBe("name:\u200B edge\n")
  })

  it("show the check mark for two seconds, as today's", async () => {
    draw({ _tag: "Rendered", file: "app.yaml", text: "a" })
    const user = userEvent.setup()
    await user.click(button("Copy local path"))
    const copied = performance.now()
    expect(checked("Copy local path")).toBe(true)
    await until(() => !checked("Copy local path"))
    // Not before: a timer may fire a millisecond or so early.
    expect(performance.now() - copied).toBeGreaterThan(1950)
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

  it("say why when the clipboard takes nothing, with no check mark", async () => {
    draw({ _tag: "Rendered", file: "app.yaml", text: "a" })
    const user = userEvent.setup()
    const { clipboard } = window.navigator
    const writeText: unknown = Reflect.get(clipboard, "writeText")
    Reflect.set(clipboard, "writeText", () => Promise.reject(new Error("Clipboard is busy.")))
    try {
      await user.click(button("Copy raw file"))
      await until(() => button("Copy raw file").title !== "Copy raw file")
    } finally {
      Reflect.set(clipboard, "writeText", writeText)
    }
    expect(button("Copy raw file").title).toBe("Not copied: Clipboard is busy.")
    expect(screen.getByRole("status", { name: "Copy raw file" }).textContent).toBe(
      "Not copied: Clipboard is busy.",
    )
    expect(checked("Copy raw file")).toBe(false)
  })
})
