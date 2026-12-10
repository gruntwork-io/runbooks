/** It imports no Node built-in, so a block's definition and the window can use it. */
import { Result } from "effect"
import { goesUp, isAbsoluteAnywhere } from "../../relative-path.ts"
import { said } from "../boilerplate/said.ts"
import { gitFolderPart } from "../git/git-folder.ts"

export const NAME_MAX_BYTES = 255

export type FolderRefusal =
  | { readonly _tag: "HoldsNul" }
  | { readonly _tag: "NameTooLong"; readonly bytes: number }
  | { readonly _tag: "GitFolder"; readonly part: string }
  | { readonly _tag: "Outside"; readonly absolute: boolean }

const encoder = new TextEncoder()

export const separatorOf = (working: string): string => (working.includes("/") ? "/" : "\\")

const namesOf = (text: string, windows: boolean): ReadonlyArray<string> =>
  text.split(windows ? /[/\\]/ : "/").filter((part) => part !== "")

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

/** The names are never `.`, `..` or empty. */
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
