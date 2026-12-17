import type { Page } from "@playwright/test"

export const BRIDGE = "engine"

export interface Bridge {
  readonly send: (message: string) => void
  readonly onMessage: (listener: (message: string) => void) => () => void
}

export const request = (id: string, tag: string, payload: unknown = null) => ({
  _tag: "Request",
  id,
  tag,
  payload,
  headers: [],
})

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
