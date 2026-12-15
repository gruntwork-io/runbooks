import { Predicate, Result, Schema } from "effect"
import { RunbookPath, type RunbookTexts } from "@runbooks/blocks-core/contract"
import { readYamlData } from "../../document/yamlData.ts"
import { boilerplateFileIn, joinedPath } from "./formSpec.ts"

const toPath = Schema.decodeSync(RunbookPath)

const TEMPLATE_FOLDER = /^\{\{\s*templateFolder\s*\}\}(?=\/|$)/

/** A folder name go-getter reads as local: `.`, `..`, or a name with no `.` or `:`; platform-node's boilerplateWrites.ts holds a copy of this regex. */
const LOCAL_PART = /^(?:\.\.?|[^.:]*)$/

function templateUrls(config: string): ReadonlyArray<string> {
  const read = readYamlData(config)
  if (Result.isFailure(read)) return []
  const data = read.success
  const dependencies = Predicate.isObject(data) ? data["dependencies"] : undefined
  if (!Array.isArray(dependencies)) return []
  return dependencies.flatMap((entry: unknown) => {
    const url = Predicate.isObject(entry) ? entry["template-url"] : undefined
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

export function dependencyFolders(
  template: string,
  texts: RunbookTexts,
): ReadonlyArray<RunbookPath> {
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
  return named.map((folder) => toPath(folder))
}
