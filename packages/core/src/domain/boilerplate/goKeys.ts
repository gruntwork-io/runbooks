import { type Document, isCollection, isMap, isScalar, isSeq, type YAMLMap } from "yaml"
import { actionSpans } from "../../document/valueTemplate.ts"
import type { YamlDataProblem } from "../../document/yamlData.ts"
import { said, saidInCode } from "./said.ts"

interface Place {
  readonly of?: string
  /** Unset in a map whose keys are settings. */
  readonly setting?: string | undefined
  readonly within?: boolean
}

const OWNERS: Readonly<Record<string, string>> = {
  variables: "the field",
  dependencies: "the dependency",
}

const isOneAction = (written: string): boolean => {
  const [first] = actionSpans(written)
  return first?._tag === "Action" && first.start === 0 && first.end === written.length
}

const unquotedAction = (written: string, { of = "", setting, within }: Place): string => {
  const text = saidInCode(written)
  const key = setting === undefined ? undefined : saidInCode(setting)
  const where = key === undefined ? "It holds" : `The \`${key}\`${of} ${within ? "holds" : "is"}`
  const quoted = /["\\]/.test(written) ? `'${written.replaceAll("'", "''")}'` : `"${written}"`
  const prefix = !within && key !== undefined && key === setting ? `${key}: ` : ""
  const copied = text === written ? `, as \`${prefix}${quoted}\`` : ""
  return `${where} \`${text}\` with no quotes, which YAML reads as a map: write it in quotes${copied}.`
}

const ownerOf = (entry: unknown, kind: string): string | undefined => {
  if (!isMap(entry)) return undefined
  const name = entry.get("name")
  return typeof name === "string" ? ` of ${kind} "${said(name)}"` : undefined
}

/** Each list or map used as a key, which go-yaml refuses, once for each place in the text: a copy of an alias keeps the place it was written at. */
export function collectionKeys(doc: Document, text: string): ReadonlyArray<YamlDataProblem> {
  const found = new Map<number, string>()
  let seen = 0
  const report = (offset: number, message: string) => {
    seen++
    if (!found.has(offset)) found.set(offset, message)
  }

  const walk = (node: unknown, place: Place): void => {
    if (isSeq(node)) for (const item of node.items) walk(item, { ...place, within: true })
    if (isMap(node)) walkMap(node, place)
  }

  const walkMap = (map: YAMLMap, place: Place): void => {
    const [start = 0, end = 0] = map.range ?? []
    const written = text.slice(start, end)
    if (map.items.some(({ key }) => isCollection(key)) && isOneAction(written))
      return report(start, unquotedAction(written, place))
    for (const { key, value } of map.items) {
      // Boilerplate drops an entry of the file's own map whose key is `~` or `null` unread.
      if (map === doc.contents && isScalar(key) && key.value === null && key.source) continue
      if (isCollection(key)) {
        const before = seen
        walk(key, { ...place, within: true })
        if (seen === before)
          report(
            key.range?.[0] ?? start,
            "A list or a map is used as a key, which Boilerplate refuses: write the key as text.",
          )
      }
      const name = isScalar(key) ? String(key.value) : undefined
      // In a variable or a dependency the setting stays the one its own map names.
      const setting =
        place.of !== undefined && place.setting !== undefined
          ? place.setting
          : (name ?? place.setting)
      const next = { ...place, setting, within: setting === place.setting }
      const owner =
        place.setting === undefined && Object.hasOwn(OWNERS, name ?? "")
          ? OWNERS[name ?? ""]
          : undefined
      if (owner === undefined || !isSeq(value)) walk(value, next)
      else
        for (const item of value.items) {
          const of = ownerOf(item, owner)
          walk(item, of === undefined ? { ...next, within: true } : { of })
        }
    }
  }

  walk(doc.contents, {})
  return Array.from(found, ([offset, message]) => ({ offset, message }))
}
