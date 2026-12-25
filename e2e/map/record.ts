import type { Seen } from "./entry.ts"

export interface Line {
  readonly step: string
  readonly did: string
  readonly seen: Seen
  /** The names of the rules that didn't hold, and of the parts of the look that were not as expected. */
  readonly wrong: ReadonlyArray<string>
}

const VARIES: Readonly<Record<string, RegExp>> = {
  "a path": /(?:^|[\s"'(=])(?:\/[\w.@-]+){2,}|[A-Z]:\\/u,
  "an id": /\b[0-9a-f]{8}-[0-9a-f]{4}-|\b[0-9a-f]{16,}\b/u,
  "a port": /(?:localhost|127\.0\.0\.1):\d+/u,
  "a date": /\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}:\d{2}(?::\d{2})?\b/u,
}

/** What a machine or a clock decides has no place in a look, or two runs differ. */
export const variesIn = (line: Line): ReadonlyArray<string> =>
  Object.entries(VARIES).flatMap(([what, pattern]) => {
    const found = pattern.exec(JSON.stringify(line))
    return found === null ? [] : [`${what}: ${found[0]}`]
  })
