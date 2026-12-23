import { Result, Schema } from "effect"
import {
  BlockId,
  type NameRead,
  type NameText,
  type RunbookTexts,
} from "@runbooks/blocks-core/contract"
import {
  actionSpans,
  type ActionSpan,
  holdsAction,
  type UnclosedAction,
} from "../../document/valueTemplate.ts"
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

/** The visits an empty for_each_reference list adds are counted apart, so they don't use up MAX_TEMPLATES. */
const MAX_FALLBACKS = 10 * MAX_TEMPLATES

const OVER_LIMIT = `Runbooks can't check every name this template could write: it would look in more than ${MAX_TEMPLATES.toLocaleString("en-US")} template folders, and a name could read a sensitive value. Name fewer folders a dependency's \`template-url\` could render, or write each \`template-url\` without a value.`

export const LOOKUP = /^(?:\.[A-Za-z_]\w*)+$/

/** boilerplate v0.17.1 skips a folder only for skip_files' name/**, not name, name/* or name/. */
const SKIPPED_FOLDER = /^(?:\.\/)?((?:[\w-]+\/)*[\w-]+)\/\*\*$/

const codeIn = (text: string, span: ActionSpan | UnclosedAction): string | undefined =>
  span._tag === "Unclosed" || span.trimBefore || span.trimAfter
    ? undefined
    : text.slice(span.codeStart, span.codeEnd).replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "")

/** Undefined where an action has a trim marker, which drops the white space beside it: `.. {{- .Name }}` can render as `..`. */
export function filledName(
  text: string,
  fills: (code: string) => string | undefined,
): string | undefined {
  let filled = ""
  let at = 0
  for (const span of actionSpans(text)) {
    const code = codeIn(text, span)
    const value = code === undefined ? undefined : fills(code)
    if (span._tag === "Unclosed" || value === undefined) return undefined
    filled += text.slice(at, span.start) + value
    at = span.end
  }
  filled += text.slice(at)
  return holdsAction(filled) ? undefined : filled
}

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

export interface ItemRead extends NameRead {
  /** The lists, as each `for_each_reference` writes them, that must be empty for the lookup to read this. */
  readonly whenEmpty?: ReadonlyArray<string>
}

type Stands = Omit<ItemRead, "written">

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

/** What `{{ .__each__ }}` may read in a dependency. boilerplate v0.17.1 renders one whose for_each_reference list is empty once, with the item of the dependency around it, so both are listed, the referred list's first. */
const eachOf = (
  dependency: BoilerplateDependency,
  outer: Stands | undefined,
): ReadonlyArray<Stands | undefined> => {
  const reference = dependency.for_each_reference ?? ""
  if (reference === "") return [(dependency.for_each ?? []).length > 0 ? undefined : outer]
  const stands = standsFor([reference], outer)
  const referred = stands && { ...stands, from: reference }
  if (outer === undefined) return [referred]
  const whenEmpty = [...new Set([...(outer.whenEmpty ?? []), reference])]
  return [referred, { ...outer, whenEmpty }]
}

function readsIn(text: string, eaches: ReadonlyArray<Stands | undefined>): ReadonlyArray<ItemRead> {
  return Array.from(actionSpans(text), (span) => codeIn(text, span) ?? "").flatMap((written) => {
    if (!LOOKUP.test(written)) return []
    const names = written.slice(1).split(".")
    const stood = names[0] === "__each__" ? eaches : [given(names)]
    return stood.flatMap((stands) => (stands === undefined ? [] : [{ written, ...stands }]))
  })
}

interface Visit {
  readonly folder: string
  readonly depth: number
  readonly each: Stands | undefined
  readonly through?: string
  readonly fallback: boolean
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
  const seen = new Map<string, number>()
  const emptied = ({ each }: Visit) => each?.whenEmpty?.length ?? 0
  const visit = (next: Visit): void => {
    const each = next.each && { source: next.each.source, from: next.each.from }
    const key = JSON.stringify([next.folder, each ?? null])
    const known = seen.get(key)
    if (known === undefined) {
      seen.set(key, visits.push(next) - 1)
    } else if (emptied(next) < emptied(visits[known]!)) {
      visits[known] = { ...visits[known]!, each: next.each }
    }
  }
  let renderable: ReadonlyArray<string> | undefined
  const picked = () => (renderable = renderable ?? renderableFolders(top, texts))
  let walked = 0
  let fallbacks = 0
  visit({ folder: top, depth: 0, each: undefined, fallback: false })
  for (let at = 0; at < visits.length; at++) {
    const here = visits[at]!
    const { folder, depth, each, through } = here
    // boilerplateWrites.ts refuses a template this deep when it renders, so no name goes unjudged.
    if (depth > MAX_DEPTH) break
    const read = configIn(texts, here)
    if (read === undefined) continue
    if (here.fallback ? ++fallbacks > MAX_FALLBACKS : ++walked > MAX_TEMPLATES)
      return Result.fail(OVER_LIMIT)
    const { file, config } = read
    const along = through === undefined ? {} : { through }
    const skipped = skippedFolders(config.skip_files)
    const prefix = folder === "." ? "" : `${folder}/`
    for (const path of texts.keys()) {
      const text = path.slice(prefix.length)
      if (!path.startsWith(prefix) || !holdsAction(text)) continue
      if (skipped.some((skip) => text.startsWith(`${skip}/`))) continue
      const reads = readsIn(text, [each])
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
      const folders = inside !== undefined ? [inside] : urlHoldsValue(url) ? picked() : []
      const from = inside !== undefined ? along : { through: url }
      for (const [choice, item] of own.entries())
        for (const child of folders)
          visit({
            folder: child,
            depth: depth + 1,
            each: item,
            ...from,
            fallback: here.fallback || choice > 0,
          })
    }
  }
  return Result.succeed(names)
}
