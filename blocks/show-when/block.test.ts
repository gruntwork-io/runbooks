import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { ShowCondition } from "@runbooks/blocks-core/contract"
import type { ParseResult } from "@runbooks/core/document/document"
import { configErrors } from "@runbooks/core/test-utils/configErrors"
import { parseRunbook } from "@runbooks/core/document/parse"
import { propsOf } from "@runbooks/core/test-utils/blockNode"
import { bigOverSmall } from "@runbooks/core/test-utils/linear"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { showWhen } from "./block.ts"

// ShowWhen's props through the real parser, with the toy blocks for the
// block it reads: what an author meets for each prop they get wrong.

const RUNBOOK = "/rb/runbook.mdx"
const REGISTRY = { ...TOY_REGISTRY, ShowWhen: showWhen }

const parsed = (runbook: string): ParseResult =>
  parseRunbook(runbook, REGISTRY, { file: RUNBOOK, appVersion: "0.31.0" })

/** The runbook with one ShowWhen, written with `props`, after a block that outputs `PROVIDER`. */
const withShowWhen = (props: string) =>
  [
    '<Run id="pick-provider" command="pick" outputs={["PROVIDER"]} />',
    "",
    `<ShowWhen ${props}>`,
    "",
    "Shown text.",
    "",
    "</ShowWhen>",
  ].join("\n")

/** Each configuration error's code, line, prop and message. */
const errorsOf = (runbook: string) =>
  configErrors(parsed(runbook)).map((e) => [
    e.code,
    e.location.span.start.line,
    e.location.prop,
    e.message,
  ])

