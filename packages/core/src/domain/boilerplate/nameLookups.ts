import { Predicate, Result, Schema } from "effect"
import {
  BlockId,
  type NameRead,
  type NameText,
  type RunbookTexts,
} from "@runbooks/blocks-core/contract"
import { readYamlData } from "../../document/yamlData.ts"
import { dependencyFolder } from "./dependencies.ts"
import { boilerplateFileIn, joinedPath } from "./formSpec.ts"

export const MAX_DEPTH = 16

export const MAX_TEMPLATES = 1_000

export const ACTION = /\{\{([^{}]*?)\}\}/g

export const LOOKUP = /^(?:\.[A-Za-z_]\w*)+$/

/** boilerplate v0.17.1 skips a folder only for skip_files' name/**, not name, name/* or name/. */
const SKIPPED_FOLDER = /^(?:\.\/)?((?:[\w-]+\/)*[\w-]+)\/\*\*$/

export const codeOf = (code: string): string => code.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "")

export function skippedFolders(list: unknown): ReadonlyArray<string> {
  if (!Array.isArray(list)) return []
  return (list as ReadonlyArray<unknown>).flatMap((entry) => {
    if (!Predicate.isObject(entry) || Object.keys(entry).some((key) => key !== "path")) return []
    const folder =
      typeof entry["path"] === "string" ? SKIPPED_FOLDER.exec(entry["path"])?.[1] : undefined
    return folder === undefined ? [] : [folder]
  })
}

const toBlockId = Schema.decodeSync(BlockId)

type Stands = Omit<NameRead, "written">

type Lookup = (names: ReadonlyArray<string>) => Stands | undefined

const given: Lookup = ([root, name, key]) => {
  if (root === "outputs")
    return name === undefined || key === undefined
      ? undefined
      : { source: { _tag: "Output", block: toBlockId(name), key } }
  const field = root === "inputs" ? name : root
  return field === undefined || field === "__each__"
    ? undefined
    : { source: { _tag: "Input", name: field } }
}

const itemOf = (
  dependency: Readonly<Record<string, unknown>>,
  outer: Lookup,
): Lookup | undefined => {
  const reference = dependency["for_each_reference"]
  if (dependency["for_each"] !== undefined) return () => undefined
  if (typeof reference !== "string") return undefined
  const stands = outer([reference])
  return () => stands && { ...stands, from: reference }
}

const withItem =
  (outer: Lookup, item: Lookup | undefined): Lookup =>
  (names) =>
    names[0] === "__each__" && item !== undefined ? item(names) : outer(names)

const inheriting = (dependency: Readonly<Record<string, unknown>>, outer: Lookup): Lookup => {
  const varFiles = dependency["var_files"]
  const readsVarFiles = !(
    varFiles === undefined ||
    varFiles === null ||
    (Array.isArray(varFiles) && varFiles.length === 0)
  )
  return dependency["dont-inherit-variables"] === true || readsVarFiles
    ? () => undefined
    : withItem(outer, itemOf(dependency, outer))
}

function readsIn(text: string, lookup: Lookup): ReadonlyArray<NameRead> {
  return Array.from(text.matchAll(ACTION), ([, code = ""]) => codeOf(code)).flatMap((written) => {
    const stands = LOOKUP.test(written) ? lookup(written.slice(1).split(".")) : undefined
    return stands === undefined ? [] : [{ written, ...stands }]
  })
}

export function nameLookups(template: string, texts: RunbookTexts): ReadonlyArray<NameText> {
  const names: NameText[] = []
  let scopes = 0
  const walk = (folder: string, lookup: Lookup, depth: number): void => {
    const config = boilerplateFileIn(texts, folder)
    if (config === undefined || depth > MAX_DEPTH || ++scopes > MAX_TEMPLATES) return
    const parsed = readYamlData(config.text)
    const fields =
      Result.isSuccess(parsed) && Predicate.isObject(parsed.success) ? parsed.success : {}
    const skipped = skippedFolders(fields["skip_files"])
    const prefix = folder === "." ? "" : `${folder}/`
    for (const file of texts.keys()) {
      const text = file.slice(prefix.length)
      if (!file.startsWith(prefix) || !text.includes("{{")) continue
      if (skipped.some((skip) => text.startsWith(`${skip}/`))) continue
      const reads = readsIn(text, lookup)
      if (reads.length > 0) names.push({ text, where: folder, reads })
    }
    const dependencies = fields["dependencies"]
    for (const entry of Array.isArray(dependencies)
      ? (dependencies as ReadonlyArray<unknown>)
      : []) {
      if (!Predicate.isObject(entry)) continue
      const output = entry["output-folder"]
      if (typeof output === "string") {
        const reads = readsIn(output, withItem(lookup, itemOf(entry, lookup)))
        if (reads.length > 0) names.push({ text: output, where: config.file, reads })
      }
      const url = entry["template-url"]
      const inside = typeof url === "string" ? dependencyFolder(url, folder) : undefined
      if (inside !== undefined) walk(inside, inheriting(entry, lookup), depth + 1)
    }
  }
  walk(joinedPath(template, "."), given, 0)
  return names
}
