import { History } from "lucide-react"
import { Fragment } from "react"
import { BlockLink } from "./blockLink.tsx"

export function EarlierRunHint({
  blocks,
  onPage,
}: {
  readonly blocks: ReadonlyArray<string>
  readonly onPage: ReadonlySet<string>
}) {
  return (
    <p className="form-earlier-run" data-testid="form-earlier-run">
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
