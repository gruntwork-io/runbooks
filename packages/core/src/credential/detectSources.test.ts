import { describe, expect, it } from "bun:test"
import { Result, Schema, SchemaIssue } from "effect"
import { detectSources } from "./detectSources.ts"

const format = SchemaIssue.makeFormatterStandardSchemaV1()

const problems = (source: unknown) => {
  const read = Schema.decodeUnknownResult(detectSources(["cli"]))([source])
  return Result.isFailure(read)
    ? format(read.failure.issue).issues.map(({ message, path = [] }) => [
        message,
        path.map(String).join("."),
      ])
    : []
}

describe("a wrong source of a sign-in's `detectCredentials`", () => {
  it.each([
    [
      { env: { prefix: "ci" } },
      "a prefix is upper-case letters, digits and `_`, starting with a letter and ending with `_`, such as PROD_",
      "0.env.prefix",
    ],
    [{ env: 5 }, "Expected object", "0.env"],
    [{ block: 5 }, "Expected string", "0.block"],
  ])("says only what is wrong inside the form %j names", (source, message, path) => {
    expect(problems(source)).toEqual([[message, path]])
  })
})
