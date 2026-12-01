/**
 * What a <Prerequisites> check found for each tool, what that makes the
 * check, the lines its log says, and the outputs it gives. Pure: the run
 * (`check.ts`) looks the tools up and runs their version commands, and
 * works out the rest here. Ported from today's
 * src/domain/prerequisites/results.ts.
 */
import { Schema } from "effect"
import type { PathNotRead } from "@runbooks/blocks-core/contract"
import { cutText } from "@runbooks/core/cut-text"
import {
  extractVersion,
  parseConstraint,
  parseVersion,
  satisfiesConstraint,
} from "@runbooks/core/domain/prerequisites/version"
import {
  isOptional,
  type Requirement,
  type Tool,
  type ToolList,
  toolOutputKey,
  toolsOf,
  versionCommand,
} from "./toolList.ts"

/**
 * What the check found of one tool:
 * - found: on PATH, at a version that meets its constraint if it has one;
 * - missing: not on PATH;
 * - wrongVersion: on PATH, at a version that doesn't meet its constraint;
 * - unknownVersion: on PATH, but it printed no version to check;
 * - broken: on PATH, but its version command exited with an error, didn't
 *   finish, or couldn't run, so a script that runs it would fail too.
 */
export type ToolResult =
  | {
      readonly status: "found"
      readonly tool: Tool
      readonly path: string
      /** The version it printed, when the check read one. */
      readonly version?: string
    }
  | { readonly status: "missing"; readonly tool: Tool }
  | {
      readonly status: "wrongVersion"
      readonly tool: Tool
      readonly path: string
      readonly version: string
    }
  | { readonly status: "unknownVersion"; readonly tool: Tool; readonly path: string }
  | {
      readonly status: "broken"
      readonly tool: Tool
      readonly path: string
      /** How its version command failed, and the first lines it printed. */
      readonly error: string
    }

/**
 * What the check found of one tool, for the view (`TaskBlock.findings`): a
 * `ToolResult` without its tool, which the view has from the list.
 */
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
  Schema.Struct({ status: Schema.Literal("unknownVersion"), path: Schema.String }),
  Schema.Struct({ status: Schema.Literal("broken"), path: Schema.String, error: Schema.String }),
])
export type ToolFinding = typeof ToolFinding.Type

/**
 * What a check found, for its view: each tool it checked, by name, which
 * is unique in the list. The view marks each tool from it, a failed
 * check's too, whose outputs the engine withdraws. `pathNotRead`, when
 * PATH couldn't be read again before the check, is what the view says of
 * it (`pathNotReadText`).
 */
export const CheckFindings = Schema.Struct({
  tools: Schema.Record(Schema.String, ToolFinding),
  pathNotRead: Schema.optionalKey(Schema.String),
})
export type CheckFindings = typeof CheckFindings.Type

/** A tool's result as its view gets it (`ToolFinding`). */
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
      return { status: "unknownVersion", path: result.path }
    case "broken":
      return { status: "broken", path: result.path, error: result.error }
  }
}

/** What the check found of each tool, for its view (`CheckFindings`). */
export const checkFindings = (results: ReadonlyArray<ToolResult>): CheckFindings => ({
  tools: Object.fromEntries(results.map((result) => [result.tool.name, findingOf(result)])),
})

/**
 * What the check says when PATH couldn't be read again before it, in its
 * log and its view: what wasn't read and why, in the entry point's words,
 * then that it looked on the PATH from before.
 */
export const pathNotReadText = ({ message }: PathNotRead): string =>
  `${message} The check used the PATH from before.`

/** What running a tool's version command gave: its output, standard error in it, or why it gave none. */
export type ProbeOutcome =
  | { readonly _tag: "Ran"; readonly lines: ReadonlyArray<string>; readonly exitCode: number }
  | { readonly _tag: "TimedOut"; readonly afterMillis: number }
  /** It could not start: `code` is the error's code, such as ENOENT, never its message. */
  | { readonly _tag: "CouldNotRun"; readonly code: string }

/** A tool's result, with a line for the log that explains a version the check couldn't read. */
export interface CheckedTool {
  readonly result: ToolResult
  readonly note?: string
}

/** How the check went: every requirement met, only optional ones not, or a required one not. */
export type CheckOutcome = "pass" | "warn" | "fail"

export type LogLevel = "INFO" | "WARN" | "ERROR"

export interface LogEntry {
  readonly level: LogLevel
  readonly text: string
}

/** The longest part of a tool's output a log line quotes. */
const MAX_QUOTED_OUTPUT = 200

/**
 * How many lines of a broken tool's output its error quotes. A wrapper such
 * as a mise shim prints the cause first and a generic hint last.
 */
const MAX_QUOTED_ERROR_LINES = 3

const quoted = (line: string): string =>
  line.length > MAX_QUOTED_OUTPUT ? `${cutText(line, MAX_QUOTED_OUTPUT)}…` : line

/** The result for `tool` found at `path` that printed `version`, against its constraint. */
function evaluate(tool: Tool, path: string, version: string | undefined): ToolResult {
  const constraint = tool.version === undefined ? undefined : parseConstraint(tool.version)
  if (constraint === undefined || !constraint.ok)
    return { status: "found", tool, path, ...(version === undefined ? {} : { version }) }
  const parsed = version === undefined ? null : parseVersion(version)
  if (parsed === null || version === undefined) return { status: "unknownVersion", tool, path }
  return satisfiesConstraint(parsed, constraint.constraint)
    ? { status: "found", tool, path, version }
    : { status: "wrongVersion", tool, path, version }
}

/**
 * The result for `tool` from where the lookup found it (undefined when it
 * isn't on PATH) and how its version command went (undefined when the
 * check does not read its version).
 */