describe("ShowWhen's props", () => {
  it("takes each comparison, alone, with or without whenUnknown", () => {
    for (const props of [
      'output="pick_provider.PROVIDER" equals="gitlab"',
      'output="pick-provider.PROVIDER" notEquals="gitlab" whenUnknown="hide"',
      'output="pick_provider.PROVIDER" in={["github", "gitlab"]} whenUnknown="show"',
    ])
      expect(errorsOf(withShowWhen(props))).toEqual([])
  })

  it("decodes output to the block, its id normalized, and the key", () => {
    const result = parsed(withShowWhen('output="pick-provider.PROVIDER" equals="gitlab"'))
    if (result._tag !== "Parsed") throw new Error("the runbook did not parse")
    expect(propsOf(result.document.blocks[1])).toEqual({
      output: { block: "pick_provider", key: "PROVIDER" },
      equals: "gitlab",
    })
  })

  it("shows by the comparison written, and by whenUnknown until the output exists, show if none", () => {
    const conditionOf = (props: string) => {
      const result = parsed(withShowWhen(props))
      if (result._tag !== "Parsed") throw new Error("the runbook did not parse")
      return result.document.blocks[1]?.showWhen
    }
    const output = (fields: Record<string, unknown>) =>
      Schema.decodeUnknownSync(ShowCondition)({
        _tag: "Output",
        block: "pick_provider",
        key: "PROVIDER",
        ...fields,
      })
    expect(conditionOf('output="pick-provider.PROVIDER" equals="gitlab"')).toEqual(
      output({ values: ["gitlab"], negate: false, whenUnknown: "show" }),
    )
    expect(
      conditionOf('output="pick_provider.PROVIDER" notEquals="github" whenUnknown="hide"'),
    ).toEqual(output({ values: ["github"], negate: true, whenUnknown: "hide" }))
    expect(conditionOf('output="pick_provider.PROVIDER" in={["a", "b"]}')).toEqual(
      output({ values: ["a", "b"], negate: false, whenUnknown: "show" }),
    )
    // A misconfigured one has none: what is written inside it shows.
    expect(conditionOf('output="pick_provider.PROVIDER"')).toBeUndefined()
  })

  it("needs output", () => {
    expect(errorsOf(withShowWhen('equals="gitlab"'))).toEqual([
      ["badProp", 3, "output", "<ShowWhen> needs the `output` prop."],
    ])
  })

  it("refuses an output that is not a block and a key joined by one dot", () => {
    for (const output of [
      "pick_provider",
      "pick_provider.",
      ".PROVIDER",
      "a.b.c",
      "pick provider.X",
    ])
      expect(errorsOf(withShowWhen(`output="${output}" equals="gitlab"`))).toEqual([
        [
          "badProp",
          3,
          "output",
          'the `output` prop of <ShowWhen>: it names a block and one of its outputs, joined by a dot, such as "git_auth.GIT_PROVIDER"',
        ],
      ])
  })

  it("needs one of equals, notEquals and in", () => {
    expect(errorsOf(withShowWhen('output="pick_provider.PROVIDER"'))).toEqual([
      [
        "badProp",
        3,
        "equals",
        "the `equals` prop of <ShowWhen>: set one of `equals`, `notEquals` or `in`, the value the output is compared with",
      ],
    ])
  })

  it("refuses two comparisons, at the second", () => {
    expect(errorsOf(withShowWhen('output="pick_provider.PROVIDER" equals="a" in={["b"]}'))).toEqual(
      [
        [
          "badProp",
          3,
          "in",
          "the `in` prop of <ShowWhen>: set one of `equals`, `notEquals` or `in`, not `equals` and `in`",
        ],
      ],
    )
  })

  it("refuses an empty in, and one that is not a list of text", () => {
    expect(errorsOf(withShowWhen('output="pick_provider.PROVIDER" in={[]}'))).toEqual([
      [
        "badProp",
        3,
        "in",
        'the `in` prop of <ShowWhen>: it lists one value or more, such as in={["github", "gitlab"]}',
      ],
    ])
    expect(errorsOf(withShowWhen('output="pick_provider.PROVIDER" in={[1]}'))).toEqual([
      [
        "badProp",
        3,
        "in",
        'the `in` prop of <ShowWhen>: it is text, compared with the output exactly, such as "gitlab" (at 0)',
      ],
    ])
  })

  it("refuses an equals or notEquals that is not text", () => {
    for (const test of ["equals", "notEquals"])
      expect(errorsOf(withShowWhen(`output="pick_provider.PROVIDER" ${test}={2}`))).toEqual([
        [
          "badProp",
          3,
          test,
          `the \`${test}\` prop of <ShowWhen>: it is text, compared with the output exactly, such as "gitlab"`,
        ],
      ])
  })

  it("refuses a whenUnknown other than show or hide", () => {
    expect(
      errorsOf(withShowWhen('output="pick_provider.PROVIDER" equals="a" whenUnknown="maybe"')),
    ).toEqual([
      [
        "badProp",
        3,
        "whenUnknown",
        'the `whenUnknown` prop of <ShowWhen>: it is "show" or "hide": whether the content shows until the output exists',
      ],
    ])
  })

  it("refuses an output its block declares sensitive, and takes another of its outputs", () => {
    const runbook = (key: string) =>
      [
        '<CloudLogin id="cloud" />',
        "",
        `<ShowWhen output="cloud.${key}" equals="x">`,
        "",
        "Text.",
        "",
        "</ShowWhen>",
      ].join("\n")
    expect(errorsOf(runbook("token"))).toEqual([
      [
        "badProp",
        3,
        "output",
        '`output` on <ShowWhen> reads cloud.token, which <CloudLogin id="cloud"> declares sensitive. A show condition can\'t read a sensitive output, so nothing secret decides what shows.',
      ],
    ])
    expect(errorsOf(runbook("account"))).toEqual([])
  })

  // A runbook's props are read before it is trusted, so finding the prop
  // that names the block stays linear in text an author controls.
  it("parses in time linear in a long value before output", () => {
    const runbook = (n: number) =>
      withShowWhen(`id="sw" equals="${"a".repeat(n)}" output="pick-provider.PROVIDER"`)
    expect(configErrors(parsed(runbook(3)))).toEqual([])
    expect(bigOverSmall(parsed, runbook, 2500, 1)).toBeLessThan(4)
  }, 60_000)

  it("reports what output reads at output, though another prop's value is the block's id", () => {
    const at = (props: string) => {
      const [error, ...rest] = configErrors(parsed(withShowWhen(props)))
      expect(rest).toEqual([])
      return [error?.code, error?.location.prop, error?.message]
    }
    expect(at('id="sw" equals="pick-provider" output="pick-provider.REGION"')).toEqual([
      "undeclaredOutput",
      "output",
      '`output` on <ShowWhen id="sw"> reads pick-provider.REGION, and <Run id="pick-provider"> doesn\'t declare `REGION`. It declares: `PROVIDER`.',
    ])
    // A value naming the same block with another key is not what it reads.
    expect(at('id="sw" equals="pick-provider.PROVIDER" output="pick-provider.REGION"')[1]).toBe(
      "output",
    )
    // Nor at its own id, when it names itself.
    expect(at('id="sw" equals="sw" output="sw.K"')).toEqual([
      "badProp",
      "output",
      '`output` on <ShowWhen id="sw"> reads sw.K: that is this block. A block can\'t show by its own result.',
    ])
  })

  it("reports every prop it refuses, each at its own line", () => {
    const runbook = [
      '<Run id="pick" command="pick" outputs={["PROVIDER"]} />',
      "",
      "<ShowWhen",
      '  output="pick"',
      '  equals="a"',
      '  whenUnknown="never"',
      ">",
      "",
      "Text.",
      "",
      "</ShowWhen>",
    ].join("\n")
    expect(errorsOf(runbook).map(([code, line, prop]) => [code, line, prop])).toEqual([
      ["badProp", 4, "output"],
      ["badProp", 6, "whenUnknown"],
    ])
  })
})
