import { Schema } from "effect"
import { withFullStop } from "@runbooks/core/cut-text"
import {
  extractVersion,
  parseConstraint,
  parseVersion,
  satisfiesConstraint,
} from "@runbooks/core/domain/prerequisites/version"
import { LIMITS } from "@runbooks/core/protocol"
import { type KeptLines, printedOf, shareOf, type ShownText } from "./printed.ts"
import {
  isOptional,
  type Requirement,
  type Tool,
  type ToolList,
  toolOutputKey,
  toolsOf,
  versionCommand,
} from "./toolList.ts"

export const NOT_CHECKED = "Runbooks couldn't check the tools"

const HowBroken = Schema.Literals(["printed", "silent", "tooSlow", "notStarted"])
type HowBroken = typeof HowBroken.Type

export type ToolResult =
  | {
      readonly status: "found"
      readonly tool: Tool
      readonly path: string
      readonly version?: string
    }
  | { readonly status: "missing"; readonly tool: Tool }
  | {
      readonly status: "wrongVersion"
      readonly tool: Tool
      readonly path: string
      readonly version: string
    }
  | {
      readonly status: "unknownVersion"
      readonly tool: Tool
      readonly path: string
      readonly printed: ShownText
    }
  | {
      readonly status: "broken"
      readonly tool: Tool
      readonly path: string
      readonly how: HowBroken
      readonly sentence: string
      readonly printed?: ShownText
    }

export const ToolFinding = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("found"),
    path: Schema.String,
    version: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ status: Schema.Literal("missing") }),
  Schema.Struct({
    status: Schema.Literal("wrongVersion"),
    path: Schema.String,
    version: Schema.String,
  }),
  Schema.Struct({
    status: Schema.Literal("unknownVersion"),
    path: Schema.String,
    printed: Schema.optionalKey(Schema.String),
    more: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({
    status: Schema.Literal("broken"),
    path: Schema.String,
    error: Schema.String,
    how: Schema.optionalKey(HowBroken),
    printedAt: Schema.optionalKey(Schema.Int),
    more: Schema.optionalKey(Schema.Literal(true)),
  }),
])
export type ToolFinding = typeof ToolFinding.Type

export const CheckFindings = Schema.Struct({
  tools: Schema.Record(Schema.String, ToolFinding),
  folder: Schema.optionalKey(Schema.String),
})
export type CheckFindings = typeof CheckFindings.Type

const errorOf = ({
  sentence,
  printed,
}: Extract<ToolResult, { readonly status: "broken" }>): string =>
  printed === undefined ? sentence : `${sentence}\n${printed.text}`

function findingOf(result: ToolResult): ToolFinding {
  switch (result.status) {
    case "found":
      return {
        status: "found",
        path: result.path,
        ...(result.version === undefined ? {} : { version: result.version }),
      }
    case "missing":
      return { status: "missing" }
    case "wrongVersion":
      return { status: "wrongVersion", path: result.path, version: result.version }
    case "unknownVersion":
      return {
        status: "unknownVersion",
        path: result.path,
        printed: result.printed.text,
        ...(result.printed.more && { more: true }),
      }
    case "broken":
      return {
        status: "broken",
        path: result.path,
        error: errorOf(result),
        how: result.how,
        ...(result.printed && { printedAt: result.sentence.length + 1 }),
        ...(result.printed?.more && { more: true }),
      }
  }
}

export const checkFindings = (
  results: ReadonlyArray<ToolResult>,
  folder?: string,
): CheckFindings => ({
  tools: Object.fromEntries(results.map((result) => [result.tool.name, findingOf(result)])),
  ...(folder === undefined ? {} : { folder }),
})

const printedIn = (result: ToolResult): ShownText | undefined =>
  result.status === "unknownVersion" || result.status === "broken" ? result.printed : undefined

export function fittedResults(
  results: ReadonlyArray<ToolResult>,
  folder?: string,
): ReadonlyArray<ToolResult> {
  const texts = results.flatMap((result) => printedIn(result)?.text ?? [])
  const withTexts = (change: (shown: ShownText) => ShownText) =>
    results.map((result): ToolResult =>
      (result.status === "unknownVersion" || result.status === "broken") && result.printed
        ? { ...result, printed: change(result.printed) }
        : result,
    )
  const empty = withTexts(() => ({ text: "", more: true }))
  const room = LIMITS.maxFindingsChars - JSON.stringify(checkFindings(empty, folder)).length
  return room < 0 ? results : withTexts(shareOf(texts, room))
}

