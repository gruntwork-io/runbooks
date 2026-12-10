/**
 * Schema pieces for reading a forge CLI's config file (glab's `config.yml`,
 * gh's `hosts.yml`). A person edits these files, so a value of another type
 * than the reader expects reads as absent and leaves its siblings.
 */
import { Effect, Schema } from "effect"

/** `schema`, with a value it refuses decoded as absent. */
export const orAbsent = <S extends Schema.Top>(schema: S) =>
  schema.pipe(Schema.catchDecoding(() => Effect.succeedNone))

/** A struct key that may be missing, and is absent when its value isn't `schema`'s type. */
export const field = <S extends Schema.Top>(schema: S) => Schema.optionalKey(orAbsent(schema))
