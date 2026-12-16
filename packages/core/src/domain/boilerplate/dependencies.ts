import { Result, Schema } from "effect"
import { RunbookPath, type RunbookTexts } from "@runbooks/blocks-core/contract"
import { readYamlData } from "../../document/yamlData.ts"
import { readDependencies } from "./config.ts"
import { boilerplateFileIn, joinedPath } from "./formSpec.ts"

const toPath = Schema.decodeSync(RunbookPath)

const TEMPLATE_FOLDER = /^\{\{\s*templateFolder\s*\}\}(?=\/|$)/

/** A folder name go-getter reads as local: `.`, `..`, or a name with no `.` or `:`; platform-node's boilerplateWrites.ts holds a copy of this regex. */
const LOCAL_PART = /^(?:\.\.?|[^.:]*)$/

function templateUrls(config: string): ReadonlyArray<string> {
  const read = readYamlData(config)
  if (Result.isFailure(read)) return []
  const dependencies = readDependencies(read.success)
  if (Result.isFailure(dependencies)) return []
  return (dependencies.success.dependencies ?? []).flatMap((entry) => {
    const url = entry["template-url"]
    return typeof url === "string" ? [url] : []
  })
}

export function dependencyFolder(url: string, from: string): string | undefined {
  const relative = url.replace(TEMPLATE_FOLDER, ".")
  if (relative.includes("{{") || relative.startsWith("/")) return undefined
  if (!relative.split("/").every((part) => LOCAL_PART.test(part))) return undefined
  return joinedPath(from, relative)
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
    for (const url of templateUrls(config.text)) {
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

export function dependencyConfigs(
  template: string,
  texts: RunbookTexts,
): ReadonlyArray<{ readonly file: string; readonly text: string }> {
  return reachedFolders(template, texts)
    .visited.slice(1)
    .flatMap((folder) => {
      const file = joinedPath(folder, "boilerplate.yml")
      const text = texts.get(file)
      return text === undefined ? [] : [{ file, text }]
    })
}
