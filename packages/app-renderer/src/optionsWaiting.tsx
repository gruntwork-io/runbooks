/**
 * What a field draws in place of its control while its options are the output
 * of blocks that have not run (`FieldView.optionsWaitFor`), as 0.35 and earlier
 * did: the control would list nothing to pick, or, for a list, take items the
 * engine then refuses. The engine holds the form until each block has run, and
 * the frame says so; this line says it where the options will be. A waiting
 * chip's block is linked the same way: the link scrolls to its frame and
 * focuses it.
 */
import { Fragment } from "react"
import { BlockLink } from "./blockLink.tsx"

/** The line for a field called `name` (its test id) that waits for `blocks`, each linked where the page draws it. */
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
