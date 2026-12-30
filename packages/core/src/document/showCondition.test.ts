import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import {
  BlockId,
  type ShowCondition,
  TaskCancelled,
  TaskFailed,
  TaskTimedOut,
} from "@runbooks/blocks-core/contract"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { type OutputValue, sensitiveOutput } from "../domain/exec/outputValues.ts"
import type { RunbookDocument } from "./document.ts"
import { parseRunbook } from "./parse.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import {
  conditionHolds,
  type ConditionReads,
  describeHidden,
  describeShowCondition,
  enclosingConditions,
  endingOf,
} from "./showCondition.ts"

const id = Schema.decodeSync(BlockId)

const output = (
  values: ReadonlyArray<string>,
  more: { negate?: boolean; whenUnknown?: "show" | "hide" } = {},
): ShowCondition => ({
  _tag: "Output",
  block: id("git_auth"),
  key: "GIT_PROVIDER",
  values: [values[0] ?? "", ...values.slice(1)],
  negate: more.negate ?? false,
  whenUnknown: more.whenUnknown ?? "show",
})

const result = (...endings: ReadonlyArray<"success" | "warn" | "fail">): ShowCondition => ({
  _tag: "Result",
  block: id("check_plan"),
  endings: [endings[0] ?? "fail", ...endings.slice(1)],
})

const reading = (value: OutputValue | undefined): ConditionReads => ({
  status: () => undefined,
  output: () => value,
})

describe("endingOf", () => {
  it("reads a run that ended, and no ending while none has, or after one was stopped", () => {
    expect(endingOf({ _tag: "Done", outcome: "success" })).toBe("success")
    expect(endingOf({ _tag: "Done", outcome: "warning" })).toBe("warn")
    expect(endingOf({ _tag: "Failed", error: new TaskFailed({ message: "exit 1" }) })).toBe("fail")
    expect(endingOf({ _tag: "Failed", error: new TaskTimedOut({ afterMillis: 20 }) })).toBe("fail")
    expect(endingOf({ _tag: "Failed", error: new TaskCancelled() })).toBeUndefined()
    expect(endingOf({ _tag: "Running" })).toBeUndefined()
    expect(endingOf({ _tag: "Idle" })).toBeUndefined()
    expect(endingOf(undefined)).toBeUndefined()
  })
})

describe("conditionHolds", () => {
  it("compares an output as text, exactly, or none of the values with negate", () => {
    expect(conditionHolds(output(["gitlab"]), reading("gitlab"))).toBe(true)
    expect(conditionHolds(output(["gitlab"]), reading("GitLab"))).toBe(false)
    expect(conditionHolds(output(["github", "gitlab"]), reading("gitlab"))).toBe(true)
    expect(conditionHolds(output(["github"], { negate: true }), reading("gitlab"))).toBe(true)
    expect(conditionHolds(output(["github"], { negate: true }), reading("github"))).toBe(false)
  })

  it("decides by whenUnknown until there is an output, whatever negate says", () => {
    expect(conditionHolds(output(["a"]), reading(undefined))).toBe(true)
    expect(conditionHolds(output(["a"], { whenUnknown: "hide" }), reading(undefined))).toBe(false)
    expect(
      conditionHolds(output(["a"], { negate: true, whenUnknown: "hide" }), reading(undefined)),
    ).toBe(false)
  })

  it("compares a sensitive value as <redacted>, an empty one as empty", () => {
    expect(conditionHolds(output(["sk-FAKE-1"]), reading(sensitiveOutput("sk-FAKE-1")))).toBe(false)
    expect(conditionHolds(output(["<redacted>"]), reading(sensitiveOutput("sk-FAKE-1")))).toBe(true)
    expect(conditionHolds(output([""]), reading(sensitiveOutput("")))).toBe(true)
  })

  it("holds on a result only once a run ended one of its ways", () => {
    const status = (s: ReturnType<ConditionReads["status"]>): ConditionReads => ({
      status: () => s,
      output: () => undefined,
    })
    expect(conditionHolds(result("fail"), status(undefined))).toBe(false)
    expect(
      conditionHolds(
        result("fail"),
        status({ _tag: "Failed", error: new TaskFailed({ message: "x" }) }),
      ),
    ).toBe(true)
    expect(
      conditionHolds(result("success", "warn"), status({ _tag: "Done", outcome: "warning" })),
    ).toBe(true)
    expect(conditionHolds(result("fail"), status({ _tag: "Done", outcome: "success" }))).toBe(false)
  })
})

