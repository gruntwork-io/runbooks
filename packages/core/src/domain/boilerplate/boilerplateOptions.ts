import YAML from "yaml"

import { parseOptionsReference } from "./options.ts"

export function withBoilerplateOptions(yamlContent: string): YAML.Document | undefined {
  let doc: YAML.Document
  try {
    doc = YAML.parseDocument(yamlContent)
  } catch {
    return undefined
  }
  if (doc.errors.length > 0) return undefined

  const variables = doc.get("variables")
  if (!YAML.isSeq(variables)) return undefined

  let changed = false
  for (const variable of variables.items) {
    if (!YAML.isMap(variable)) continue
    const type = variable.get("type")
    if (typeof type !== "string" || type.toLowerCase() !== "enum") continue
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

export function boilerplateOptionsConfig(yamlContent: string): string | undefined {
  return withBoilerplateOptions(yamlContent)?.toString()
}
