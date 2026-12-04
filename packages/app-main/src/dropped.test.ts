import { describe, expect, it } from "bun:test"
import { type DropEvent, type Dropped, type DropTarget, followDrops } from "./dropped.ts"

/** A page's window that hands each event to the listeners for its type, as the DOM does. */
function fakeWindow() {
  const listeners = new Map<string, Array<(event: DropEvent) => void>>()
  const target: DropTarget = {
    addEventListener: (type, listener) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener])
    },
  }
  /** Fires an event of `type` holding `files`, or text only, and gives what became of it. */
  const fire = (
    type: "dragover" | "drop",
    { files = [], prevented = false }: { files?: ReadonlyArray<File>; prevented?: boolean } = {},
  ) => {
    const dataTransfer = {
      types: files.length > 0 ? ["Files"] : ["text/plain"],
      files,
      dropEffect: "none",
    }
    const event = {
      defaultPrevented: prevented,
      dataTransfer,
      preventDefault() {
        event.defaultPrevented = true
      },
    }
    for (const listener of listeners.get(type) ?? []) listener(event)
    return { prevented: event.defaultPrevented, dropEffect: dataTransfer.dropEffect }
  }
  return { target, fire }
}

/** Follows drops over a fake window, with each file's path its name, and gives what it sent. */
function following() {
  const window = fakeWindow()
  const sent: Array<Dropped> = []
  followDrops(
    window.target,
    (file) => file.name,
    (dropped) => sent.push(dropped),
  )
  return { ...window, sent }
}

const file = (name: string) => new File(["# Runbook\n"], name)

describe("followDrops", () => {
  it("takes a drag of files over the window, so Chromium sends the drop and doesn't navigate to the file", () => {
    const { fire } = following()
    expect(fire("dragover", { files: [file("/r/runbook.mdx")] })).toEqual({
      prevented: true,
      dropEffect: "copy",
    })
  })

  it("sends main the path of the first file dropped, and how many were dropped together", () => {
    const { fire, sent } = following()
    expect(fire("drop", { files: [file("/r/runbook.mdx"), file("/s/runbook.mdx")] })).toEqual({
      prevented: true,
      dropEffect: "none",
    })
    fire("drop", { files: [file("/t/runbook.mdx")] })
    expect(sent).toEqual([
      { path: "/r/runbook.mdx", files: 2 },
      { path: "/t/runbook.mdx", files: 1 },
    ])
  })

  it("leaves a drag with no file in it, as text dragged in the page, and a drop the page took first", () => {
    const { fire, sent } = following()
    expect(fire("dragover").prevented).toBe(false)
    expect(fire("drop").prevented).toBe(false)
    fire("drop", { files: [file("/r/runbook.mdx")], prevented: true })
    expect(sent).toEqual([])
  })

  it("sends nothing for a file on no disk, as one a script made, for which there is no path", () => {
    const { fire, sent } = following()
    expect(fire("drop", { files: [file("")] }).prevented).toBe(true)
    expect(sent).toEqual([])
  })
})
