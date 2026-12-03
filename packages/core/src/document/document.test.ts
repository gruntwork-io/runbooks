import { describe, expect, expectTypeOf, it } from "bun:test"
import { Schema } from "effect"
import { ConfigError, refusesRunbook } from "./configError.ts"
import {
  type ConfiguredNode,
  type MisconfiguredNode,
  type ParseResult,
  RunbookDocument,
} from "./document.ts"
import { ContentHash } from "./contentHash.ts"

const hash = (c: string) => `sha256:${c.repeat(64)}`
const span = { start: { line: 3, column: 1 }, end: { line: 3, column: 40 } }

const encoded = {
  file: "/runbooks/demo/runbook.mdx",
  frontMatter: { runbooks: ">= 0.31" },
  tree: {
    type: "root",
    children: [
      { type: "heading", depth: 1, children: [{ type: "text", value: "Demo" }] },
      { type: "block", index: 0, children: [] },
    ],
  },
  blocks: [
    {
      index: 0,
      tag: "Run",
      block: "Run",
      class: "task",
      id: "hello",
      idAsWritten: "hello",
      props: { command: "echo hi" },
      shared: { dependsOn: ["setup"], envFrom: ["aws"] },
      inputs: [],
      span,
      files: ["scripts/hello.sh"],
      errors: [],
    },
  ],
  edges: [
    {
      from: 0,
      to: 1,
      source: { _tag: "Prop", prop: "envFrom", capability: "env" },
      file: "/runbooks/demo/runbook.mdx",
      span,
    },
  ],
  hash: { runbook: hash("a"), files: { "scripts/hello.sh": hash("b") }, combined: hash("c") },
  warnings: [],
}

describe("RunbookDocument", () => {
  it("decodes a document with a block, an edge and file hashes", () => {
    const doc = Schema.decodeUnknownSync(RunbookDocument)(encoded)
    expect(doc.blocks[0]?.shared.envFrom?.map(String)).toEqual(["aws"])
    expect(doc.edges[0]?.source).toEqual({ _tag: "Prop", prop: "envFrom", capability: "env" })
    expect(doc.tree.children?.[1]).toEqual({ type: "block", index: 0, children: [] })
    expect(doc.blocks[0]?.files.map(String)).toEqual(["scripts/hello.sh"])
  })

  it("rejects a block that doesn't say which files it names", () => {
    const { files: _, ...unsaid } = encoded.blocks[0]!
    expect(() =>
      Schema.decodeUnknownSync(RunbookDocument)({ ...encoded, blocks: [unsaid] }),
    ).toThrow()
  })

  it("rejects a hash that is not sha256 hex", () => {
    expect(() => Schema.decodeUnknownSync(ContentHash)("md5:abc")).toThrow()
    expect(() =>
      Schema.decodeUnknownSync(RunbookDocument)({
        ...encoded,
        hash: { ...encoded.hash, combined: "sha256:XYZ" },
      }),
    ).toThrow()
  })

  it("rejects a reference to a capability that does not exist", () => {
    const edges = [
      { ...encoded.edges[0], source: { _tag: "Prop", prop: "x", capability: "admin" } },
    ]
    expect(() => Schema.decodeUnknownSync(RunbookDocument)({ ...encoded, edges })).toThrow()
  })
})

describe("Edge", () => {
  it("says whether a template read is behind a guard", () => {
    const edges = [
      { ...encoded.edges[0], source: { _tag: "Output", key: "org_id", guarded: true } },
    ]
    const doc = Schema.decodeUnknownSync(RunbookDocument)({ ...encoded, edges })
    expect(doc.edges[0]?.source).toEqual({ _tag: "Output", key: "org_id", guarded: true })
    const unsaid = [{ ...encoded.edges[0], source: { _tag: "Output", key: "org_id" } }]
    expect(() => Schema.decodeUnknownSync(RunbookDocument)({ ...encoded, edges: unsaid })).toThrow()
  })
})

describe("ConfigError", () => {
  it("carries the location as fields", () => {
    const error = new ConfigError({
      code: "missingReference",
      message: 'envFrom names "aws-auth", and no block has that id',
      location: {
        file: "runbook.mdx",
        span,
        block: { tag: "Run", id: "hello" },
        prop: "envFrom",
      },
      expected: "the id of a block that provides env",
      received: "aws-auth",
      suggestion: "aws_auth",
    })
    expect(error._tag).toBe("ConfigError")
    expect(error.location.span.start.line).toBe(3)
    expect(error.location.prop).toBe("envFrom")
  })

  it("rejects a line before the first", () => {
    const Encoded = Schema.toEncoded(ConfigError)
    expect(() =>
      Schema.decodeUnknownSync(Encoded)({
        _tag: "ConfigError",
        code: "syntax",
        message: "x",
        location: {
          file: "f",
          span: { start: { line: 0, column: 1 }, end: { line: 1, column: 1 } },
        },
      }),
    ).toThrow()
  })

  it("has a code for a runbook nested too deep to show, which refuses the runbook", () => {
    const error = Schema.decodeUnknownSync(Schema.toEncoded(ConfigError))({
      _tag: "ConfigError",
      code: "tooDeep",
      message: "Nested more than 100 levels deep.",
      location: { file: "runbook.mdx", span },
    })
    expect(error.code).toBe("tooDeep")
    expect(refusesRunbook(error.code)).toBe(true)
  })
})

describe("ConfiguredNode", () => {
  it("binds its block to its class, so a task node's block has the task's members", () => {
    expectTypeOf<ConfiguredNode<"task">>().toExtend<{ readonly block: { readonly run: unknown } }>()
    expectTypeOf<ConfiguredNode<"form">>().not.toExtend<{
      readonly block: { readonly run: unknown }
    }>()
  })

  it("narrows by its class to the node of that class", () => {
    expectTypeOf<Extract<ConfiguredNode, { readonly class: "task" }>>().toEqualTypeOf<
      ConfiguredNode<"task">
    >()
    expectTypeOf<Extract<MisconfiguredNode, { readonly class: "display" }>>().toEqualTypeOf<
      MisconfiguredNode<"display">
    >()
  })

  it("has props, and a misconfigured node has one error or more and no props", () => {
    expectTypeOf<ConfiguredNode>().toExtend<{ readonly props: unknown }>()
    expectTypeOf<ConfiguredNode>().not.toExtend<{ readonly errors: unknown }>()
    expectTypeOf<MisconfiguredNode>().not.toExtend<{ readonly props: unknown }>()
    expectTypeOf<readonly []>().not.toExtend<MisconfiguredNode["errors"]>()
  })
})

describe("ParseResult", () => {
  it("cannot be Invalid with no errors", () => {
    type Invalid = Extract<ParseResult, { _tag: "Invalid" }>
    expectTypeOf<{ _tag: "Invalid"; errors: readonly []; warnings: [] }>().not.toExtend<Invalid>()
  })
})
