import { Predicate, Schema, SchemaGetter } from "effect"
import type { OutputDecls } from "@runbooks/blocks-core/contract"
import { holdsReference } from "@runbooks/core/document/valueTemplate"
import { said } from "@runbooks/core/domain/boilerplate/said"
import {
  isSafeShellWord,
  namedWord,
  type SafeShellWord,
  shellWord,
  unsafeShellWord,
} from "@runbooks/core/domain/exec/blockEnv"
import { parseConstraint } from "@runbooks/core/domain/prerequisites/version"

const isVersionArg = (arg: string): arg is SafeShellWord => isSafeShellWord(arg, { lines: true })

export const Tool = Schema.Struct({
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
  versionArgs: Schema.optionalKey(Schema.Array(Schema.String.pipe(Schema.refine(isVersionArg)))),
  install: Schema.optionalKey(Schema.String),
  optional: Schema.Boolean,
}).check(
  Schema.makeFilter((tool) =>
    tool.version !== undefined && tool.versionArgs === undefined
      ? "Expected a tool with a version to have its version arguments."
      : undefined,
  ),
)
export type Tool = typeof Tool.Type

export const Requirement = Schema.Union([
  Schema.TaggedStruct("Tool", { tool: Tool }),
  Schema.TaggedStruct("AnyOf", {
    tools: Schema.Array(Tool).check(Schema.isMinLength(2)),
    description: Schema.optionalKey(Schema.String),
    optional: Schema.Boolean,
  }),
])
export type Requirement = typeof Requirement.Type

export const ToolList = Schema.Struct({
  requirements: Schema.Array(Requirement).check(Schema.isMinLength(1)),
})
export type ToolList = typeof ToolList.Type

export const DEFAULT_VERSION_ARGS: ReadonlyArray<SafeShellWord> = ["--version"].filter(isVersionArg)

const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/

const TOOL_KEYS = ["name", "description", "version", "versionArgs", "install", "optional"]

const ANY_OF_KEYS = ["anyOf", "description", "optional"]

interface Issue {
  readonly path: ReadonlyArray<string | number>
  readonly issue: string
}

interface Read {
  readonly list: ToolList
  readonly issues: ReadonlyArray<Issue>
}

export const toolsOf = (requirement: Requirement): ReadonlyArray<Tool> =>
  requirement._tag === "Tool" ? [requirement.tool] : requirement.tools

export const isOptional = (requirement: Requirement): boolean =>
  requirement._tag === "Tool" ? requirement.tool.optional : requirement.optional

export const allTools = (list: ToolList): ReadonlyArray<Tool> => list.requirements.flatMap(toolsOf)

export type ListText = "description" | "install"

export const textKey = (place: ReadonlyArray<number>, text: ListText): string =>
  [...place, text].join(".")

const toolTexts = (tool: Tool, place: ReadonlyArray<number>): ReadonlyArray<[string, string]> => [
  ...(tool.description === undefined
    ? []
    : [[textKey(place, "description"), tool.description] as [string, string]]),
  ...(tool.install === undefined
    ? []
    : [[textKey(place, "install"), tool.install] as [string, string]]),
]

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

export function toolOutputKey(name: string): string {
  const key = name.replace(/[^A-Za-z0-9_]/g, "_")
  return /^\d/.test(key) ? `_${key}` : key
}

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

export function versionCommand(tool: Tool): string | undefined {
  return tool.versionArgs === undefined
    ? undefined
    : [tool.name, ...tool.versionArgs.map(shellWord)].join(" ")
}

export function writtenVersion(constraint: string): string {
  return constraint.replace(/~>\s*v?(\d+(?:\.\d+)*)/g, (_, version: string) => {
    const upper = version.split(".").slice(0, -1).map(Number)
    const last = upper.pop()
    if (last === undefined) return `>= ${version}`
    const bound = [...upper, last + 1]
    return `>= ${version}, < ${bound.length === 1 ? `${bound[0]}.0` : bound.join(".")}`
  })
}

export function checkCommands(list: ToolList): string {
  return list.requirements
    .map((requirement) =>
      toolsOf(requirement)
        .map((tool) => versionCommand(tool) ?? `command -v ${tool.name}`)
        .join(" || "),
    )
    .join("\n")
}

function readToolList(data: unknown): Read {
  const issues: Issue[] = []
  const requirements: Requirement[] = []
  if (!Predicate.isReadonlyObject(data) || !Object.hasOwn(data, "tools")) {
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

function readRequirement(
  entry: unknown,
  path: ReadonlyArray<string | number>,
  where: string,
  issues: Issue[],
): Requirement | undefined {
  if (!Predicate.isReadonlyObject(entry) || !Object.hasOwn(entry, "anyOf")) {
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
    if (Predicate.isReadonlyObject(alternative) && Object.hasOwn(alternative, "anyOf")) {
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

function readTool(
  entry: unknown,
  path: ReadonlyArray<string | number>,
  where: string,
  listOptional: boolean | undefined,
  issues: Issue[],
): Tool | undefined {
  const fields: unknown = typeof entry === "string" ? { name: entry } : entry
  if (!Predicate.isReadonlyObject(fields)) {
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

function readVersion(
  name: string,
  version: unknown,
  path: ReadonlyArray<string | number>,
  issues: Issue[],
): boolean {
  if (version === undefined) return false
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

function readVersionArgs(
  name: string,
  versionArgs: unknown,
  path: ReadonlyArray<string | number>,
  issues: Issue[],
): ReadonlyArray<SafeShellWord> | undefined {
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
  return args.filter(isVersionArg)
}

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

function writtenTool(tool: Tool, inAnyOf: boolean): Record<string, unknown> {
  const { optional, ...rest } = tool
  return inAnyOf || !optional ? rest : { ...rest, optional }
}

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
