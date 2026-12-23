/** How Files opens by itself. */
export type Opens =
  /** When it holds something, in a wide window. */
  | "held"
  /** The contents go first, and what the session had when it opened isn't read yet. */
  | "opening"
  /** The contents go first: only what is made from now on opens Files. */
  | "made"

export interface FilesPlace {
  /** What the reader or the app last chose. None: as `opens` says. */
  readonly open?: boolean | undefined
  readonly opens: Opens
}

export interface FilesRead {
  readonly holds: boolean
  readonly answered: boolean
  readonly wide: boolean
}

/** Gives `place` itself where nothing changes. */
export function afterRead(place: FilesPlace, { holds, answered, wide }: FilesRead): FilesPlace {
  if (place.open !== undefined) return place
  switch (place.opens) {
    case "held":
      return holds && wide ? { ...place, open: true } : place
    case "opening":
      if (holds) return { open: false, opens: "made" }
      return answered ? { ...place, opens: "made" } : place
    case "made":
      return holds ? { ...place, open: wide } : place
    default: {
      const unhandled: never = place.opens
      throw new Error(`Files has no rule for ${String(unhandled)}.`)
    }
  }
}

export const shownBy = ({ open, opens }: FilesPlace, holds: boolean): boolean =>
  open ?? (opens === "held" && holds)
