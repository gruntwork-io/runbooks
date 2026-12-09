/**
 * Where a folder, as a runbook or a person writes it, lands in the folder it
 * is relative to: one pure rule, which the engine resolves a path with
 * (`resolvePaths`), a block's props are checked by, and a window draws a
 * clone's destination from before any run. It resolves nothing on disk, so
 * a link a folder is made of is the file system's to follow, and the engine
 * checks that after it (`isContainedInReal`).
 *
 * The folder it is relative to, `working`, is read as the system it is on
 * writes it: a path with a `/` is a Unix path, where `\` is part of a name
 * and a part goes up only as `..`; any other is a Windows path, where `/`
 * and `\` both separate, a drive letter or `\\` starts an absolute path, and
 * a part goes up as Windows reads it (`goesUp`). Both readings are the
 * system's own, so a path that lands in a folder here lands there on the
 * machine that runs it.
 *
 * It imports no Node built-in, so a block's definition and a window can use
 * it.
 */
import { Result } from "effect"
import { goesUp, isAbsoluteAnywhere } from "../../relative-path.ts"
import { said } from "../boilerplate/said.ts"
import { gitFolderPart } from "../git/git-folder.ts"

/** The most bytes a name may have: the limit of Linux, macOS and Windows alike. */
export const NAME_MAX_BYTES = 255

/** Why a folder lands nowhere in the folder it is relative to. */
export type FolderRefusal =
  /** A NUL character, which no file name holds, and no system call takes. */
  | { readonly _tag: "HoldsNul" }
  /** A name of more than `NAME_MAX_BYTES` bytes. */
  | { readonly _tag: "NameTooLong"; readonly bytes: number }
  /** A part git reads as `.git` (`gitFolderPart`): a clone or a write there makes the folder above it a repository. */
  | { readonly _tag: "GitFolder"; readonly part: string }
  /** It leads out of the folder: above it, or, when `absolute`, an absolute path that isn't inside it. */
  | { readonly _tag: "Outside"; readonly absolute: boolean }

const encoder = new TextEncoder()

/** The separator `working`'s own system writes a path with: `/`, or `\\` on Windows. */
export const separatorOf = (working: string): string => (working.includes("/") ? "/" : "\\")

/** The names of `text`, without the empty ones a doubled or a trailing separator leaves. */
const namesOf = (text: string, windows: boolean): ReadonlyArray<string> =>
  text.split(windows ? /[/\\]/ : "/").filter((part) => part !== "")

/**
 * `names` with each `.` dropped and each part that goes up taking out the
 * name before it, or undefined when one goes up with none to take out.
 */
const settled = (
  names: ReadonlyArray<string>,
  goesUpAs: (part: string) => boolean,
): ReadonlyArray<string> | undefined => {
  const kept: Array<string> = []
  for (const part of names) {
    if (part === ".") continue
    if (goesUpAs(part)) {
      if (kept.pop() === undefined) return undefined
    } else kept.push(part)
  }
  return kept
}

/** The names of the absolute path `written` below `working`, or undefined when it is not inside it. */
const inside = (
  working: string,
  written: string,
  windows: boolean,
  goesUpAs: (part: string) => boolean,
): ReadonlyArray<string> | undefined => {
  const [path, base] = [
    settled(namesOf(written, windows), goesUpAs),
    settled(namesOf(working, windows), goesUpAs),
  ]
  if (path === undefined || base === undefined || path.length < base.length) return undefined
  const same = (a: string, b: string) => (windows ? a.toLowerCase() === b.toLowerCase() : a === b)
  return base.every((name, at) => same(name, path[at] ?? "")) ? path.slice(base.length) : undefined
}

/**
 * The names below `working` that `written` lands in, none for `working`
 * itself, or why it lands nowhere: a part goes up from the folder at any
 * point, even to come back, as `../s1/infra`, since which folder that is
 * would change with the session; an absolute path lands only where it
 * starts with `working`, spelled as `working` spells it (in any case, on
 * Windows). The names are those a path makes of its parts, never `.`,
 * `..` or empty.
 */
export const folderIn = (
  working: string,
  written: string,
): Result.Result<ReadonlyArray<string>, FolderRefusal> => {
  if (written.includes("\0")) return Result.fail({ _tag: "HoldsNul" })
  const git = gitFolderPart(written)
  if (git !== undefined) return Result.fail({ _tag: "GitFolder", part: git })
  const windows = separatorOf(working) === "\\"
  const goesUpAs = windows ? goesUp : (part: string) => part === ".."
  const absolute = windows ? isAbsoluteAnywhere(written) : written.startsWith("/")
  const names = absolute
    ? inside(working, written, windows, goesUpAs)
    : settled(namesOf(written, windows), goesUpAs)
  if (names === undefined) return Result.fail({ _tag: "Outside", absolute })
  for (const name of names) {
    const bytes = encoder.encode(name).length
    if (bytes > NAME_MAX_BYTES) return Result.fail({ _tag: "NameTooLong", bytes })
  }
  return Result.succeed(names)
}

/** What is wrong with the text of a folder, in words that follow "it" or the folder as written. */
export const refusalClause = (
  refusal: Exclude<FolderRefusal, { readonly _tag: "Outside" }>,
): string => {
  switch (refusal._tag) {
    case "HoldsNul":
      return "holds a NUL character, which no file name can"
    case "NameTooLong":
      return `has a name of ${refusal.bytes} bytes, past the ${NAME_MAX_BYTES} a file system takes`
    case "GitFolder":
      return `names ${said(refusal.part)}, which git reads as a repository's own folder (.git)`
  }
}
