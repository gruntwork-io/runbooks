import { Predicate } from "effect"
import { isMap, isNode, isScalar, isSeq } from "yaml"
import type { Suggests } from "@runbooks/blocks-core/contract"
import { type Field, type Suggest, SUGGEST_PRINCIPAL, suggestOf } from "@runbooks/blocks-core/form"
import { said } from "../domain/boilerplate/said.ts"
import type { Span } from "./configError.ts"
import { parseYaml } from "./yamlData.ts"

const SUGGEST = "x-suggest"
const PARENT = "parent"

/** A form's YAML data without the `parent` of each `x-suggest`, and those texts: they only pick a list, so no block waits for what they read. */
export function splitParents(data: unknown): {
  readonly rest: unknown
  readonly parents: ReadonlyArray<string>
} {
  const parents: string[] = []
  if (!Predicate.isReadonlyObject(data) || !Array.isArray(data["variables"]))
    return { rest: data, parents }
  const variables = data["variables"].map((variable: unknown) => {
    const suggest = Predicate.isReadonlyObject(variable) ? variable[SUGGEST] : undefined
    if (!Predicate.isReadonlyObject(variable) || !Predicate.isReadonlyObject(suggest))
      return variable
    const { [PARENT]: parent, ...others } = suggest
    if (typeof parent !== "string") return variable
    parents.push(parent)
    return { ...variable, [SUGGEST]: others }
  })
  return { rest: { ...data, variables }, parents }
}

const anchored = (node: unknown): boolean => isNode(node) && node.anchor !== undefined

export function parentsIn(config: string): (at: Span) => boolean {
  if (!config.includes(SUGGEST)) return () => false
  const { doc, lines } = parseYaml(config)
  const variables = isMap(doc.contents) ? doc.contents.get("variables", true) : undefined
  const ranges = (isSeq(variables) ? variables.items : []).flatMap(
    (variable): Array<readonly [number, number]> => {
      const suggest = isMap(variable) ? variable.get(SUGGEST, true) : undefined
      const parent = isMap(suggest) ? suggest.get(PARENT, true) : undefined
      return isScalar(parent) &&
        typeof parent.value === "string" &&
        parent.range != null &&
        // Through an anchor, an alias can use this text as a value that has to be waited for.
        ![variables, variable, suggest, parent].some(anchored)
        ? [[parent.range[0], parent.range[1]]]
        : []
    },
  )
  return ({ start: { line, column } }) => {
    const at = (lines.lineStarts[line - 1] ?? 0) + column - 1
    return ranges.some(([from, to]) => from <= at && at < to)
  }
}

function unfitParent(
  parent: Field,
  provider: string,
  above: string,
): { readonly is: string; readonly write: string } | undefined {
  if (parent.type === "list")
    return { is: "is a list", write: "Name a string field or an output that holds one" }
  const suggest = suggestOf(parent)
  if (suggest === undefined) return undefined
  if (suggest.provider !== provider || suggest.list !== above)
    return {
      is: `suggests from "${said(`${suggest.provider}/${suggest.list}`)}"`,
      write: `Name a field that suggests from "${said(`${provider}/${above}`)}"`,
    }
  return suggest.value === "name"
    ? { is: "takes an item's name", write: "Write `value: id` in that field's `x-suggest`" }
    : undefined
}

export function noListOf(
  { list, prefill, provider }: Suggest,
  { lists }: Suggests,
  parent: Field | undefined,
): string | undefined {
  if (list === SUGGEST_PRINCIPAL)
    return prefill !== undefined
      ? undefined
      : "which is who signed in and has no list, so the field has no suggestions. Write `prefill: current` to start a string field with it"
  const above = Object.hasOwn(lists, list) ? lists[list]?.under : undefined
  const unfit =
    parent === undefined || above === undefined ? undefined : unfitParent(parent, provider, above)
  return parent === undefined || unfit === undefined
    ? undefined
    : `with a \`parent\` that reads "${said(parent.name)}", which ${unfit.is}, so the field has no suggestions. A \`parent\` is the id of an item of "${said(`${provider}/${above}`)}". ${unfit.write}`
}
