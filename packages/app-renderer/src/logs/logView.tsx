/**
 * A task's run log, as the frame draws it under the task's actions, built
 * as today's log view (web/src/components/mdx/_shared/components/ViewLogs.tsx).
 * The log is the latest run's page as the window follows it (`live.ts`),
 * and says which lines it holds when they are not all of them
 * (`logBody.tsx`).
 *
 * The log's lines stay text in the page, a text node each, so find in page
 * searches them as it searches the runbook. The log is named "Log output",
 * as today's.
 */
import { useRef } from "react"
import type { LogPage } from "@runbooks/core/protocol"
import { LogBody } from "./logBody.tsx"

/**
 * A task's run log: `page` is the latest run's page the window follows,
 * and `running` whether that run goes on.
 */
export function LogView({ page, running }: { readonly page: LogPage; readonly running: boolean }) {
  const body = useRef<HTMLPreElement>(null)
  // Whether new lines scroll the body to its end: until the person scrolls up.
  const following = useRef(true)
  return <LogBody bodyRef={body} followingRef={following} page={page} running={running} />
}
