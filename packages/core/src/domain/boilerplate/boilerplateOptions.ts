import { Result } from "effect"
import YAML from "yaml"

import { parseConfigText, readBoilerplateConfig } from "./config.ts"
import { parseOptionsReference } from "./options.ts"

export function boilerplateOptionsConfig(yamlContent: string): string | undefined {
  const parsed = parseConfigText(yamlContent)
  if (Result.isFailure(parsed)) return undefined
  const { doc, data } = parsed.success
  const config = readBoilerplateConfig(data)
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
  return changed ? doc.toString() : undefined
}
