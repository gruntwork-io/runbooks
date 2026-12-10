/**
 * A boilerplate.yml's `options` as the Boilerplate CLI takes them: it must
 * be a list of strings, and an enum's value must be one of them. Runbooks
 * also takes an enum's `options` as `{ value, label }` entries, or as a
 * block output that holds the list (options.ts). The form has already
 * checked the value against those options, so labelled options become
 * their values, and an enum whose options come from an output becomes a
 * `string`. A list's `x-options` needs nothing, since Boilerplate ignores
 * x-extensions. No Node import: a block's code loads this.
 */
import { Result } from "effect"
import YAML from "yaml"

import { yamlData } from "../../document/yamlData.ts"
import { readBoilerplateConfig } from "./config.ts"
import { parseOptionsReference } from "./options.ts"

/**
 * `yamlContent` as a document whose `options` Boilerplate accepts, or
 * undefined when it already does. Anything Boilerplate would reject anyway
 * is left for it to report.
 */
export function withBoilerplateOptions(yamlContent: string): YAML.Document | undefined {
  let doc: YAML.Document
  try {
    doc = YAML.parseDocument(yamlContent)
  } catch {
    return undefined
  }
  if (doc.errors.length > 0) return undefined
  const data = yamlData(doc)
  if (Result.isFailure(data)) return undefined
  const config = readBoilerplateConfig(data.success)
  if (Result.isFailure(config)) return undefined

  const variables = doc.get("variables")
  if (!YAML.isSeq(variables)) return undefined

  let changed = false
  for (const [index, { type }] of (config.success.variables ?? []).entries()) {
    const variable = variables.items[index]
    if (type !== "enum" || !YAML.isMap(variable)) continue
    const options = variable.get("options")
    if (typeof options === "string" && parseOptionsReference(options)) {
      variable.set("type", "string")
      variable.delete("options")
      changed = true
    } else if (YAML.isSeq(options) && options.items.some(YAML.isMap)) {
      options.items = options.items.map((item) =>
        YAML.isMap(item) && typeof item.get("value") === "string"
          ? doc.createNode(item.get("value"))
          : item,
      )
      changed = true
    }
  }
  return changed ? doc : undefined
}

/**
 * `yamlContent` rewritten so Boilerplate accepts its `options`, or undefined
 * when it already does, for a copy of the whole template folder, as
 * `<Template>` renders: each path it names stays as written.
 */
export function boilerplateOptionsConfig(yamlContent: string): string | undefined {
  return withBoilerplateOptions(yamlContent)?.toString()
}
