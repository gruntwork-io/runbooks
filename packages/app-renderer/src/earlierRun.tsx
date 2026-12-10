/**
 * The line the window draws under each field whose options or default read
 * outputs from an earlier run (`FieldView.fromEarlierRun`), as today's form
 * field's does. The badge on a block and on its outputs' bar is
 * `EarlierRunBadge` (earlierRunBadge.tsx). The engine decides each; the
 * window only says it. None holds anything back: the outputs are still
 * read.
 */
import { History } from "lucide-react"
import { Fragment } from "react"
import { BlockLink } from "./blockLink.tsx"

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
