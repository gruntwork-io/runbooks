/**
 * The tools a <Prerequisites> block checks, from the YAML in its code
 * fence, which the parser reads into its `yaml` prop:
 *
 *   tools:
 *     - git
 *     - name: tofu
 *       version: ">= 1.6"
 *       install: "[Install OpenTofu](https://opentofu.org/docs/intro/install/)"
 *     - anyOf: [gh, glab]
 *       optional: true
 *
 * `ToolListYaml` reads it once, when the runbook is parsed: every problem
 * in it is an issue at its path, which the parser reports at its YAML line,
 * and the block never runs. It decodes to a `ToolList`, and encodes back to
 * YAML of the same tools, which it reads to the same list.
 *
 * The commands the check runs come from here too (`versionCommand`), so the
 * block shows what it runs, as it runs it.
 */
import { Schema, SchemaGetter } from "effect"
import type { OutputDecls } from "@runbooks/blocks-core/contract"
import { holdsReference } from "@runbooks/core/document/fill"
import { said } from "@runbooks/core/domain/boilerplate/said"
import { namedWord, shellWord, unsafeShellWord } from "@runbooks/core/domain/exec/blockEnv"
import { parseConstraint } from "@runbooks/core/domain/prerequisites/version"

export const Tool = Schema.Struct({
  /** The command looked up on PATH, such as "tofu". */
  name: Schema.String,
  /** Markdown that says what the runbook uses the tool for. */
  description: Schema.optionalKey(Schema.String),
  /** The version constraint as written, such as ">= 1.6", which `parseConstraint` reads. */
  version: Schema.optionalKey(Schema.String),
  /**
   * The arguments that make the tool print its version. Set only when the
   * check reads its version: the tool has a `version` (they default to
   * `--version`), or the runbook gives them.
   */
  versionArgs: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Markdown that says how to install the tool, shown when it is missing or the wrong version. */
  install: Schema.optionalKey(Schema.String),
  /** Missing, it makes the check a warning, not a failure. A tool in an `anyOf` list has its list's. */
  optional: Schema.Boolean,
})
export type Tool = typeof Tool.Type

/** Something the runbook needs: one tool, or an `anyOf` list of tools any one of which will do. */
export const Requirement = Schema.Union([
  Schema.TaggedStruct("Tool", { tool: Tool }),
  Schema.TaggedStruct("AnyOf", {
    /** Two or more, in order. */
    tools: Schema.Array(Tool),
    /** Markdown that says what the runbook uses the list's tools for. */
    description: Schema.optionalKey(Schema.String),
    optional: Schema.Boolean,
  }),
])
export type Requirement = typeof Requirement.Type

export const ToolList = Schema.Struct({
  /** What the runbook needs, in order: at least one. */
  requirements: Schema.Array(Requirement),
})
export type ToolList = typeof ToolList.Type

/** The arguments a tool's version is read with when the runbook gives a `version` and none. */
export const DEFAULT_VERSION_ARGS: ReadonlyArray<string> = ["--version"]

/** A command name: never a path, whitespace or shell syntax. */
const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/

const TOOL_KEYS = ["name", "description", "version", "versionArgs", "install", "optional"]

const ANY_OF_KEYS = ["anyOf", "description", "optional"]

/** A problem in the YAML, at its path from the YAML's root, as a schema filter reports one. */
interface Issue {
  readonly path: ReadonlyArray<string | number>
  readonly issue: string
}

/** What the YAML holds: its list, of the entries that read, and each problem in it. */
interface Read {
  readonly list: ToolList
  readonly issues: ReadonlyArray<Issue>
}

/** The tools a requirement names, in order. */
export const toolsOf = (requirement: Requirement): ReadonlyArray<Tool> =>
  requirement._tag === "Tool" ? [requirement.tool] : requirement.tools

/** Whether the runbook can do without `requirement`: a check that does not meet it only warns. */
export const isOptional = (requirement: Requirement): boolean =>
  requirement._tag === "Tool" ? requirement.tool.optional : requirement.optional

/** Every tool the check looks for, each requirement's in order. */
export const allTools = (list: ToolList): ReadonlyArray<Tool> => list.requirements.flatMap(toolsOf)

/** A markdown text of the list: a requirement's or a tool's description, or a tool's install hint. */
export type ListText = "description" | "install"

/**
 * Where a text of the list is (`ShownProps.nestedMarkdown`): its
 * requirement's place in the list, then for a tool of an `anyOf` list its
 * place in that, then which text, as `1.0.install`. It says where the text
 * is, never what it says, so the view finds it in the list filled.
 */
export const textKey = (place: ReadonlyArray<number>, text: ListText): string =>
  [...place, text].join(".")

