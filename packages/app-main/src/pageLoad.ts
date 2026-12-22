export interface LoadingContents {
  once(
    event: "did-navigate",
    listener: (event: unknown, url: string, code: number, status: string) => void,
  ): unknown
  loadURL(url: string): Promise<void>
}

/** Whether the page really loaded: loadURL resolves for a page served with a 404 too. */
export function loadPage(
  contents: LoadingContents,
  url: string,
  log: (...line: ReadonlyArray<unknown>) => void,
): Promise<boolean> {
  let answered: { readonly code: number; readonly status: string } | undefined
  contents.once("did-navigate", (_event, _url, code, status) => {
    answered = { code, status }
  })
  return contents.loadURL(url).then(
    () => {
      if (answered === undefined || answered.code < 400) return true
      log(`The window could not load its page: it answered ${answered.code} ${answered.status}`)
      return false
    },
    (error: unknown) => {
      log("The window could not load its page:", error)
      return false
    },
  )
}
