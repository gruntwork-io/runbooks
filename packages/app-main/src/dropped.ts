/** It imports nothing: the preload bundles it, and a sandboxed preload requires only electron. */

export const DROPPED = "window:dropped"

export interface Dropped {
  readonly path: string
  readonly files: number
}

export interface DropEvent {
  readonly defaultPrevented: boolean
  readonly dataTransfer: {
    readonly types: ReadonlyArray<string>
    readonly files: ArrayLike<File>
    dropEffect: string
  } | null
  preventDefault(): void
}

export interface DropTarget {
  addEventListener(type: "dragover" | "drop", listener: (event: DropEvent) => void): void
}

export function followDrops(
  target: DropTarget,
  pathOf: (file: File) => string,
  send: (dropped: Dropped) => void,
): void {
  const holdsFiles = (event: DropEvent) => event.dataTransfer?.types.includes("Files") === true
  target.addEventListener("dragover", (event) => {
    if (event.defaultPrevented || !holdsFiles(event)) return
    // Cancelled, as a drop fires only on a target whose dragover was cancelled.
    event.preventDefault()
    if (event.dataTransfer !== null) event.dataTransfer.dropEffect = "copy"
  })
  target.addEventListener("drop", (event) => {
    if (event.defaultPrevented || !holdsFiles(event)) return
    event.preventDefault()
    const files = event.dataTransfer?.files
    const file = files?.[0]
    if (files === undefined || file === undefined) return
    const path = pathOf(file)
    if (path !== "") send({ path, files: files.length })
  })
}
