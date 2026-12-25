import { describe, expect, it } from "bun:test"
import { Result, Schema, SchemaIssue } from "effect"
import { detectSources, sourceBlocks } from "./detectSources.ts"

const format = SchemaIssue.makeFormatterStandardSchemaV1()

const problems = (source: unknown, named: ReadonlyArray<string> = ["cli"]) => {
  const read = Schema.decodeUnknownResult(detectSources(named))([source])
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

  it.each(["nope", 5, null, { foo: 1 }])(
    "is refused with every form it takes, the logins the block names among them: %j",
    (source) => {
      const forms = '{ env: { prefix: "PROD_" } } or { block: "some-id" }'
      expect(problems(source)).toEqual([[`Expected "env", "cli", ${forms}`, "0"]])
      expect(problems(source, [])).toEqual([[`Expected "env", ${forms}`, "0"]])
    },
  )
})

describe("the blocks a sign-in's `detectCredentials` reads", () => {
  it("are those its block sources name, not the logins it names", () => {
    const read = Schema.decodeUnknownSync(detectSources(["cli"]))([
      "env",
      "cli",
      { env: { prefix: "CI_" } },
      { block: "keys" },
    ])
    expect(
      sourceBlocks(() => [])
        .ids(read)
        .map(String),
    ).toEqual(["keys"])
  })
})
