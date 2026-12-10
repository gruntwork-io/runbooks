import { Fragment } from "react"
import { BlockLink } from "./blockLink.tsx"

export function OptionsWaiting({
  name,
  blocks,
  onPage,
}: {
  readonly name: string
  readonly blocks: ReadonlyArray<string>
  readonly onPage: ReadonlySet<string>
}) {
  return (
    <p className="form-options-waiting" data-testid={`options-waiting-${name}`}>
      Waiting for{" "}
      {blocks.map((block, index) => (
        <Fragment key={block}>
          {index === 0 ? null : ", "}
          <BlockLink block={block} onPage={onPage} focus />
        </Fragment>
      ))}{" "}
      to run. The options come from its output.
    </p>
  )
}
