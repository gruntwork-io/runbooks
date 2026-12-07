/**
 * The preload's bridge, as the page holds it, and a raw call through it,
 * for the specs that send the engine messages as the window's client
 * encodes them.
 */
import type { Page } from "@playwright/test"

/**
 * The bridge's name on the page's window: BRIDGE in
 * packages/app-main/src/bridge.ts. The specs import nothing of the
 * packages' (no-relative-import-across-packages), so this is a copy; `call`
 * reads the bridge by it, so the specs that call fail if the two differ.
 */
export const BRIDGE = "engine"

/** The preload's bridge, as the page holds it. */
export interface Bridge {
  readonly send: (message: string) => void
  readonly onMessage: (listener: (message: string) => void) => () => void
}

/** A request envelope, as a client encodes one. */
export const request = (id: string, tag: string, payload: unknown = null) => ({
  _tag: "Request",
  id,
  tag,
  payload,
  headers: [],
})

/** Calls `tag` through the page's bridge, raw, and returns the encoded exit. */
export function call(
  page: Page,
  id: string,
  tag: string,
  payload: unknown = null,
): Promise<unknown> {
  return page.evaluate(
    ({ name, sent }) =>
      new Promise((resolve) => {
        const bridge = Reflect.get(window, name) as Bridge
        const stop = bridge.onMessage((text) => {
          const message = JSON.parse(text)
          if (message._tag !== "Exit" || message.requestId !== sent.id) return
          stop()
          resolve(message.exit)
        })
        bridge.send(JSON.stringify(sent))
      }),
    { name: BRIDGE, sent: request(id, tag, payload) },
  )
}
