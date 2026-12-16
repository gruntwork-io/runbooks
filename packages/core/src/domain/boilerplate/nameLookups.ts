import { Result, Schema } from "effect"
import {
  BlockId,
  type NameRead,
  type NameText,
  type RunbookTexts,
} from "@runbooks/blocks-core/contract"
import { type BoilerplateConfig, type BoilerplateDependency, readConfigFile } from "./config.ts"
import {
  dependencyConfig,
  dependencyFolder,
  renderableFolders,
  urlHoldsValue,
} from "./dependencies.ts"
import { boilerplateFileIn, joinedPath } from "./formSpec.ts"

export const MAX_DEPTH = 16

export const MAX_TEMPLATES = 1_000

const OVER_LIMIT = `Runbooks can't check every name this template could write: it would look in more than ${MAX_TEMPLATES.toLocaleString("en-US")} template folders, and a name could read a sensitive value. Name fewer folders a dependency's \`template-url\` could render, or write each \`template-url\` without a value.`

export const ACTION = /\{\{([^{}]*?)\}\}/g

export const LOOKUP = /^(?:\.[A-Za-z_]\w*)+$/

/** boilerplate v0.17.1 skips a folder only for skip_files' name/**, not name, name/* or name/. */
const SKIPPED_FOLDER = /^(?:\.\/)?((?:[\w-]+\/)*[\w-]+)\/\*\*$/

export const codeOf = (code: string): string => code.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "")

export function skippedFolders(list: BoilerplateConfig["skip_files"]): ReadonlyArray<string> {
  return (list ?? []).flatMap((entry) => {
    if (Object.keys(entry).some((key) => key !== "path")) return []
    const folder = entry.path === undefined ? undefined : SKIPPED_FOLDER.exec(entry.path)?.[1]
    return folder === undefined ? [] : [folder]
  })
}

export const readsVarFiles = (dependency: BoilerplateDependency): boolean =>
  (dependency.var_files ?? []).length > 0

export const inheritsValues = (dependency: BoilerplateDependency): boolean =>
  dependency["dont-inherit-variables"] !== true

const toBlockId = Schema.decodeSync(BlockId)

type Stands = Omit<NameRead, "written">

const given = ([root, name, key]: ReadonlyArray<string>): Stands | undefined => {
  if (root === "outputs")
    return name === undefined || key === undefined
      ? undefined
      : { source: { _tag: "Output", block: toBlockId(name), key } }
  const field = root === "inputs" ? name : root
  return field === undefined || field === "__each__"
    ? undefined
    : { source: { _tag: "Input", name: field } }
}

const standsFor = (names: ReadonlyArray<string>, each: Stands | undefined): Stands | undefined =>
  names[0] === "__each__" ? each : given(names)

const eachOf = (
  dependency: BoilerplateDependency,
  outer: Stands | undefined,
): Stands | undefined => {
  if (dependency.for_each !== undefined && dependency.for_each !== null) return undefined
  const reference = dependency.for_each_reference
  if (reference === undefined) return outer
  const stands = standsFor([reference], outer)
  return stands && { ...stands, from: reference }
}

function readsIn(text: string, each: Stands | undefined): ReadonlyArray<NameRead> {
  return Array.from(text.matchAll(ACTION), ([, code = ""]) => codeOf(code)).flatMap((written) => {
    const stands = LOOKUP.test(written) ? standsFor(written.slice(1).split("."), each) : undefined
    return stands === undefined ? [] : [{ written, ...stands }]
  })
}

interface Visit {
  readonly folder: string
  readonly depth: number
  readonly each: Stands | undefined
  readonly through?: string
}

function configIn(texts: RunbookTexts, { folder, depth }: Visit) {
  const found = depth === 0 ? boilerplateFileIn(texts, folder) : dependencyConfig(folder, texts)
  if (found === undefined) return undefined
  const read = readConfigFile(found.text, depth === 0 ? "template" : "dependency")
  return Result.isFailure(read) ? undefined : { file: found.file, config: read.success }
}

export function nameLookups(
  template: string,
  texts: RunbookTexts,
): Result.Result<ReadonlyArray<NameText>, string> {
  const names: NameText[] = []
  const top = joinedPath(template, ".")
  const visits: Visit[] = []
  const seen = new Set<string>()
  const visit = (next: Visit): void => {
    const key = JSON.stringify([next.folder, next.each ?? null])
    if (seen.has(key)) return
    seen.add(key)
    visits.push(next)
  }
  let renderable: ReadonlyArray<string> | undefined
  const picked = () => (renderable = renderable ?? renderableFolders(top, texts))
  let walked = 0
  visit({ folder: top, depth: 0, each: undefined })
  for (let at = 0; at < visits.length; at++) {
    const here = visits[at]!
    const { folder, depth, each, through } = here
    // boilerplateWrites.ts refuses a template this deep when it renders, so no name goes unjudged.
    if (depth > MAX_DEPTH) break
    const read = configIn(texts, here)
    if (read === undefined) continue
    if (++walked > MAX_TEMPLATES) return Result.fail(OVER_LIMIT)
    const { file, config } = read
    const along = through === undefined ? {} : { through }
    const skipped = skippedFolders(config.skip_files)
    const prefix = folder === "." ? "" : `${folder}/`
    for (const path of texts.keys()) {
      const text = path.slice(prefix.length)
      if (!path.startsWith(prefix) || !text.includes("{{")) continue
      if (skipped.some((skip) => text.startsWith(`${skip}/`))) continue
      const reads = readsIn(text, each)
      if (reads.length > 0) names.push({ text, where: folder, ...along, reads })
    }
    for (const dependency of config.dependencies ?? []) {
      const own = eachOf(dependency, each)
      const output = dependency["output-folder"]
      const reads = readsIn(output, own)
      if (reads.length > 0) names.push({ text: output, where: file, ...along, reads })
      if (!inheritsValues(dependency) || readsVarFiles(dependency)) continue
      const url = dependency["template-url"]
      const inside = dependencyFolder(url, folder)
      if (inside !== undefined) visit({ folder: inside, depth: depth + 1, each: own, ...along })
      else if (urlHoldsValue(url))
        for (const candidate of picked())
          visit({ folder: candidate, depth: depth + 1, each: own, through: url })
    }
  }
  return Result.succeed(names)
}