export type ProbeOutcome =
  | ({ readonly _tag: "Ran"; readonly exitCode: number } & KeptLines)
  | { readonly _tag: "TimedOut"; readonly afterMillis: number }
  | { readonly _tag: "CouldNotRun"; readonly code: string }
  | { readonly _tag: "Refused"; readonly sentence: string }

export interface CheckedTool {
  readonly result: ToolResult
  readonly log?: ReadonlyArray<string>
}

export type CheckOutcome = "pass" | "warn" | "fail"

export type LogLevel = "INFO" | "WARN" | "ERROR"

export interface LogEntry {
  readonly level: LogLevel
  readonly text: string
}

export const VERSION_LINES = 100

function evaluate(tool: Tool, path: string, version: string): ToolResult {
  const constraint = tool.version === undefined ? undefined : parseConstraint(tool.version)
  const parsed = parseVersion(version)
  return constraint?.ok !== true ||
    (parsed !== null && satisfiesConstraint(parsed, constraint.constraint))
    ? { status: "found", tool, path, version }
    : { status: "wrongVersion", tool, path, version }
}

export function checkTool(
  tool: Tool,
  path: string | undefined,
  probe: ProbeOutcome | undefined,
): CheckedTool {
  if (path === undefined) return { result: { status: "missing", tool } }
  const command = versionCommand(tool)
  if (probe === undefined || command === undefined)
    return { result: { status: "found", tool, path } }
  const broken = (how: HowBroken, sentence: string, printed?: ShownText): ToolResult => ({
    status: "broken",
    tool,
    path,
    how,
    sentence,
    ...(printed && { printed }),
  })
  switch (probe._tag) {
    case "TimedOut":
      return {
        result: broken(
          "tooSlow",
          `"${command}" didn't finish within ${probe.afterMillis / 1000} seconds.`,
        ),
      }
    case "CouldNotRun":
      return {
        result: broken("notStarted", `Runbooks couldn't start "${command}" (${probe.code}).`),
      }
    case "Refused":
      return {
        result: broken(
          "notStarted",
          `Runbooks couldn't start "${command}": ${withFullStop(probe.sentence)}`,
        ),
      }
    case "Ran": {
      const version =
        probe.exitCode === 0
          ? extractVersion(
              probe.lines
                .slice(0, VERSION_LINES)
                .map(({ line }) => line)
                .join("\n"),
            )
          : null
      if (version !== null) return { result: evaluate(tool, path, version) }
      const { shown, log } = printedOf(probe)
      if (probe.exitCode !== 0) {
        const failed = `"${command}" exited with code ${probe.exitCode}`
        return shown.text === ""
          ? { result: broken("silent", `${failed} and printed nothing.`) }
          : { result: broken("printed", `${failed}. It printed:`, shown), log }
      }
      return tool.version === undefined
        ? { result: { status: "found", tool, path }, log }
        : { result: { status: "unknownVersion", tool, path, printed: shown }, log }
    }
  }
}

const foundNames = (results: ReadonlyArray<ToolResult>): ReadonlySet<string> =>
  new Set(results.filter(({ status }) => status === "found").map(({ tool }) => tool.name))

export function unmetRequirements(
  list: ToolList,
  results: ReadonlyArray<ToolResult>,
): ReadonlyArray<Requirement> {
  const found = foundNames(results)
  return list.requirements.filter(
    (requirement) => !toolsOf(requirement).some(({ name }) => found.has(name)),
  )
}

export function checkOutcome(list: ToolList, results: ReadonlyArray<ToolResult>): CheckOutcome {
  const unmet = unmetRequirements(list, results)
  if (unmet.some((requirement) => !isOptional(requirement))) return "fail"
  return unmet.length > 0 ? "warn" : "pass"
}

function foundInstead(
  list: ToolList,
  result: ToolResult,
  results: ReadonlyArray<ToolResult>,
): Tool | undefined {
  if (result.status === "found") return undefined
  const found = foundNames(results)
  const requirement = list.requirements.find((r) =>
    toolsOf(r).some(({ name }) => name === result.tool.name),
  )
  return requirement === undefined
    ? undefined
    : toolsOf(requirement).find(({ name }) => found.has(name))
}

