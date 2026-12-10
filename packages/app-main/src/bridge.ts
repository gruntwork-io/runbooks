/** It imports nothing: the preload bundles it, and a sandboxed preload requires only electron. */

export const FROM_PAGE = "engine:from-page"

export const TO_PAGE = "engine:to-page"

export const BRIDGE = "engine"

/** MAX_PAGE_MESSAGE is 1 MiB, the cap on a saved session's payload (MAX_SAVED_PAYLOAD_CHARS). */
export const MAX_PAGE_MESSAGE = 1_048_576

export interface EngineBridge {
  readonly send: (message: string) => void
  readonly onMessage: (listener: (message: string) => void) => () => void
}

export interface RendererIpc {
  send(channel: string, message: string): void
  on(channel: string, listener: (event: unknown, message: unknown) => void): unknown
  removeListener(channel: string, listener: (event: unknown, message: unknown) => void): unknown
}

export function makeBridge(ipc: RendererIpc): EngineBridge {
  return {
    send: (message) => {
      if (typeof message !== "string") throw new TypeError("A message to the engine is a string.")
      if (message.length > MAX_PAGE_MESSAGE)
        throw new RangeError(
          `A message to the engine is at most ${MAX_PAGE_MESSAGE} characters; this one is ${message.length}.`,
        )
      ipc.send(FROM_PAGE, message)
    },
    onMessage: (listener) => {
      if (typeof listener !== "function") throw new TypeError("The listener is a function.")
      const forward = (_event: unknown, message: unknown) => {
        if (typeof message === "string") listener(message)
      }
      ipc.on(TO_PAGE, forward)
      return () => {
        ipc.removeListener(TO_PAGE, forward)
      }
    },
  }
}