describe("describeShowCondition", () => {
  it("says an output's values and a result's endings as a sentence after Only when", () => {
    expect(describeShowCondition(output(["gitlab"]))).toBe('git_auth.GIT_PROVIDER is "gitlab"')
    expect(describeShowCondition(output(["github"], { negate: true }))).toBe(
      'git_auth.GIT_PROVIDER is not "github"',
    )
    expect(describeShowCondition(output(["github", "gitlab"]))).toBe(
      'git_auth.GIT_PROVIDER is "github" or "gitlab"',
    )
    expect(describeShowCondition(output(["a", "b", "c"]))).toBe(
      'git_auth.GIT_PROVIDER is "a", "b" or "c"',
    )
    expect(describeShowCondition(result("fail"))).toBe("check_plan fails")
    expect(describeShowCondition(result("success", "warn"))).toBe(
      "check_plan succeeds or ends with a warning",
    )
  })

  it("says a result by the name given for its block, and an output by its reference", () => {
    const nameOf = (block: string) => `Step ${block}`
    expect(describeShowCondition(result("fail"), nameOf)).toBe("Step check_plan fails")
    expect(describeShowCondition(output(["gitlab"]), nameOf)).toBe(
      'git_auth.GIT_PROVIDER is "gitlab"',
    )
  })
})

describe("describeHidden", () => {
  const status = (now: BlockStatus | undefined): ConditionReads => ({
    status: () => now,
    output: () => undefined,
  })

  it("says what the condition asks for and what holds now, and the block it is written on", () => {
    expect(describeHidden(output(["a"]), reading("b"))).toBe(
      'It shows only when git_auth.GIT_PROVIDER is "a", and it is "b".',
    )
    expect(describeHidden(output(["a"]), reading(undefined), '<When id="w">')).toBe(
      'It is inside <When id="w">, which shows only when git_auth.GIT_PROVIDER is "a", and git_auth has not output GIT_PROVIDER.',
    )
    expect(describeHidden(output(["a"]), reading(sensitiveOutput("s3cret")))).toEndWith(
      ", and it is <redacted>.",
    )
    expect(describeHidden(output(["a"]), reading(`${"x".repeat(80)}\n`))).toEndWith(
      `, and it is "${"x".repeat(60)}…".`,
    )
  })

  it("says how the block a result is of last ended, or that it runs, was stopped or has not run", () => {
    const failed = new TaskFailed({ message: "exit 1" })
    const said: ReadonlyArray<readonly [BlockStatus | undefined, string]> = [
      [undefined, "check_plan has not run"],
      [{ _tag: "Idle" }, "check_plan has not run"],
      [{ _tag: "Running" }, "check_plan is running"],
      [{ _tag: "Failed", error: new TaskCancelled() }, "check_plan's run was stopped"],
      [{ _tag: "Failed", error: failed }, "check_plan ended in fail"],
    ]
    for (const [now, words] of said)
      expect(describeHidden(result("success"), status(now))).toBe(
        `It shows only when check_plan succeeds, and ${words}.`,
      )
  })
})

describe("enclosingConditions", () => {
  const documentOf = (blocks: ReadonlyArray<string>): RunbookDocument => {
    const parsed = parseRunbook(blocks.join("\n\n"), TOY_REGISTRY, {
      file: "demo/runbook.mdx",
      appVersion: "0.31.0",
    })
    if (parsed._tag === "Invalid") throw new Error(parsed.errors[0]?.message)
    return parsed.document
  }

  it("lists, for each block, the blocks with a condition it is written inside, outermost first", () => {
    const document = documentOf([
      '<Run id="pick" command="pick" outputs={["P"]} />',
      '<When of="pick" key="P" is={["a"]}>',
      '<Note title="Around">',
      '<When of="pick" key="P" is={["b"]}>',
      '<Run id="inner" command="ok" />',
      "</When>",
      "</Note>",
      "</When>",
      '<Note title="Elsewhere" />',
    ])
    expect([...enclosingConditions(document)]).toEqual([
      [2, [1]],
      [3, [1]],
      [4, [1, 3]],
    ])
  })

  it("is empty for a runbook without a condition", () => {
    const document = documentOf(['<Note title="A">', '<Run id="a" command="ok" />', "</Note>"])
    expect(enclosingConditions(document).size).toBe(0)
  })
})
