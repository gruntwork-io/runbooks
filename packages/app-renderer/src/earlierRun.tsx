/**
 * What the window draws where outputs are from an earlier run, as today's
 * EarlierRunBadge.tsx and its form field's line do: a badge on a block and
 * on its outputs' bar (`BlockView.fromEarlierRun`), and a line under each
 * field whose options or default read such outputs
 * (`FieldView.fromEarlierRun`). The engine decides each; the window only
 * says it. None holds anything back: the outputs are still read.
 */
import { History } from "lucide-react"
import { Fragment } from "react"
import { BlockLink } from "./blockLink.tsx"

/**
 * What the badge says. Today's has an em dash where this has a colon.
 */
export const EARLIER_RUN_WORDS = "From an earlier run: run again to refresh"

/** The badge: outputs restored from a run in an earlier session may describe what they read as it no longer is. */
export function EarlierRunBadge() {
  return (
    <span
      className="earlier-run-badge"
      title="These outputs were restored from a run in an earlier session. What they describe may have changed since."
    >
      <History aria-hidden="true" />
      {EARLIER_RUN_WORDS}
    </span>
  )
}

/** The line under a field that reads the outputs of `blocks`, each linked where the page draws it. */
export function EarlierRunHint({
  blocks,
  onPage,
}: {
  readonly blocks: ReadonlyArray<string>
  readonly onPage: ReadonlySet<string>
}) {
  return (
    <p className="form-earlier-run">
      <History aria-hidden="true" />
      From an earlier run of{" "}
      {blocks.map((block, index) => (
        <Fragment key={block}>
          {index === 0 ? null : ", "}
          <BlockLink block={block} onPage={onPage} />
        </Fragment>
      ))}
      . Run it again to refresh.
    </p>
  )
}
