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

const Stored = Schema.fromJsonString(Place)

export function keepPlace(place: Place): void {
  writePage(KEY, Schema.encodeSync(Stored)(place))
}

export function takePlace(session: string | undefined): Place | undefined {
  const stored = readPage(KEY)
  if (stored === undefined || !removePage(KEY)) return undefined
  return Schema.decodeUnknownOption(Stored)(stored).pipe(
    Option.filter((place) => place.session === session),
    Option.getOrUndefined,
  )
}
