/**
 * A credential block's props that name its sign-in methods, by the id of
 * each: `defaultTab`, the one it opens on, and `methods`, the ones it
 * offers. Every auth block takes both. Each refuses the same way: an id it has no method for is a
 * configuration error at the prop, naming the ids it has. A `defaultTab` that reads a value, `{{ .inputs.Tab }}`, is
 * checked once filled, so a filled value that names no method fails the
 * block. `methods` is checked as written: its ids read no value.
 */
import { Array as Arr, Option, Schema } from "effect"
import { said } from "../domain/boilerplate/said.ts"
import { isTemplateString } from "../domain/boilerplate/templateString.ts"

/** Each method's id with the name its tab shows: `"a" (A), "b" (B) or "c" (C)`. */
const choicesOf = (methods: Readonly<Record<string, string>>, ids = Object.keys(methods)) => {
  const named = ids.map((id) => `"${id}" (${methods[id] ?? id})`)
  return named.length > 1 ? `${named.slice(0, -1).join(", ")} or ${named.at(-1)}` : named.join("")
}

/** `methods` maps each method's id to the name its tab shows. */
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

/**
 * `methods`: the ids of the sign-in methods the block offers, in the order
 * its tabs show them, one at least, each an id of `methods` (the map). An
 * id named twice is offered once. Without the prop, the block offers every
 * one.
 */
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

/** The props `methodsIssues` reads, as a block's schema has them. */
interface NamesMethods {
  readonly methods?: ReadonlyArray<string>
  readonly defaultTab?: string
  readonly detectCredentials?: false | ReadonlyArray<unknown>
}

/**
 * Where a block's `methods` leaves out a method another of its props
 * needs, each at the prop to change: a `defaultTab` it leaves out, and a
 * detection source in `detectCredentials` that reads the login of a method
 * it leaves out. `ties` maps each such source to its method's id: gcloud's
 * Application Default Credentials to gcloud Config. A login is used only
 * if the block offers its method, so the source would find nothing it
 * may use. Nothing without `methods`; a `defaultTab` that reads a value
 * is checked once filled.
 */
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

/** The methods a block's `methods` lists, as its request names them: none without the prop. */
export const requestMethods = (
  methods: ReadonlyArray<string> | undefined,
): Option.Option<Arr.NonEmptyReadonlyArray<string>> =>
  methods !== undefined && Arr.isReadonlyArrayNonEmpty(methods)
    ? Option.some(methods)
    : Option.none()

/**
 * The method a block opens on: `defaultTab`, else the first `methods`
 * lists, else `fallback`. Each is taken only if it is one of `ids`, the
 * block's methods: a value a prop read may name none.
 */
export const openingMethod = <M extends string>(
  ids: ReadonlyArray<M>,
  fallback: M,
  p: { readonly defaultTab?: string; readonly methods?: ReadonlyArray<string> },
): M => ids.find((id) => id === p.defaultTab) ?? ids.find((id) => id === p.methods?.[0]) ?? fallback

/**
 * A block's default detection sources for the methods it offers: each
 * whose login a method it leaves out makes (`ties`, as `methodsIssues`
 * takes them) left out. Every one without `methods`.
 */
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
