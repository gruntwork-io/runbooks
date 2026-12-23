import { Result, Schema } from "effect"
import { RunbookPath, type RunbookTexts, type SourceFolder } from "@runbooks/blocks-core/contract"
import { parseConfigText, readDependencies } from "./config.ts"
import { boilerplateFileIn, joinedPath } from "./formSpec.ts"
import { said } from "./said.ts"

const toPath = Schema.decodeSync(RunbookPath)

const TEMPLATE_FOLDER = /^\{\{\s*templateFolder\s*\}\}(?=\/|$)/

/** A folder name go-getter v1.8.10 (boilerplate v0.17.1) reads as local: `.`, `..`, or a name with no `.` or `:`. */
export const LOCAL_PART = /^(?:\.\.?|[^.:]*)$/

const CONFIG = "boilerplate.yml"

function templateUrls(config: string): ReadonlyArray<{
  readonly url: string
  readonly name: string | undefined
  readonly line: number
  readonly column: number
}> {
  const parsed = parseConfigText(config)
  if (Result.isFailure(parsed)) return []
  const { data, at } = parsed.success
  const dependencies = readDependencies(data)
  if (Result.isFailure(dependencies)) return []
  return (dependencies.success.dependencies ?? []).flatMap((entry, index) => {
    const { name, "template-url": url } = entry
    if (typeof url !== "string") return []
    const named = typeof name === "string" ? name : undefined
    return [{ url, name: named, ...at(["dependencies", index, "template-url"]) }]
  })
}

const relativeOf = (url: string): string => url.replace(TEMPLATE_FOLDER, ".")

export const urlHoldsValue = (url: string): boolean => relativeOf(url).includes("{{")

export function dependencyFolder(url: string, from: string): string | undefined {
  const relative = relativeOf(url)
  if (urlHoldsValue(url) || relative.startsWith("/")) return undefined
  if (!relative.split("/").every((part) => LOCAL_PART.test(part))) return undefined
  return joinedPath(from, relative)
}

const OUTPUT_FOLDER = /^\{\{\s*outputFolder\s*\}\}/

const HOLDS_BRACES = /\{\{|\}\}/

/** What an address is when no value in it could put it in the runbook's folder. A part that holds a value is never judged: `.{{ .V }}` is `..` when the value is `.`. */
export function elsewhereOf(url: string): SourceFolder["elsewhere"] {
  if (OUTPUT_FOLDER.test(url)) return { is: "which is in the output folder" }
  const relative = relativeOf(url)
  if (relative.startsWith("/")) return { is: "an absolute path" }
  if (relative.split("/").every((part) => HOLDS_BRACES.test(part) || LOCAL_PART.test(part)))
    return undefined
  return {
    is: 'which Boilerplate may fetch from the web, since a name in it holds a "." or a ":"',
    where: ', where no folder\'s name holds a "." or a ":"',
  }
}

const isIn = (inner: string, folder: string) =>
  folder === "." || inner === folder || inner.startsWith(`${folder}/`)

function reachedFolders(
  template: string,
  texts: RunbookTexts,
): { readonly visited: ReadonlyArray<string>; readonly named: ReadonlyArray<string> } {
  const visited: string[] = [template]
  const named: string[] = []
  for (let at = 0; at < visited.length; at++) {
    const folder = visited[at]!
    const config = boilerplateFileIn(texts, folder)
    if (config === undefined) continue
    for (const { url } of templateUrls(config.text)) {
      const dependency = dependencyFolder(url, folder)
      if (dependency === undefined || visited.includes(dependency)) continue
      visited.push(dependency)
      if (!isIn(dependency, template) && !named.some((outer) => isIn(dependency, outer)))
        named.push(dependency)
    }
  }
  return { visited, named }
}

export function dependencyFolders(
  template: string,
  texts: RunbookTexts,
): ReadonlyArray<RunbookPath> {
  return reachedFolders(template, texts).named.map((folder) => toPath(folder))
}

export function dependencySources(
  template: string,
  texts: RunbookTexts,
): ReadonlyArray<SourceFolder> {
  return reachedFolders(template, texts).visited.flatMap((folder) => {
    const config = boilerplateFileIn(texts, folder)
    if (config === undefined) return []
    return templateUrls(config.text).map(({ url, name, line, column }) => ({
      folder: url,
      elsewhere: elsewhereOf(url),
      of: name === undefined ? "A dependency" : `The dependency "${said(name)}"`,
      instead: "set `template-url` to its path from this file's folder, such as ../shared",
      file: config.file,
      line,
      column,
    }))
  })
}

export function dependencyConfig(
  folder: string,
  texts: RunbookTexts,
): { readonly file: string; readonly text: string } | undefined {
  const file = joinedPath(folder, CONFIG)
  const text = texts.get(file)
  return text === undefined ? undefined : { file, text }
}

export function dependencyConfigs(
  template: string,
  texts: RunbookTexts,
): ReadonlyArray<{ readonly file: string; readonly text: string }> {
  return reachedFolders(template, texts)
    .visited.slice(1)
    .flatMap((folder) => dependencyConfig(folder, texts) ?? [])
}

export function renderableFolders(template: string, texts: RunbookTexts): ReadonlyArray<string> {
  const roots = [template, ...dependencyFolders(template, texts)]
  return Array.from(texts.keys()).flatMap((file) => {
    if (file !== CONFIG && !file.endsWith(`/${CONFIG}`)) return []
    const folder = file === CONFIG ? "." : file.slice(0, -(CONFIG.length + 1))
    return roots.some((root) => isIn(folder, root)) ? [folder] : []
  })
}
