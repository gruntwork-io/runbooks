/**
 * A log search's matches, painted with the CSS Custom Highlight API, as
 * today's log view paints them (web/src/lib/logSearch.ts): the log's text
 * stays as it is in the page, one text node a line, for find in page to
 * read. app.css colours the two names; find in page's own tests read the
 * current match by `LOG_ACTIVE_HIGHLIGHT`. Without the API (jsdom), nothing
 * is painted.
 */

/** Every match of the open log searches. */
export const LOG_MATCH_HIGHLIGHT = "runbooks-log-match"

/** The current match of each open log search, painted over the rest. */
export const LOG_ACTIVE_HIGHLIGHT = "runbooks-log-active"

/**
 * What each log body has painted, by owner. One pair of highlights holds
 * them all, so a search in one log doesn't wipe out another's.
 */
const painted = new Map<object, { readonly ranges: Range[]; readonly current: Range | null }>()

const registry = (): HighlightRegistry | null =>
  typeof CSS !== "undefined" && CSS.highlights !== undefined && typeof Highlight === "function"
    ? CSS.highlights
    : null

function repaint(): void {
  const highlights = registry()
  if (highlights === null) return
  if (painted.size === 0) {
    highlights.delete(LOG_MATCH_HIGHLIGHT)
    highlights.delete(LOG_ACTIVE_HIGHLIGHT)
    return
  }
  // One at a time: spreading thousands of ranges into the constructor can
  // pass the argument limit.
  const all = new Highlight()
  const active = new Highlight()
  active.priority = 1
  for (const { ranges, current } of painted.values()) {
    for (const range of ranges) all.add(range)
    if (current !== null) active.add(current)
  }
  highlights.set(LOG_MATCH_HIGHLIGHT, all)
  highlights.set(LOG_ACTIVE_HIGHLIGHT, active)
}

/** Paints `owner`'s matches, and its current one over them, in place of what it painted before. */
export function paintLogMatches(owner: object, ranges: Range[], current: Range | null): void {
  painted.set(owner, { ranges, current })
  repaint()
}

/** Takes away what `owner` painted. */
export function clearLogMatches(owner: object): void {
  if (painted.delete(owner)) repaint()
}
