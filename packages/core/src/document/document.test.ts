import { describe, expect, expectTypeOf, it } from "bun:test"
import { Schema } from "effect"
import type { BlockId } from "@runbooks/blocks-core/contract"
import {
  BlockErrorCode,
  ConfigError,
  ConfigErrorCode,
  refusesRunbook,
  RunbookErrorCode,
} from "./configError.ts"
import {
  type ConfiguredNode,
  type MisconfiguredNode,
  DocumentHash,
  Edge,
  type ParseResult,
  withError,
} from "./document.ts"
import { ContentHash } from "./contentHash.ts"
import { parseRunbook } from "./parse.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"

const hash = (c: string) => `sha256:${c.repeat(64)}`
const span = { start: { line: 3, column: 1 }, end: { line: 3, column: 40 } }

const edge = {
  from: 0,
  to: 1,
  source: { _tag: "Prop", prop: "envFrom", capability: "env" },
  file: "/runbooks/demo/runbook.mdx",
  span,
}

describe("DocumentHash", () => {
  it("rejects a hash that is not sha256 hex", () => {
    expect(() => Schema.decodeUnknownSync(ContentHash)("md5:abc")).toThrow()
    const hashes = { runbook: hash("a"), files: { "scripts/hello.sh": hash("b") } }
    const decoded = Schema.decodeUnknownSync(DocumentHash)({ ...hashes, combined: hash("c") })
    expect(String(decoded.combined)).toBe(hash("c"))
    expect(() =>
      Schema.decodeUnknownSync(DocumentHash)({ ...hashes, combined: "sha256:XYZ" }),
    ).toThrow()
  })
})

describe("Edge", () => {
  it("decodes a reference a prop makes, with its capability", () => {
    expect(Schema.decodeUnknownSync(Edge)(edge).source).toEqual({
      _tag: "Prop",
      prop: "envFrom",
      capability: "env",
    })
  })

  it("rejects a reference to a capability that does not exist", () => {
    const source = { _tag: "Prop", prop: "x", capability: "admin" }
    expect(() => Schema.decodeUnknownSync(Edge)({ ...edge, source })).toThrow()
  })

  it("says whether a template read is behind a guard", () => {
    const source = { _tag: "Output", key: "org_id", guarded: true }
    expect(Schema.decodeUnknownSync(Edge)({ ...edge, source }).source).toEqual({
      _tag: "Output",
      key: "org_id",
      guarded: true,
    })
    const unsaid = { _tag: "Output", key: "org_id" }
    expect(() => Schema.decodeUnknownSync(Edge)({ ...edge, source: unsaid })).toThrow()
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

describe("the codes that refuse a runbook", () => {
  it("are the nine of a runbook's own file, text, size and names, and no code of a block", () => {
    expect(RunbookErrorCode.literals.filter(refusesRunbook)).toEqual([
      "notARunbook",
      "syntax",
      "notAllowed",
      "unknownBlock",
      "versionRequired",
      "tooDeep",
      "tooLarge",
      "tooSlow",
      "nameTooLong",
    ])
    expect(BlockErrorCode.literals.filter(refusesRunbook)).toEqual([])
  })

  it("are decided for every code a configuration error has", () => {
    const decided = Object.fromEntries(
      ConfigErrorCode.members
        .flatMap((member) => member.literals)
        .map((code) => [code, refusesRunbook(code)]),
    )
    expect(Object.keys(decided)).toEqual([...RunbookErrorCode.literals, ...BlockErrorCode.literals])
    expect(Object.values(decided).filter(Boolean)).toHaveLength(RunbookErrorCode.literals.length)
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

  it("has an id unless its class is display, and a misconfigured node may have none", () => {
    expectTypeOf<ConfiguredNode<"task">["id"]>().toEqualTypeOf<BlockId>()
    expectTypeOf<ConfiguredNode<"form">["id"]>().toEqualTypeOf<BlockId>()
    expectTypeOf<ConfiguredNode<"credential">["id"]>().toEqualTypeOf<BlockId>()
    expectTypeOf<undefined>().toExtend<ConfiguredNode<"display">["id"]>()
    expectTypeOf<undefined>().toExtend<MisconfiguredNode<"task">["id"]>()
  })

  it("has props, and a misconfigured node has one error or more and no props", () => {
    expectTypeOf<ConfiguredNode>().toExtend<{ readonly props: unknown }>()
    expectTypeOf<ConfiguredNode>().not.toExtend<{ readonly errors: unknown }>()
    expectTypeOf<MisconfiguredNode>().not.toHaveProperty("props")
    expectTypeOf<readonly []>().not.toExtend<MisconfiguredNode["errors"]>()
  })
})

describe("withError", () => {
  it("makes a configured node misconfigured, with no props key, and adds to a misconfigured one's errors", () => {
    const parsed = parseRunbook('<Run id="build" command="make" />', TOY_REGISTRY, {
      file: "runbook.mdx",
      appVersion: "0.31.0",
    })
    const node = parsed._tag === "Parsed" ? parsed.document.blocks[0] : undefined
    expect(node?._tag).toBe("Configured")
    if (node === undefined) return
    const error = (message: string) =>
      new ConfigError({
        code: "missingReference",
        message,
        location: { file: "runbook.mdx", span },
      })
    const [first, second] = [error("first"), error("second")]
    const once = withError(node, first)
    expect([once._tag, "props" in once, once.errors]).toEqual(["Misconfigured", false, [first]])
    expect(withError(once, second).errors).toEqual([first, second])
  })
})

describe("ParseResult", () => {
  it("cannot be Invalid with no errors", () => {
    type Invalid = Extract<ParseResult, { _tag: "Invalid" }>
    expectTypeOf<{ _tag: "Invalid"; errors: readonly []; warnings: [] }>().not.toExtend<Invalid>()
  })
})
