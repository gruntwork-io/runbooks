import { Effect, Schema } from "effect"

export const orAbsent = <S extends Schema.Top>(schema: S) =>
  schema.pipe(Schema.catchDecoding(() => Effect.succeedNone))

export const field = <S extends Schema.Top>(schema: S) => Schema.optionalKey(orAbsent(schema))