export function checkTool(
  tool: Tool,
  path: string | undefined,
  probe: ProbeOutcome | undefined,
): CheckedTool {
  if (path === undefined) return { result: { status: "missing", tool } }
  const command = versionCommand(tool)
  if (probe === undefined || command === undefined)
    return { result: { status: "found", tool, path } }
  switch (probe._tag) {
    case "TimedOut":
      return {
        result: {
          status: "broken",
          tool,
          path,
          error: `"${command}" didn't finish within ${probe.afterMillis / 1000} seconds.`,
        },
      }
    case "CouldNotRun":
      return {
        result: {
          status: "broken",
          tool,
          path,
          error: `"${command}" couldn't run: ${probe.code}.`,
        },
      }
    case "Ran": {
      // Checked before the version is read: a failing wrapper can print a
      // version number in its error, such as mise's "mise use -g az@2.85.0".
      if (probe.exitCode !== 0)
        return { result: { status: "broken", tool, path, error: failedProbe(command, probe) } }
      const version = extractVersion(probe.lines.join("\n")) ?? undefined
      const result = evaluate(tool, path, version)
      return version === undefined ? { result, note: printed(command, probe.lines) } : { result }
    }
  }
}

/** What a version command printed when no version could be read from it. */
function printed(command: string, lines: ReadonlyArray<string>): string {
  const first = lines.find((line) => line.trim() !== "")?.trim()
  return first === undefined
    ? `"${command}" printed nothing.`
    : `"${command}" printed: ${quoted(first)}`
}

/** How a version command that exited with an error failed, with the first lines it printed. */
function failedProbe(
  command: string,
  probe: { readonly lines: ReadonlyArray<string>; readonly exitCode: number },
): string {
  const lines = probe.lines
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .slice(0, MAX_QUOTED_ERROR_LINES)
    .map(quoted)
  const failed = `"${command}" exited with code ${probe.exitCode}`
  return lines.length === 0
    ? `${failed} and printed nothing.`
    : `${failed}. It printed:\n${lines.join("\n")}`
}

/** The names of the tools the check found. */
const foundNames = (results: ReadonlyArray<ToolResult>): ReadonlySet<string> =>
  new Set(results.filter(({ status }) => status === "found").map(({ tool }) => tool.name))

/** The requirements the check didn't meet: it found none of their tools. */
export function unmetRequirements(
  list: ToolList,
  results: ReadonlyArray<ToolResult>,
): ReadonlyArray<Requirement> {
  const found = foundNames(results)
  return list.requirements.filter(
    (requirement) => !toolsOf(requirement).some(({ name }) => found.has(name)),
  )
}

/** A required requirement not met fails the check; only optional ones not met make it a warning. */
export function checkOutcome(list: ToolList, results: ReadonlyArray<ToolResult>): CheckOutcome {
  const unmet = unmetRequirements(list, results)
  if (unmet.some((requirement) => !isOptional(requirement))) return "fail"
  return unmet.length > 0 ? "warn" : "pass"
}

/**
 * The tool the check found in place of `result`'s, when it didn't find
 * that one but found another of its `anyOf` list: `gh`, for a `glab` that
 * isn't installed. Undefined otherwise.
 */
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

/**
 * A log line for one tool's result. `instead` is the tool of its `anyOf`
 * list that was found in its place, if any: then the runbook doesn't need
 * it, and its problem is only information.
 */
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
        text: `${tool.name} at ${result.path} doesn't run: ${result.error.split("\n")[0] ?? ""}${after}`,
      }
  }
}

/** The check's log: each tool's result and its note, in order, then the summary. */
export function checkLog(
  list: ToolList,
  checked: ReadonlyArray<CheckedTool>,
): ReadonlyArray<LogEntry> {
  const results = checked.map(({ result }) => result)
  return [
    ...checked.flatMap(({ result, note }): LogEntry[] => {
      const instead = foundInstead(list, result, results)
      const described = describeResult(result, instead)
      // describeResult gives a broken tool's error its first line; a log line is one line.
      const [, ...more] = result.status === "broken" ? result.error.split("\n") : []
      const printedLines = more.map((line) => ({ level: described.level, text: `  ${line}` }))
      const noteLevel: LogLevel = result.status === "found" || instead ? "INFO" : "WARN"
      return [
        described,
        ...printedLines,
        ...(note === undefined ? [] : [{ level: noteLevel, text: note }]),
      ]
    }),
    summary(list, results),
  ]
}

/**
 * The requirements as a list of tools: an `anyOf` list's joined with "or",
 * and each optional one marked when `markOptional`.
 */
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

/** The check's last log line, which sums up its results: a failed or warning check's message too. */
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

/**
 * The outputs a passing or warning check gives, every one `toolOutputs`
 * declares: `<key>_path`, where the tool is; and for a tool whose version
 * it reads, `<key>_version`, the version it read, and `<key>_error`, how
 * its version command failed. Each is empty where it does not apply.
 */
export function checkOutputs(
  results: ReadonlyArray<ToolResult>,
): ReadonlyArray<readonly [string, string]> {
  return results.flatMap((result) => {
    const key = toolOutputKey(result.tool.name)
    const path = result.status === "missing" ? "" : result.path
    if (result.tool.versionArgs === undefined) return [[`${key}_path`, path] as const]
    const version =
      result.status === "found" || result.status === "wrongVersion" ? (result.version ?? "") : ""
    const error = result.status === "broken" ? result.error : ""
    return [
      [`${key}_path`, path] as const,
      [`${key}_version`, version] as const,
      [`${key}_error`, error] as const,
    ]
  })
}
