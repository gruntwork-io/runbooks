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

export interface ShownWindow {
  once(event: "ready-to-show", listener: () => void): unknown
  show(): void
}

export function showWhenReady(window: ShownWindow): Promise<void> {
  return new Promise((resolve) => {
    window.once("ready-to-show", () => {
      window.show()
      resolve()
    })
  })
}

/** A failed load answers without waiting for the window. */
export async function loadedAndShown(
  loaded: Promise<boolean>,
  shown: Promise<void>,
): Promise<boolean> {
  if (!(await loaded)) return false
  await shown
  return true
}
