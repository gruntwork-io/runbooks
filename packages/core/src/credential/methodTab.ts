import { Array as Arr, Option, Schema } from "effect"
import { said } from "../domain/boilerplate/said.ts"
import { isTemplateString } from "../domain/boilerplate/templateString.ts"

const choicesOf = (methods: Readonly<Record<string, string>>, ids = Object.keys(methods)) => {
  const named = ids.map((id) => `"${id}" (${methods[id] ?? id})`)
  return named.length > 1 ? `${named.slice(0, -1).join(", ")} or ${named.at(-1)}` : named.join("")
}

export const methodTab = (methods: Readonly<Record<string, string>>) => {
  const choices = choicesOf(methods)
  return Schema.String.check(
    Schema.makeFilter((tab: string) =>
      isTemplateString(tab) || Object.hasOwn(methods, tab)
        ? undefined
        : `it is ${choices}: the method the block opens on`,
    ),
  ).annotate({
    description: `The tab the block opens on: ${choices}. With \`methods\`, one it lists; without this prop, the first it lists.`,
  })
}

export const methodList = (methods: Readonly<Record<string, string>>) => {
  const choices = choicesOf(methods)
  return Schema.Array(Schema.String)
    .check(
      Schema.makeFilter((listed: ReadonlyArray<string>) => {
        if (listed.length === 0) return `it lists no method: list one or more of ${choices}`
        const unknown = [...new Set(listed.filter((id) => !Object.hasOwn(methods, id)))]
        return unknown.length === 0
          ? undefined
          : `it names ${unknown.map((id) => `"${said(id)}"`).join(", ")}, which the block has no method for: its methods are ${choices}`
      }),
    )
    .annotate({
      description: `The sign-in methods the block offers, in the order its tabs show them: ${choices}. Without it, every one.`,
    })
}

interface NamesMethods {
  readonly methods?: ReadonlyArray<string>
  readonly defaultTab?: string
  readonly detectCredentials?: false | ReadonlyArray<unknown>
}

export const methodsIssues = (
  p: NamesMethods,
  methods: Readonly<Record<string, string>>,
  ties: Readonly<Record<string, string>> = {},
): ReadonlyArray<{ readonly path: ReadonlyArray<string>; readonly issue: string }> => {
  const offered = p.methods
  if (offered === undefined || offered.length === 0) return []
  const listed = choicesOf(methods, [...new Set(offered)])
  const tab = p.defaultTab
  const tied = (Array.isArray(p.detectCredentials) ? p.detectCredentials : []).flatMap((source) => {
    if (typeof source !== "string" || !Object.hasOwn(ties, source)) return []
    const method = ties[source]
    return method === undefined || offered.includes(method) ? [] : [{ source, method }]
  })
  return [
    ...(tab === undefined || isTemplateString(tab) || offered.includes(tab)
      ? []
      : [
          {
            path: ["defaultTab"],
            issue: `it is "${tab}", which methods leaves out: it is ${listed}, or methods names "${tab}" too`,
          },
        ]),
    ...[...new Set(tied.map(({ method }) => method))].map((method) => {
      const sources = [
        ...new Set(tied.flatMap((tie) => (tie.method === method ? [tie.source] : []))),
      ]
      const named = sources.map((source) => `"${source}"`)
      const one = named.length === 1
      return {
        path: ["detectCredentials"],
        issue: `${one ? named[0] : `${named.slice(0, -1).join(", ")} and ${named.at(-1)}`} ${one ? "finds" : "find"} a login for ${methods[method] ?? method}, which methods leaves out: take ${one ? "it" : "them"} out, or add "${method}" to methods`,
      }
    }),
  ]
}

export const requestMethods = (
  methods: ReadonlyArray<string> | undefined,
): Option.Option<Arr.NonEmptyReadonlyArray<string>> =>
  methods !== undefined && Arr.isReadonlyArrayNonEmpty(methods)
    ? Option.some(methods)
    : Option.none()

export const noBrowserWithout = (
  method: string,
  methods: ReadonlyArray<string> | undefined,
): ReadonlyArray<"browser"> =>
  methods === undefined || methods.length === 0 || methods.includes(method) ? [] : ["browser"]

export const openingMethod = <M extends string>(
  ids: ReadonlyArray<M>,
  fallback: M,
  p: { readonly defaultTab?: string; readonly methods?: ReadonlyArray<string> },
): M => ids.find((id) => id === p.defaultTab) ?? ids.find((id) => id === p.methods?.[0]) ?? fallback

export const defaultSources = <S extends string>(
  sources: ReadonlyArray<S>,
  methods: ReadonlyArray<string> | undefined,
  ties: Readonly<Record<string, string>>,
): ReadonlyArray<S> =>
  methods === undefined || methods.length === 0
    ? sources
    : sources.filter((source) => {
        const method = Object.hasOwn(ties, source) ? ties[source] : undefined
        return method === undefined || methods.includes(method)
      })
