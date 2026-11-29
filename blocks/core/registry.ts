/**
 * The registry's types and the checks on it. The registry itself is
 * `blocks/index.ts`: one re-export per block or alias, named by its MDX tag,
 *
 *   export { command as Command } from "./command/block.ts"
 *
 * so `import * as registry from "@runbooks/blocks"` is the tag-to-entry map,
 * and its type carries each block's props, class and services.
 */
import { Schema } from "effect"
import type {
  Alias,
  BlockClass,
  CredentialBlock,
  DisplayBlock,
  FormBlock,
  TaskBlock,
} from "./contract.ts"

/*
 * `any` stands for each block's own props, output keys and services. A
 * block's props type appears both in what it accepts and in what it returns,
 * so no other type admits every block.
 */
/** A block of any class. */
export type AnyBlock =
  | DisplayBlock<any>
  | FormBlock<any, any>
  | TaskBlock<any, any, any, any, any>
  | CredentialBlock<any, any>

/** What a registry line names: a block, or an alias of one. */
export type Entry = AnyBlock | Alias<any>

/** MDX tag to entry. */
export type Registry = { readonly [tag: string]: Entry }

export const isAlias = (entry: Entry): entry is Alias<unknown> => !("class" in entry)

/** The decoded props of a block or alias. */
export type PropsOf<E> = E extends { readonly props: Schema.Codec<infer P, unknown> }
  ? P
  : E extends Alias<infer P>
    ? P
    : never

/** The props a block's view gets: a display block's own; another block's shown props (`ShownProps`), none when it shows none. */
export type ViewPropsOf<B> = B extends { readonly class: "display" }
  ? PropsOf<B>
  : B extends { readonly shown?: { readonly props: ReadonlyArray<string> } }
    ? Pick<PropsOf<B>, NonNullable<B["shown"]>["props"][number] & keyof PropsOf<B>>
    : never

/** The tags that name a block, not an alias. */
export type BlockTags<R extends Registry> = {
  [T in keyof R]: R[T] extends AnyBlock ? T : never
}[keyof R] &
  string

/** The tags of `R`'s blocks of class `C`. */
export type TagsOfClass<R extends Registry, C extends BlockClass> = {
  [T in BlockTags<R>]: R[T] extends { readonly class: C } ? T : never
}[BlockTags<R>]

/**
 * The services every block in `R` needs. Only a task's `run` gets any
 * (`BEFORE_TRUST`). The app's and the CLI's layers must provide all of them,
 * so a block that needs a new service fails the build of each client until
 * it does.
 */
export type ServicesOf<R extends Registry> = {
  [T in BlockTags<R>]: R[T] extends TaskBlock<any, any, infer S, any, any> ? S : never
}[BlockTags<R>]

/** A tag resolved to its block, with the props an alias locks. */
export interface Resolved {
  /** The tag as written. */
  readonly tag: string
  readonly block: AnyBlock
  /** Empty for a block's own tag. */
  readonly locked: Readonly<Record<string, unknown>>
}

/** The block a tag names, through an alias if need be. `undefined` for an unknown tag. */
export function resolveTag(registry: Registry, tag: string): Resolved | undefined {
  if (!Object.hasOwn(registry, tag)) return undefined
  const entry = registry[tag]!
  if (!isAlias(entry)) return { tag, block: entry, locked: {} }
  const target = Object.hasOwn(registry, entry.of) ? registry[entry.of] : undefined
  if (target === undefined || isAlias(target)) return undefined
  return { tag, block: target, locked: entry.locked as Readonly<Record<string, unknown>> }
}

/**
 * Whether `schema`, a block's props schema, is a struct's, whose fields a
 * block's shown props are picked from. A block's props schema needs no
 * services, so neither does any of its fields.
 */
const isStruct = (
  schema: Schema.Codec<unknown, unknown>,
): schema is Schema.Struct<{ readonly [name: string]: Schema.Codec<unknown, unknown> }> =>
  "fields" in schema && "mapFields" in schema

/** The props `block` only shows (`ShownProps.props`). None for a display block, which shows every one. */
export const shownPropsOf = (block: AnyBlock): ReadonlyArray<string> =>
  block.class === "display" ? [] : (block.shown?.props ?? [])

/** The props whose text is markdown: a display block's (`DisplayBlock.markdown`), or those another shows. */
export const markdownPropsOf = (block: AnyBlock): ReadonlyArray<string> =>
  (block.class === "display" ? block.markdown : block.shown?.markdown) ?? []

/**
 * The schema of the props `block`'s view gets: a display block's own; for
 * another block, its props struct's fields for the props it shows, without
 * the struct's checks, which may span props the view does not get.
 * Undefined for a block whose props schema is no struct, which
 * `registryProblems` names.
 */
export function viewPropsSchema(block: AnyBlock): Schema.Codec<unknown, unknown> | undefined {
  if (block.class === "display") return block.props
  if (!isStruct(block.props)) return undefined
  const { fields } = block.props
  const shown = shownPropsOf(block).flatMap((name) =>
    Object.hasOwn(fields, name) ? [[name, fields[name]!] as const] : [],
  )
  return Schema.Struct(Object.fromEntries(shown))
}

/** What is wrong with a registry. Empty when nothing is. */
export function registryProblems(registry: Registry): ReadonlyArray<string> {
  return Object.entries(registry).flatMap(([tag, entry]) => {
    const problems: string[] = []
    if (entry.name !== tag) problems.push(`${tag}: its entry is named ${entry.name}`)
    if (!/^[A-Z][A-Za-z0-9]*$/.test(tag)) problems.push(`${tag}: a tag is PascalCase`)
    if (!/^\d+\.\d+\.\d+$/.test(entry.since))
      problems.push(`${tag}: since ${entry.since} is not a version`)
    if (isAlias(entry)) {
      const target = Object.hasOwn(registry, entry.of) ? registry[entry.of] : undefined
      if (target === undefined)
        problems.push(`${tag}: aliases ${entry.of}, which is not in the registry`)
      else if (isAlias(target)) problems.push(`${tag}: aliases ${entry.of}, which is an alias`)
    } else if (entry.class === "display" && entry.page !== undefined) {
      if (entry.children.kind !== "markdown")
        problems.push(`${tag}: is a page, so its markdown children are the page`)
      if (!/^[a-z]+(?: [a-z]+)*$/.test(entry.page.noun))
        problems.push(`${tag}: a page's noun is lower-case words, as "chapter"`)
    } else if (entry.class === "task") {
      const provides = entry.provides.includes("repository")
      if (provides && entry.repository === undefined)
        problems.push(`${tag}: provides repository, so it names the path it makes it in`)
      if (!provides && entry.repository !== undefined)
        problems.push(`${tag}: names a repository path, but does not provide repository`)
    }
    if (!isAlias(entry) && entry.class !== "display" && entry.shown !== undefined)
      if (!isStruct(entry.props))
        problems.push(`${tag}: shows props, but its props schema is no struct to pick them from`)
    return problems
  })
}
