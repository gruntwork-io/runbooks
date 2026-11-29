/**
 * How a block's view and a page it embeds from the runbook's assets folder
 * reach each other: through the relay main gives that page's `<webview>`
 * guest as its preload (packages/app-main/src/embedRelay.ts). A site's
 * guest gets no relay, so a site's page reaches no view, and no view
 * reaches it.
 *
 * - Page to view: a message the page posts to its own window (`parent`
 *   is that window, in a guest) arrives at the view as the webview's
 *   `ipc-message` event on `PAGE_MESSAGE_CHANNEL`, the message its first
 *   argument, when it is an embed message (`isEmbedMessage`) of at most
 *   `MAX_EMBED_MESSAGE_CHARS` as JSON. One a frame inside the page posts
 *   does not, and nor does one of a type the relay has posted to the page.
 * - View to page: an embed message the view sends on `VIEW_MESSAGE_CHANNEL`
 *   (`<webview>.send`) is posted to the page's window, as a message from
 *   that window, as an iframe's page gets one from its parent.
 *
 * The page gets no `ipcRenderer`: the relay runs in an isolated world, so
 * the page can send the view embed messages, and nothing else.
 */

/** Page to view: the webview's `ipc-message` channel of a message the page posted. */
export const PAGE_MESSAGE_CHANNEL = "embed:page-message"

/** View to page: the channel the view sends a message for the relay to post to the page. */
export const VIEW_MESSAGE_CHANNEL = "embed:view-message"

/** Every embed message's `type` starts with this: a page's other messages are its own. */
export const EMBED_MESSAGE_PREFIX = "runbooks:"

/** The most a message the page posts may hold, as JSON, for the relay to pass it on. */
export const MAX_EMBED_MESSAGE_CHARS = 1024 * 1024

/** An object whose `type` is a string that starts with `EMBED_MESSAGE_PREFIX`. */
export const isEmbedMessage = (data: unknown): data is { readonly type: string } =>
  typeof data === "object" &&
  data !== null &&
  "type" in data &&
  typeof data.type === "string" &&
  data.type.startsWith(EMBED_MESSAGE_PREFIX)
