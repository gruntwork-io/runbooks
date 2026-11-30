/**
 * The window's downloads. The page downloads a run's log as a blob it made
 * (app-renderer/src/logs/download.ts), and main sets no save path, so
 * Electron asks the person where to save it, in its save dialog. Any other
 * download the window starts is cancelled: the page makes no other, and a
 * link on the page navigates (main.ts opens it in the browser), it does not
 * download.
 *
 * Nothing from electron, so the tests drive it with stand-ins.
 */

/** A download as the guard reads it: `DownloadItem` in main. */
export interface Download {
  getURL(): string
}

/** The window's session, as `allowLogDownloads` uses it: `Session` in main. */
export interface DownloadSession {
  on(
    event: "will-download",
    listener: (event: { preventDefault(): void }, item: Download) => void,
  ): unknown
}

/**
 * The origin of the page at `page`, as its blobs' URLs carry it. Node's
 * `URL.origin` is "null" for a scheme it doesn't know, such as the page's.
 */
export const pageOrigin = (page: URL): string => `${page.protocol}//${page.host}`

/** Whether the window may download `url`: a blob the page at `origin` made. */
const isPageBlob = (url: string, origin: string): boolean => url.startsWith(`blob:${origin}/`)

/** Has `session`, the window's, download only blobs its page at `origin` made. */
export function allowLogDownloads(session: DownloadSession, origin: string): void {
  session.on("will-download", (event, item) => {
    if (!isPageBlob(item.getURL(), origin)) event.preventDefault()
  })
}
