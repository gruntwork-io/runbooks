import { describe, expect, it } from "bun:test"
import {
  MAX_EMBED_MESSAGE_CHARS,
  PAGE_MESSAGE_CHANNEL,
  VIEW_MESSAGE_CHANNEL,
} from "@runbooks/core/document/embedMessages"
import { installEmbedRelay, type RelayIpc, type RelayWindow } from "./embedRelay.ts"

const ORIGIN = "runbook-asset://r0123456789abcdef0123456789abcdef"

/** A guest's window and `ipcRenderer` with the relay installed, and what passes through it. */
function relayedGuest() {
  const listeners: Array<(event: { source: unknown; data: unknown }) => void> = []
  const postedToPage: Array<readonly [unknown, string]> = []
  const win: RelayWindow = {
    addEventListener: (_type, listener) => void listeners.push(listener),
    // As a window does: the page gets what is posted, and so does the relay, as from the window.
    postMessage: (message, origin) => {
      postedToPage.push([message, origin])
      for (const listener of listeners) listener({ source: win, data: message })
    },
    location: { origin: ORIGIN },
  }
  const sentToView: Array<ReadonlyArray<unknown>> = []
  const onView = new Map<string, (event: unknown, ...args: ReadonlyArray<unknown>) => void>()
  const ipc: RelayIpc = {
    sendToHost: (...args) => void sentToView.push(args),
    on: (channel, listener) => onView.set(channel, listener),
  }
  installEmbedRelay(win, ipc)
  return {
    sentToView,
    postedToPage,
    /** The page, or a frame inside it (`source`), posts `data` to the page's window. */
    pagePosts: (data: unknown, source: unknown = win) => {
      for (const listener of listeners) listener({ source, data })
    },
    viewSends: (message: unknown) => onView.get(VIEW_MESSAGE_CHANNEL)?.({}, message),
  }
}

describe("installEmbedRelay", () => {
  it("passes each embed message the page posts to its own window on to the view", () => {
    const guest = relayedGuest()
    const outputs = { type: "runbooks:set-outputs", outputs: { region: "us-east-1" } }
    guest.pagePosts(outputs)
    guest.pagePosts({ type: "runbooks:get-inputs" })
    expect(guest.sentToView).toEqual([
      [PAGE_MESSAGE_CHANNEL, outputs],
      [PAGE_MESSAGE_CHANNEL, { type: "runbooks:get-inputs" }],
    ])
  })

  it("passes on nothing a frame inside the page posts, nor a page's own messages", () => {
    const guest = relayedGuest()
    const nested = {}
    guest.pagePosts({ type: "runbooks:set-outputs", outputs: { zone: "nested" } }, nested)
    for (const data of [
      { type: "resize", height: 300 },
      { type: "runbook:near-miss" },
      { type: 7 },
      "runbooks:set-outputs",
      null,
      ["runbooks:set-outputs"],
    ])
      guest.pagePosts(data)
    expect(guest.sentToView).toEqual([])
  })

  it("passes on nothing longer than the limit as JSON, nor what JSON can't hold", () => {
    const guest = relayedGuest()
    const padding = "x".repeat(MAX_EMBED_MESSAGE_CHARS)
    guest.pagePosts({ type: "runbooks:set-outputs", outputs: { region: padding } })
    const cyclic: Record<string, unknown> = { type: "runbooks:set-outputs" }
    cyclic.self = cyclic
    guest.pagePosts(cyclic)
    const fitting = { type: "runbooks:set-outputs", outputs: { region: "x" } }
    const room = MAX_EMBED_MESSAGE_CHARS - JSON.stringify(fitting).length
    const longest = { ...fitting, outputs: { region: "x".repeat(1 + room) } }
    guest.pagePosts(longest)
    expect(guest.sentToView).toEqual([[PAGE_MESSAGE_CHANNEL, longest]])
  })

  it("posts what the view sends to the page, at the page's origin, and passes none of it back", () => {
    const guest = relayedGuest()
    const inputs = { type: "runbooks:inputs", inputs: { greeting: "hello" } }
    guest.viewSends(inputs)
    guest.viewSends({ type: "other", inputs: {} })
    expect(guest.postedToPage).toEqual([[inputs, ORIGIN]])
    // What the relay posted reached it as the page's window's own message.
    expect(guest.sentToView).toEqual([])
    // A type it posted is never the page's to send.
    guest.pagePosts({ type: "runbooks:inputs", inputs: { forged: "x" } })
    guest.pagePosts({ type: "runbooks:get-inputs" })
    expect(guest.sentToView).toEqual([[PAGE_MESSAGE_CHANNEL, { type: "runbooks:get-inputs" }]])
  })

  it("posts messages of at most 16 types, and drops one of a type past them", () => {
    const guest = relayedGuest()
    for (let n = 0; n < 17; n++) guest.viewSends({ type: `runbooks:t${n}` })
    guest.viewSends({ type: "runbooks:t0", again: true })
    expect(guest.postedToPage.map(([message]) => message)).toEqual([
      ...Array.from({ length: 16 }, (_, n) => ({ type: `runbooks:t${n}` })),
      { type: "runbooks:t0", again: true },
    ])
  })
})
