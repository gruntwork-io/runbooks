import { namedWord } from "../domain/exec/blockEnv.ts"
import { saidPath } from "../domain/boilerplate/said.ts"
import {
  COPY_SKIPPED_NAMES,
  type FolderLimit,
  type LeftOut,
  RUNBOOK_FILE_LIMITS,
  type RunbookFolderRead,
} from "./files.ts"

const MIB = 1024 * 1024
const SHOWN_LEFT_OUT = 3
const LEFT_OUT_PATH_CHARS = 400

const UNSET = "`$RUNBOOK_SOURCE_FILES` is unset."

const COPIED = `A script gets a copy of a folder of at most ${RUNBOOK_FILE_LIMITS.entries.toLocaleString("en-US")} files and folders, ${RUNBOOK_FILE_LIMITS.folderBytes / MIB} MiB and ${RUNBOOK_FILE_LIMITS.depth} folders deep, without ${COPY_SKIPPED_NAMES.slice(0, -1).join(", ")} or ${COPY_SKIPPED_NAMES.at(-1)}. Move what scripts don't read out of it.`

const LEFT_OUT_WHY: Readonly<
  Record<LeftOut["why"], { readonly one: string; readonly many: string; readonly advice: string }>
> = {
  link: {
    one: "a symbolic link, which Runbooks doesn't follow",
    many: "these symbolic links, which Runbooks doesn't follow",
    advice: "If a script reads one, put the file it points to in its place.",
  },
  special: {
    one: "which is neither a file nor a folder",
    many: "these entries, which are neither files nor folders",
    advice: "",
  },
  unreadable: {
    one: "which can't be read",
    many: "these entries, which can't be read",
    advice: "Check their permissions.",
  },
  fileBytes: {
    one: `which is over ${RUNBOOK_FILE_LIMITS.fileBytes / MIB} MiB`,
    many: `these files, which are over ${RUNBOOK_FILE_LIMITS.fileBytes / MIB} MiB`,
    advice: `Scripts' copy holds files of at most ${RUNBOOK_FILE_LIMITS.fileBytes / MIB} MiB.`,
  },
}

const LEFT_OUT_ORDER: ReadonlyArray<LeftOut["why"]> = ["link", "special", "unreadable", "fileBytes"]

function leftOutMessage(why: LeftOut["why"], paths: ReadonlyArray<string>): string {
  const shown = paths.slice(0, SHOWN_LEFT_OUT).map((path) => namedWord(path, LEFT_OUT_PATH_CHARS))
  const rest = paths.length - shown.length
  const named = `${shown.join(", ")}${rest > 0 ? `, and ${rest} more` : ""}`
  const { one, many, advice } = LEFT_OUT_WHY[why]
  const lead = `Scripts' copy of the runbook's folder leaves out ${paths.length === 1 ? `${named}, ${one}.` : `${many}: ${named}.`}`
  return advice === "" ? lead : `${lead} ${advice}`
}

const overLimit = (limit: FolderLimit, path: string): string => {
  switch (limit) {
    case "entries":
      return `holds over ${RUNBOOK_FILE_LIMITS.entries.toLocaleString("en-US")} files and folders`
    case "folderBytes":
      return `holds over ${RUNBOOK_FILE_LIMITS.folderBytes / MIB} MiB of files`
    case "depth":
      return `is over ${RUNBOOK_FILE_LIMITS.depth} folders deep, at ${saidPath(path)}`
  }
}

/** `leftOutRead` is true when a script could read what the copy leaves out: a `path` script, or a script that names `$RUNBOOK_SOURCE_FILES`. */
export function folderWarnings(
  folder: RunbookFolderRead,
  leftOutRead: boolean,
): ReadonlyArray<string> {
  switch (folder._tag) {
    case "Read":
      if (!leftOutRead) return []
      return LEFT_OUT_ORDER.flatMap((why) => {
        const paths = folder.leftOut.filter((left) => left.why === why).map(({ path }) => path)
        return paths.length === 0 ? [] : [leftOutMessage(why, paths)]
      })
    case "OverLimit":
      return [
        `The runbook's folder ${overLimit(folder.limit, folder.path)}, so scripts get no copy of it, and ${UNSET} ${COPIED}`,
      ]
    case "NotWalked":
      return [
        `The runbook is in ${folder.why === "home" ? "your home folder" : "a file system root"}, so Runbooks doesn't copy that folder for scripts, and ${UNSET} Move the runbook and its files into a folder of their own.`,
      ]
    case "Unreadable":
      return [
        `Runbooks can't read the runbook's folder, so scripts get no copy of it, and ${UNSET} Check its permissions.`,
      ]
  }
}
