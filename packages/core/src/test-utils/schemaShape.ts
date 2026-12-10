import { createHash } from "node:crypto"
import { Schema } from "effect"

const WORDS = new Set(["description", "title"])

const withoutWords = (value: unknown, namesFields = false): unknown => {
  if (Array.isArray(value)) return value.map((item) => withoutWords(item))
  if (typeof value !== "object" || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, item]) => namesFields || !(WORDS.has(key) && typeof item === "string"))
      .map(([key, item]) => [key, withoutWords(item, key === "properties" && !namesFields)]),
  )
}

export const shapeOf = (schema: Schema.Top): string =>
  createHash("sha256")
    .update(JSON.stringify(withoutWords(Schema.toJsonSchemaDocument(schema))))
    .digest("hex")
    .slice(0, 16)
