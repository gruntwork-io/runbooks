/**
 * A task's run log, as the frame draws it under the task's actions, built
 * as today's log view (web/src/components/mdx/_shared/components/ViewLogs.tsx):
 * every line the session keeps of the latest run, read and followed as the
 * run writes (`runLog.ts`), over the page the window follows (`live.ts`)
 * until it is read. It says which lines it shows when they are not all of
 * the run's, as when the session dropped the oldest, and why when it can't
 * read them (`logBody.tsx`).
 *
 * The log's lines stay text in the page, a text node each, so find in page
 * searches them as it searches the runbook; the view's own words carry
 * `data-find-ignore`, as today's. The log is named "Log output", as
 * today's.
 */
import { useRef } from "react"
import type { BlockView, LogPage } from "@runbooks/core/protocol"
import { FIND_IGNORE, LogBody } from "./logBody.tsx"
import { useRunLog, wholeLog } from "./runLog.ts"

/**
 * A task's run log: `page` is the latest run's page the window follows,
 * and `running` whether that run goes on.
 */
export function LogView({
  block,
  page,
  running,
}: {
  readonly block: BlockView["block"]
  readonly page: LogPage
  readonly running: boolean
}) {
  const body = useRef<HTMLPreElement>(null)
  // Whether new lines scroll the body to its end: until the person scrolls up.
  const following = useRef(true)
  const whole = useRunLog(block, true)
  const shown = wholeLog(whole, page) ?? page
  return (
    <>
      {whole?._tag === "Failed" ? (
        <p className="block-log-part" {...FIND_IGNORE}>
          {whole.line}
        </p>
      ) : null}
      <LogBody bodyRef={body} followingRef={following} page={shown} running={running} />
    </>
  )
}
