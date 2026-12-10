/**
 * The folders in the runbook's folder a template's dependencies render
 * from, as the `<Template>` block names them for the engine to read
 * (`runbookFilesFrom`). The boilerplate CLI renders a dependency from its
 * `template-url`, joined to the folder of the config that names it, so a
 * template may share a folder with another beside it, as
 * testdata/sample-runbooks/lambda's `../lambda-src/python` does.
 */
import { Result, Schema } from "effect"
import { RunbookPath, type RunbookTexts } from "@runbooks/blocks-core/contract"
import { readYamlData } from "../../document/yamlData.ts"
import { readDependencies } from "./config.ts"
import { boilerplateFileIn, joinedPath } from "./formSpec.ts"

const toPath = Schema.decodeSync(RunbookPath)

/** `{{ templateFolder }}` at the start of a template-url: the config's own folder. */
const TEMPLATE_FOLDER = /^\{\{\s*templateFolder\s*\}\}(?=\/|$)/

/**
 * A folder name the CLI reads as local (go-getter detects none of its
 * remote forms in it): `.`, `..`, or a name with no `.` or `:`. The render
 * check (`boilerplateWrites.ts`) refuses any other before rendering.
 */
const LOCAL_PART = /^(?:\.\.?|[^.:]*)$/

/**
 * Each dependency's `template-url` in a boilerplate config, as written. Only
 * the `dependencies` list is read, and no variable in the config or in an
 * entry: a `type` Boilerplate refuses there, or an entry that is no map,
 * names no fewer folders than the other entries do. The render check reports
 * them, and the engine still reads the files of each dependency.
 */
function templateUrls(config: string): ReadonlyArray<string> {
  const read = readYamlData(config)
  // The form reports a config it can't read: it names nothing.
  if (Result.isFailure(read)) return []
  const dependencies = readDependencies(read.success)
  if (Result.isFailure(dependencies)) return []
  return (dependencies.success.dependencies ?? []).flatMap((entry) => {
    const url = entry["template-url"]
    return typeof url === "string" ? [url] : []
  })
}

/** Whether `inner` is `folder` or in it, both relative to the runbook's folder. */
const isIn = (inner: string, folder: string) =>
  folder === "." || inner === folder || inner.startsWith(`${folder}/`)

/**
 * Each folder the template at `template` renders a dependency from, and
 * each one's own dependencies, that its own folder doesn't hold, relative
 * to the runbook's folder, given the texts read so far. A template-url is
 * named when it is a relative path, or one from `{{ templateFolder }}`,
 * whose folder names the CLI reads as local; one that holds another value,
 * is absolute, or may be fetched names nothing, and the render refuses it.
 * One that leaves the runbook's folder is named, so the engine refuses it,
 * as it does a path a block names there.
 */
export function dependencyFolders(
  template: string,
  texts: RunbookTexts,
): ReadonlyArray<RunbookPath> {
  // Each template whose config is read: the template, then each dependency, inside its folder or not.
  const visited: string[] = [template]
  const named: string[] = []
  for (let at = 0; at < visited.length; at++) {
    const folder = visited[at]!
    const config = boilerplateFileIn(texts, folder)
    if (config === undefined) continue
    for (const url of templateUrls(config.text)) {
      const relative = url.replace(TEMPLATE_FOLDER, ".")
      if (relative.includes("{{") || relative.startsWith("/")) continue
      if (!relative.split("/").every((part) => LOCAL_PART.test(part))) continue
      const dependency = joinedPath(folder, relative)
      if (visited.includes(dependency)) continue
      visited.push(dependency)
      // The template's own folder is read already, and so is a folder in one named.
      if (!isIn(dependency, template) && !named.some((outer) => isIn(dependency, outer)))
        named.push(dependency)
    }
  }
  return named.map((folder) => toPath(folder))
}
