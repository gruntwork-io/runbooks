import type { BlockId, RunbookPath } from "@runbooks/blocks-core/contract"
import type { FileFact } from "../../document/files.ts"
import { namedFileLocation } from "../../document/parse.ts"
import { filesOnDiskOf } from "../filesOnDisk.ts"
import type { EngineEvent } from "../protocol.ts"
import type { Slot } from "../session.ts"
import type { ReloadHost } from "../sessionReload.ts"

export interface NamedFiles {
  readonly disk: Map<RunbookPath, FileFact>
  readonly pathsOf: (slot: Slot) => ReadonlyArray<RunbookPath>
  readonly filesNamedBy: (slot: Slot) => ReadonlySet<string>
  readonly refreshOnDisk: (
    emit: (event: EngineEvent) => void,
    read?: ReadonlySet<RunbookPath>,
  ) => void
}

export const makeNamedFiles = ({
  runbook,
  recordAt,
}: Pick<ReloadHost, "runbook" | "recordAt">): NamedFiles => {
  const disk = new Map<RunbookPath, FileFact>()

  const filesNamedBy = (slot: Slot): ReadonlySet<string> =>
    new Set(
      pathsOf(slot).flatMap((named) => {
        const fact = disk.get(named)
        return fact?._tag === "Found"
          ? fact.texts.map(({ path }) => namedFileLocation(runbook().document.file, path))
          : []
      }),
    )

  const pathsOf = (slot: Slot): ReadonlyArray<RunbookPath> => slot.node.files

  const refreshOnDisk = (emit: (event: EngineEvent) => void, read?: ReadonlySet<RunbookPath>) => {
    const seen = new Set<BlockId>()
    for (const slot of runbook().slots) {
      if (seen.has(slot.id)) continue
      seen.add(slot.id)
      const paths = pathsOf(slot)
      if (read !== undefined && !paths.some((named) => read.has(named))) continue
      const blockRecord = recordAt(slot.index)
      const was = blockRecord.onDisk
      const now = filesOnDiskOf(paths, runbook().files, disk)
      blockRecord.onDisk = now
      if (JSON.stringify(now) !== JSON.stringify(was))
        emit({ _tag: "FilesOnDiskChanged", block: slot.id })
    }
  }

  return { disk, pathsOf, filesNamedBy, refreshOnDisk }
}
