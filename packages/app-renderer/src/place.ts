import { Option, Schema } from "effect"
import { readPage, removePage, writePage } from "./system/pageStorage.ts"

const KEY = "runbooks.place"

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const At = Schema.Union([
  Schema.TaggedStruct("Top", {}),
  Schema.TaggedStruct("PageStart", {}),
  Schema.TaggedStruct("Step", { id: Schema.String, outside: Schema.Boolean }),
  Schema.TaggedStruct("Heading", { text: Schema.String, turn: Count, outside: Schema.Boolean }),
])

export type At = typeof At.Type

const Place = Schema.Struct({
  session: Schema.String,
  page: Count,
  at: At,
  introduction: Schema.optional(Schema.Boolean),
})

export type Place = typeof Place.Type

const FILES_KEY = "runbooks.files"

const FilesKept = Schema.Struct({
  session: Schema.String,
  open: Schema.optional(Schema.Boolean),
  opens: Schema.Literals(["held", "opening", "made"]),
  narrow: Schema.optional(Schema.Literals(["runbook", "files"])),
  over: Schema.optional(Schema.Boolean),
})

export type FilesKept = typeof FilesKept.Type

/** What is kept across a reload of the window, and read once, by the same session. */
function keptPage<A extends { readonly session: string }>(
  key: string,
  schema: Schema.Codec<A, unknown>,
) {
  const stored = Schema.fromJsonString(schema)
  return {
    keep: (value: A): void => writePage(key, Schema.encodeSync(stored)(value)),
    take: (session: string | undefined): A | undefined => {
      const found = readPage(key)
      if (found === undefined || !removePage(key)) return undefined
      return Schema.decodeUnknownOption(stored)(found).pipe(
        Option.filter((value) => value.session === session),
        Option.getOrUndefined,
      )
    },
  }
}

export const { keep: keepPlace, take: takePlace } = keptPage<Place>(KEY, Place)

export const { keep: keepFiles, take: takeFiles } = keptPage<FilesKept>(FILES_KEY, FilesKept)
