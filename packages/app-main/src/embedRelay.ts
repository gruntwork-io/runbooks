/**
 * The relay a local page's `<webview>` guest runs as its preload
 * (`embedPreload.ts`), between the page and the block's view that embeds
 * it, as packages/core/src/document/embedMessages.ts describes. vetAttach
 * (embeds.ts) gives it to the local partition's guests only.
 *
 * It imports nothing of Electron's: `embedPreload.ts` hands it the guest's
 * window and `ipcRenderer`, so the tests run without Electron.
 */
import {
  isEmbedMessage,
  MAX_EMBED_MESSAGE_CHARS,
  PAGE_MESSAGE_CHANNEL,
  VIEW_MESSAGE_CHANNEL,
} from "@runbooks/core/document/embedMessages"

/** A message event, as the relay reads one: main's code has no DOM types. */
interface RelayEvent {
  readonly source: unknown
  readonly data: unknown
}

/** The guest's `ipcRenderer`, as the relay uses it. */
export interface RelayIpc {
  sendToHost(channel: string, ...args: ReadonlyArray<unknown>): void
  on(channel: string, listener: (event: unknown, ...args: ReadonlyArray<unknown>) => void): unknown
}

/** The page's window, as the relay uses it. */
export interface RelayWindow {
  addEventListener(type: "message", listener: (event: RelayEvent) => void): void
  postMessage(message: unknown, targetOrigin: string): void
  readonly location: { readonly origin: string }
}

/**
 * The most message types the relay posts to the page: the view sends one
 * (Iframe's `runbooks:inputs`). A message of a type past them is dropped.
 */
const MAX_POSTED_TYPES = 16

/** Whether `data`, as JSON, is short enough to pass on; data JSON can't hold is not. */
function fits(data: unknown): boolean {
  try {
    return (JSON.stringify(data)?.length ?? Infinity) <= MAX_EMBED_MESSAGE_CHARS
  } catch {
    return false
  }
}

/** Relays embed messages between the page in `win` and the view, over `ipc`, until the page goes. */
export function installEmbedRelay(win: RelayWindow, ipc: RelayIpc): void {
  // What the relay posts arrives here too, as a message from the page's own
  // window: a type it posted is never the page's to send the view.
  const posted = new Set<string>()
  win.addEventListener("message", (event) => {
    // Only the page itself: a frame inside the page posts as itself.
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
