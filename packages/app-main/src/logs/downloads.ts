/** Nothing from electron, so the tests drive it with stand-ins. */

export interface Download {
  getURL(): string
}

export interface DownloadSession {
  on(
    event: "will-download",
    listener: (event: { preventDefault(): void }, item: Download) => void,
  ): unknown
}

/** Node's URL.origin is "null" for a scheme it doesn't know, such as the page's. */
export const pageOrigin = (page: URL): string => `${page.protocol}//${page.host}`

const isPageBlob = (url: string, origin: string): boolean => url.startsWith(`blob:${origin}/`)

export function allowLogDownloads(session: DownloadSession, origin: string): void {
  session.on("will-download", (event, item) => {
    if (!isPageBlob(item.getURL(), origin)) event.preventDefault()
  })
}