/** A tool's markdown texts, at `place`, by `textKey`. */
const toolTexts = (tool: Tool, place: ReadonlyArray<number>): ReadonlyArray<[string, string]> => [
  ...(tool.description === undefined
    ? []
    : [[textKey(place, "description"), tool.description] as [string, string]]),
  ...(tool.install === undefined
    ? []
    : [[textKey(place, "install"), tool.install] as [string, string]]),
]

/** The list's markdown texts by `textKey`: each requirement's description, and each tool's and its install hint. */
export function listTexts(list: ToolList): { readonly [key: string]: string } {
  return Object.fromEntries(
    list.requirements.flatMap((requirement, at) =>
      requirement._tag === "Tool"
        ? toolTexts(requirement.tool, [at])
        : [
            ...(requirement.description === undefined
              ? []
              : [[textKey([at], "description"), requirement.description] as [string, string]]),
            ...requirement.tools.flatMap((tool, inList) => toolTexts(tool, [at, inList])),
          ],
    ),
  )
}

/**
 * The start of the output names a tool's results get, from its name. A
 * character that can't be in an output name becomes "_", and a leading
 * digit gets a "_" before it: `session-manager-plugin` publishes
 * `session_manager_plugin_path`.
 */
export function toolOutputKey(name: string): string {
  const key = name.replace(/[^A-Za-z0-9_]/g, "_")
  return /^\d/.test(key) ? `_${key}` : key
}

/**
 * The outputs a check of `list` gives: `<key>_path` for every tool, and
 * `<key>_version` and `<key>_error` for every tool whose version it reads.
 * A check that passes or warns gives each, empty where it does not apply.
 */
export function toolOutputs(list: ToolList): OutputDecls<string> {
  return Object.fromEntries(
    allTools(list).flatMap(({ name, versionArgs }) => {
      const key = toolOutputKey(name)
      const names = versionArgs === undefined ? [`${key}_path`] : outputNames(key)
      return names.map((output) => [output, { sensitive: false }])
    }),
  )
}

const outputNames = (key: string) => [`${key}_path`, `${key}_version`, `${key}_error`]

/**
 * The command that reads `tool`'s version, as it would be typed, each
 * argument quoted as bash needs it: "tofu --version". The check runs the
 * tool found on PATH with these arguments and no shell between, so this is
 * what it runs. Undefined for a tool whose version it does not read.
 */
export function versionCommand(tool: Tool): string | undefined {
  return tool.versionArgs === undefined
    ? undefined
    : [tool.name, ...tool.versionArgs.map(shellWord)].join(" ")
}

/**
 * Commands a person can run to check `list` by hand, one line for each
 * requirement: a tool's version command, or `command -v` for one whose
 * version it does not read. An `anyOf` list's are joined with `||`, so its
 * line succeeds when any of its tools is installed.
 */