function describeResult(result: ToolResult, instead: Tool | undefined): LogEntry {
  const { tool } = result
  const needs = tool.version === undefined ? "" : ` (needs ${tool.version})`
  const failLevel: LogLevel = instead ? "INFO" : tool.optional ? "WARN" : "ERROR"
  const after = instead
    ? ` ${instead.name} is installed instead.`
    : tool.optional
      ? " This tool is optional."
      : ""
  switch (result.status) {
    case "found": {
      const name = result.version === undefined ? tool.name : `${tool.name} ${result.version}`
      return { level: "INFO", text: `${name}${needs}: found at ${result.path}` }
    }
    case "missing":
      return { level: failLevel, text: `${tool.name}: not found on PATH.${after}` }
    case "wrongVersion":
      return {
        level: failLevel,
        text: `${tool.name} ${result.version} at ${result.path} doesn't meet the version requirement ${tool.version ?? ""}.${after}`,
      }
    case "unknownVersion":
      return {
        level: failLevel,
        text: `${tool.name} at ${result.path}: "${versionCommand(tool) ?? tool.name}" printed no version number to check against ${tool.version ?? ""}.${after}`,
      }
    case "broken":
      return {
        level: failLevel,
        text: `${tool.name} at ${result.path} doesn't run: ${result.sentence}${after}`,
      }
  }
}

const indented = (lines: ReadonlyArray<string>, level: LogLevel): ReadonlyArray<LogEntry> =>
  lines.map((line) => ({ level, text: `  ${line}` }))

export function checkLog(
  list: ToolList,
  checked: ReadonlyArray<CheckedTool>,
): ReadonlyArray<LogEntry> {
  const results = checked.map(({ result }) => result)
  return [
    ...checked.flatMap(({ result, log }): LogEntry[] => {
      const instead = foundInstead(list, result, results)
      const described = describeResult(result, instead)
      if (log === undefined) return [described]
      if (result.status === "broken") return [described, ...indented(log, described.level)]
      const level: LogLevel = result.status === "found" || instead ? "INFO" : "WARN"
      const command = `"${versionCommand(result.tool) ?? result.tool.name}"`
      const [first, ...more] = log
      const text =
        first === undefined ? `${command} printed nothing.` : `${command} printed: ${first}`
      return [described, { level, text }, ...indented(more, level)]
    }),
    summary(list, results),
  ]
}

function requirementNames(requirements: ReadonlyArray<Requirement>, markOptional: boolean): string {
  return requirements
    .map((requirement) => {
      const names = toolsOf(requirement)
        .map(({ name }) => name)
        .join(" or ")
      return markOptional && isOptional(requirement) ? `${names} (optional)` : names
    })
    .join(", ")
}

export function summary(list: ToolList, results: ReadonlyArray<ToolResult>): LogEntry {
  const unmet = unmetRequirements(list, results)
  const outcome = checkOutcome(list, results)
  switch (outcome) {
    case "pass": {
      const [only, ...others] = list.requirements
      if (only !== undefined && others.length === 0) {
        const found = foundNames(results)
        const tool = toolsOf(only).find(({ name }) => found.has(name)) ?? toolsOf(only)[0]
        return { level: "INFO", text: `${tool?.name ?? ""} is installed.` }
      }
      return { level: "INFO", text: `All ${list.requirements.length} tools are installed.` }
    }
    case "warn":
      return {
        level: "WARN",
        text: `The required tools are installed. Optional tools to install or update: ${requirementNames(unmet, false)}.`,
      }
    case "fail":
      return {
        level: "ERROR",
        text: `Tools to install or update: ${requirementNames(unmet, true)}.`,
      }
  }
}

export function checkOutputs(
  results: ReadonlyArray<ToolResult>,
): ReadonlyArray<readonly [string, string]> {
  return results.flatMap((result) => {
    const key = toolOutputKey(result.tool.name)
    const path = result.status === "missing" ? "" : result.path
    if (result.tool.versionArgs === undefined) return [[`${key}_path`, path] as const]
    const version =
      result.status === "found" || result.status === "wrongVersion" ? (result.version ?? "") : ""
    const error = result.status === "broken" ? errorOf(result) : ""
    return [
      [`${key}_path`, path] as const,
      [`${key}_version`, version] as const,
      [`${key}_error`, error] as const,
    ]
  })
}
