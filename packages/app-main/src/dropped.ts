/**
 * A runbook file or folder dropped onto the window opens as one chosen in
 * File > Open Runbook… does, as the welcome screen's Drag & drop card
 * says. The preload takes the drop (`followDrops`), as the page can reach
 * no file's path, and sends main the path on `DROPPED`; main opens it
 * (`openDropped` in launch.ts).
 *
 * The preload bundles this file, and a sandboxed preload may require
 * nothing but electron, so it imports nothing.
 */

/** The channel the preload sends a dropped file's path on. */
export const DROPPED = "window:dropped"

/** What the drop listener reads of a drag event. */
export interface DropEvent {
  readonly defaultPrevented: boolean
  readonly dataTransfer: {
    readonly types: ReadonlyArray<string>
    readonly files: ArrayLike<File>
    dropEffect: string
  } | null
  preventDefault(): void
}

/** Where the drop listener listens: the page's window. */
export interface DropTarget {
  addEventListener(type: "dragover" | "drop", listener: (event: DropEvent) => void): void
}

/**
 * Takes each drag of files over `target` and its drop: the first file
 * dropped goes to `send` as `pathOf` gives its path, and the window doesn't
 * navigate to it, as Chromium does with a drop no one takes. A drag that
 * holds no file, as text or a link dragged in the page, is left as it
 * was, and so is a drop the page took first. A file `pathOf` gives no
 * path for, one a script made and on no disk, opens nothing.
 */
export function followDrops(
  target: DropTarget,
  pathOf: (file: File) => string,
  send: (path: string) => void,
): void {
  const holdsFiles = (event: DropEvent) => event.dataTransfer?.types.includes("Files") === true
  target.addEventListener("dragover", (event) => {
    if (event.defaultPrevented || !holdsFiles(event)) return
    // Taken, so Chromium sends the drop here rather than navigating.
    event.preventDefault()
    if (event.dataTransfer !== null) event.dataTransfer.dropEffect = "copy"
  })
  target.addEventListener("drop", (event) => {
    if (event.defaultPrevented || !holdsFiles(event)) return
    event.preventDefault()
    const file = event.dataTransfer?.files[0]
    if (file === undefined) return
    const path = pathOf(file)
    if (path !== "") send(path)
  })
}