export function checkCommands(list: ToolList): string {
  return list.requirements
    .map((requirement) =>
      toolsOf(requirement)
        .map((tool) => versionCommand(tool) ?? `command -v ${tool.name}`)
        .join(" || "),
    )
    .join("\n")
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Reads the YAML's tools, and every problem in them, in one pass. */
function readToolList(data: unknown): Read {
  const issues: Issue[] = []
  const requirements: Requirement[] = []
  if (!isRecord(data) || !Object.hasOwn(data, "tools")) {
    issues.push({ path: [], issue: "list the tools under a `tools:` key" })
    return { list: { requirements }, issues }
  }
  for (const key of Object.keys(data))
    if (key !== "tools")
      issues.push({
        path: [key],
        issue: `unknown key "${said(key)}": the YAML has only a \`tools:\` list`,
      })
  const { tools } = data
  if (!Array.isArray(tools) || tools.length === 0) {
    issues.push({ path: ["tools"], issue: "`tools:` must be a list with at least one tool" })
    return { list: { requirements }, issues }
  }
  tools.forEach((entry: unknown, index) => {
    const requirement = readRequirement(entry, ["tools", index], `Tool ${index + 1}`, issues)
    if (requirement !== undefined) requirements.push(requirement)
  })
  outputClashes(requirements, issues)
  return { list: { requirements }, issues }
}

/** The `tools:` list's entry at `path`: a tool, or an `anyOf` list of tools. */
function readRequirement(
  entry: unknown,
  path: ReadonlyArray<string | number>,
  where: string,
  issues: Issue[],
): Requirement | undefined {
  if (!isRecord(entry) || !Object.hasOwn(entry, "anyOf")) {
    const tool = readTool(entry, path, where, undefined, issues)
    return tool === undefined ? undefined : { _tag: "Tool", tool }
  }
  const before = issues.length
  if (Object.hasOwn(entry, "name"))
    issues.push({
      path,
      issue: `${where} has both a \`name\` and an \`anyOf\` list. Give each tool in the list its own name`,
    })
  for (const key of Object.keys(entry))
    if (!ANY_OF_KEYS.includes(key))
      issues.push({
        path: [...path, key],
        issue: `${where} has an unknown key "${said(key)}". An \`anyOf\` list can have ${ANY_OF_KEYS.join(", ")}, and the other keys go on its tools`,
      })
  const { anyOf, description, optional } = entry
  if (description !== undefined && typeof description !== "string")
    issues.push({ path: [...path, "description"], issue: `${where}: \`description\` must be text` })
  if (optional !== undefined && typeof optional !== "boolean")
    issues.push({
      path: [...path, "optional"],
      issue: `${where}: \`optional\` must be true or false`,
    })
  if (!Array.isArray(anyOf) || anyOf.length < 2) {
    issues.push({
      path: [...path, "anyOf"],
      issue: `${where}: \`anyOf\` must be a list of two or more tools, any one of which will do`,
    })
    return undefined
  }
  const listOptional = optional === true
  const tools = anyOf.flatMap((alternative: unknown, index): Tool[] => {
    const at = [...path, "anyOf", index]
    const alternativeWhere = `${where}'s \`anyOf\` item ${index + 1}`
    if (isRecord(alternative) && Object.hasOwn(alternative, "anyOf")) {
      issues.push({
        path: at,
        issue: `${alternativeWhere} is an \`anyOf\` list. They can't be nested`,
      })
      return []
    }
    const tool = readTool(alternative, at, alternativeWhere, listOptional, issues)
    return tool === undefined ? [] : [tool]
  })
  if (issues.length > before) return undefined
  return {
    _tag: "AnyOf",
    tools,
    ...(typeof description === "string" ? { description } : {}),
    optional: listOptional,
  }
}

/**
 * A tool at `path`, named in issues as `where` until its name is read. One
 * in an `anyOf` list gets the list's `listOptional`, and can't say whether
 * it is optional itself.
 */
function readTool(
  entry: unknown,
  path: ReadonlyArray<string | number>,
  where: string,
  listOptional: boolean | undefined,
  issues: Issue[],
): Tool | undefined {
  const fields: unknown = typeof entry === "string" ? { name: entry } : entry
  if (!isRecord(fields)) {
    issues.push({ path, issue: `${where} must be a name, or a map with a \`name\`` })
    return undefined
  }
  const { name } = fields
  if (typeof name !== "string" || name === "") {
    issues.push({ path, issue: `${where} needs a \`name\`: the command to look for on PATH` })
    return undefined
  }
  const before = issues.length
  if (!TOOL_NAME.test(name))
    issues.push({
      path: typeof entry === "string" ? path : [...path, "name"],
      issue: `"${said(name)}" isn't a command name. Use the name you'd type to run it, such as "tofu", not a path`,
    })
  for (const key of Object.keys(fields))
    if (!TOOL_KEYS.includes(key))
      issues.push({
        path: [...path, key],
        issue: `"${said(name)}" has an unknown key "${said(key)}". A tool can have ${TOOL_KEYS.join(", ")}`,
      })
  const { description, version, versionArgs, install, optional } = fields
  for (const [key, value] of Object.entries({ description, install }))
    if (value !== undefined && typeof value !== "string")
      issues.push({ path: [...path, key], issue: `"${said(name)}": \`${key}\` must be text` })
  if (optional !== undefined && listOptional !== undefined)
    issues.push({
      path: [...path, "optional"],
      issue: `"${said(name)}": set \`optional\` on its \`anyOf\` list, which is optional or required as a whole`,
    })
  else if (optional !== undefined && typeof optional !== "boolean")
    issues.push({
      path: [...path, "optional"],
      issue: `"${said(name)}": \`optional\` must be true or false`,
    })
  const constraintRead = readVersion(name, version, [...path, "version"], issues)
  const args = readVersionArgs(name, versionArgs, [...path, "versionArgs"], issues)
  if (issues.length > before) return undefined
  return {
    name,
    ...(typeof description === "string" ? { description } : {}),
    ...(typeof version === "string" ? { version } : {}),
    ...(args !== undefined
      ? { versionArgs: args }
      : constraintRead
        ? { versionArgs: DEFAULT_VERSION_ARGS }
        : {}),
    ...(typeof install === "string" ? { install } : {}),
    optional: listOptional ?? optional === true,
  }
}

/** Whether the tool has a version constraint that reads, noting the problem with one that doesn't. */
function readVersion(
  name: string,
  version: unknown,
  path: ReadonlyArray<string | number>,
  issues: Issue[],
): boolean {
  if (version === undefined) return false
  // An unquoted 1.10 arrives as the number 1.1, so a number is refused rather than turned back into text.
  if (typeof version === "number") {
    issues.push({
      path,
      issue: `"${said(name)}": quote the version, as in version: ">= 1.6". YAML reads an unquoted 1.10 as the number 1.1`,
    })
    return false
  }
  if (typeof version !== "string") {
    issues.push({ path, issue: `"${said(name)}": \`version\` must be text, such as ">= 1.6"` })
    return false
  }
  const parsed = parseConstraint(version)
  if (!parsed.ok) {
    issues.push({ path, issue: `"${said(name)}": ${parsed.error}` })
    return false
  }
  return true
}

/**
 * The tool's version arguments as a list: a list as written, or a string
 * split at spaces. An argument that reads a value, such as
 * `{{ .inputs.context }}`, is refused: the check runs the arguments as
 * written, so the reference would reach the tool as text, while the block
 * shows it filled. A template that reads nothing, such as docker's
 * `--format "{{ .Client.Version }}"`, is the tool's own, and stays.
 */
function readVersionArgs(
  name: string,
  versionArgs: unknown,
  path: ReadonlyArray<string | number>,
  issues: Issue[],
): ReadonlyArray<string> | undefined {
  if (versionArgs === undefined) return undefined
  const args =
    typeof versionArgs === "string"
      ? versionArgs.split(/\s+/).filter((arg) => arg !== "")
      : Array.isArray(versionArgs) &&
          versionArgs.every((arg: unknown): arg is string => typeof arg === "string")
        ? versionArgs
        : undefined
  if (args === undefined) {
    issues.push({
      path,
      issue: `"${said(name)}": \`versionArgs\` must be a list of arguments, such as [version, --client]`,
    })
    return undefined
  }
  // The view shows the command the check runs before the runbook is trusted, and instruction
  // mode gives it to paste: a character neither shows can't be in it. A line break can: in the
  // command's quotes it is text, so a script such as `-c "..."` stays whole.
  const refused = args.flatMap((arg, at) => {
    const why = unsafeShellWord(arg, { lines: true })
    return why === undefined ? [] : [{ arg, at, why }]
  })[0]
  if (refused !== undefined) {
    issues.push({
      path,
      issue: `"${said(name)}": \`versionArgs\` argument ${refused.at + 1}, "${namedWord(refused.arg, 40)}", can't be shown in the command the block runs and gives to paste: ${refused.why}`,
    })
    return undefined
  }
  if (args.some((arg) => holdsReference(arg))) {
    issues.push({
      path,
      issue: `"${said(name)}": \`versionArgs\` run as written, so a value they read would reach the tool as \`{{ }}\` text. Write the arguments themselves`,
    })
    return undefined
  }
  return args
}

/**
 * Two tools whose outputs would have the same names, or one tool listed
 * twice: a problem at the second. A tool read has a command name
 * (`TOOL_NAME`, ASCII), so a name is quoted as it is.
 */
function outputClashes(requirements: ReadonlyArray<Requirement>, issues: Issue[]): void {
  const nameByKey = new Map<string, string>()
  for (const tool of requirements.flatMap(toolsOf)) {
    const key = toolOutputKey(tool.name)
    const other = nameByKey.get(key)
    if (other === tool.name)
      issues.push({ path: ["tools"], issue: `"${tool.name}" is listed twice` })
    else if (other !== undefined)
      issues.push({
        path: ["tools"],
        issue: `"${other}" and "${tool.name}" would publish the same outputs (${key}_path). List only one of them`,
      })
    else nameByKey.set(key, tool.name)
  }
}

/** `tool` as the YAML writes it: in an `anyOf` list, without `optional`, which is its list's. */
function writtenTool(tool: Tool, inAnyOf: boolean): Record<string, unknown> {
  const { optional, ...rest } = tool
  return inAnyOf || !optional ? rest : { ...rest, optional }
}

/** `list` as YAML that reads back to it. */
function writtenToolList(list: ToolList): unknown {
  return {
    tools: list.requirements.map((requirement) =>
      requirement._tag === "Tool"
        ? writtenTool(requirement.tool, false)
        : {
            anyOf: requirement.tools.map((tool) => writtenTool(tool, true)),
            ...(requirement.description === undefined
              ? {}
              : { description: requirement.description }),
            ...(requirement.optional ? { optional: true } : {}),
          },
    ),
  }
}

/**
 * The tool list's YAML, as the parser reads it into the block's `yaml`
 * prop: every problem in it is an issue at its path, and YAML with none
 * decodes to its `ToolList`.
 */
export const ToolListYaml = Schema.Unknown.check(
  Schema.makeFilter((data: unknown) =>
    readToolList(data).issues.map(({ path, issue }) => ({ path: [...path], issue })),
  ),
).pipe(
  Schema.decodeTo(Schema.toType(ToolList), {
    decode: SchemaGetter.transform((data: unknown) => readToolList(data).list),
    encode: SchemaGetter.transform(writtenToolList),
  }),
)
