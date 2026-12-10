/**
 * It imports nothing of Electron's: embedPreload.ts hands it the window and ipcRenderer,
 * so the tests run without Electron.
 */
import {
  isEmbedMessage,
  MAX_EMBED_MESSAGE_CHARS,
  PAGE_MESSAGE_CHANNEL,
  VIEW_MESSAGE_CHANNEL,
} from "@runbooks/core/document/embedMessages"

interface RelayEvent {
  readonly source: unknown
  readonly data: unknown
}

export interface RelayIpc {
  sendToHost(channel: string, ...args: ReadonlyArray<unknown>): void
  on(channel: string, listener: (event: unknown, ...args: ReadonlyArray<unknown>) => void): unknown
}

export interface RelayWindow {
  addEventListener(type: "message", listener: (event: RelayEvent) => void): void
  postMessage(message: unknown, targetOrigin: string): void
  readonly location: { readonly origin: string }
}

const MAX_POSTED_TYPES = 16

function fits(data: unknown): boolean {
  try {
    return (JSON.stringify(data)?.length ?? Infinity) <= MAX_EMBED_MESSAGE_CHARS
  } catch {
    return false
  }
}

export function installEmbedRelay(win: RelayWindow, ipc: RelayIpc): void {
  const posted = new Set<string>()
  win.addEventListener("message", (event) => {
    if (event.source !== win || !isEmbedMessage(event.data)) return
    if (posted.has(event.data.type) || !fits(event.data)) return
    ipc.sendToHost(PAGE_MESSAGE_CHANNEL, event.data)
  })
  ipc.on(VIEW_MESSAGE_CHANNEL, (_event, message) => {
    if (!isEmbedMessage(message)) return
    if (!posted.has(message.type)) {
      if (posted.size >= MAX_POSTED_TYPES) return
      posted.add(message.type)
    }
    win.postMessage(message, win.location.origin)
  })
}
