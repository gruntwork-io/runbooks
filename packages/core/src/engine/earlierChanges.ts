import { Option } from "effect"
import type { SavingHost } from "./saving.ts"
import type { BlockRecord } from "./session.ts"
import type { RunsHost } from "./sessionRuns.ts"
import type { Resume } from "./sessionStore.ts"

export const makeEarlierChanges = (
  resumed: Resume["earlierChanges"] | undefined,
  records: Iterable<Pick<BlockRecord, "run">>,
): Pick<SavingHost, "earlierChanges"> &
  Pick<RunsHost, "earlierChangesOf" | "keepEarlierChanges"> => {
  let earlierChanges: Resume["earlierChanges"] = resumed ?? new Map()
  const keepEarlierChanges: RunsHost["keepEarlierChanges"] = (folder, recorded) => {
    earlierChanges = new Map(earlierChanges).set(folder, recorded)
  }
  for (const { run } of records) {
    if (run?.state._tag !== "Done") continue
    const folder = Option.getOrUndefined(run.state.repository)?.path
    if (folder !== undefined && !earlierChanges.has(folder))
      keepEarlierChanges(folder, { files: [] })
  }
  return {
    earlierChanges: () => earlierChanges,
    earlierChangesOf: (folder) => earlierChanges.get(folder),
    keepEarlierChanges,
  }
}
