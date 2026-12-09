/**
 * The registry's types and the checks on it. The registry itself is
 * `blocks/index.ts`: one re-export per block, alias or chooser, named by its
 * MDX tag,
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
  Capability,
  Chooser,
  CredentialBlock,
  DisplayBlock,
  FormBlock,
  Lookup,
  MachineEffect,
  TaskBlock,
  ViewData,
} from "./contract.ts"
import { MAX_CHOICE_KEY_CHARS } from "./contract.ts"

/*
 * `any` stands for each block's own props, output keys, services and view
 * data. A block's props type appears both in what it accepts and in what it
 * returns, so no other type admits every block.
 */
/** A block of any class. */
export type AnyBlock =
  | DisplayBlock<any, any, any>
  | FormBlock<any, any, any, any>
  | TaskBlock<any, any, any, any, any, any, any, any, any>
  | CredentialBlock<any>

/** A chooser of blocks of any class (`Chooser`). */
export type AnyChooser = Chooser<ReadonlyArray<AnyBlock>>

/** What a registry line names: a block, an alias of one, or a chooser of blocks. */
export type Entry = AnyBlock | Alias<any> | AnyChooser

/** MDX tag to entry. */
export type Registry = { readonly [tag: string]: Entry }

export const isAlias = (entry: Entry): entry is Alias<Schema.Top> => "of" in entry

export const isChooser = (entry: Entry): entry is AnyChooser => "variants" in entry

/** The decoded props of a block or alias, or of any of a chooser's variants. */
export type PropsOf<E> = E extends { readonly props: Schema.Codec<infer P, unknown> }
  ? P
  : E extends Alias<infer S>
    ? S["Type"]
    : E extends { readonly variants: ReadonlyArray<infer V> }
      ? PropsOf<V>
      : never

/** The props a block's view gets: a display block's own; another block's shown props (`ShownProps`), none when it shows none; any of a chooser's variants'. */
export type ViewPropsOf<B> = B extends { readonly variants: ReadonlyArray<infer V> }
  ? ViewPropsOf<V>
  : B extends { readonly class: "display" }
    ? PropsOf<B>
    : B extends { readonly shown?: { readonly props: ReadonlyArray<string> } }
      ? Pick<PropsOf<B>, NonNullable<B["shown"]>["props"][number] & keyof PropsOf<B>>
      : never

/** What a block's runs find for its view (`TaskBlock.findings`): never for a block that finds nothing; any of a chooser's variants'. */
export type FindingsOf<B> = B extends { readonly variants: ReadonlyArray<infer V> }
  ? FindingsOf<V>
  : B extends TaskBlock<any, any, any, any, any, infer F, any, any, any>
    ? F
    : never

/** A block's view data (`ViewData`), or never for one that declares none. */
type ViewDataDeclared<B> = B extends { readonly viewData?: infer D } ? NonNullable<D> : never

/**
 * What view data `D` gives, and the services its read asks for. Each
 * distributes over `D`, so a block that declares none (`never`) gives
 * never, not the `unknown` a match on `never` would infer.
 */
type ValueOfViewData<D> = D extends ViewData<any, infer V, any> ? V : never
type ServicesOfViewData<D> = D extends ViewData<any, any, infer S> ? S : never

/** What a block reads for its view (`ViewData`): never for a block that reads none; any of a chooser's variants'. */
export type ViewDataOf<B> = B extends { readonly variants: ReadonlyArray<infer V> }
  ? ViewDataOf<V>
  : ValueOfViewData<ViewDataDeclared<B>>

/** The tags that name a block or a chooser, not an alias. */
export type BlockTags<R extends Registry> = {
  [T in keyof R]: R[T] extends AnyBlock | AnyChooser ? T : never
}[keyof R] &
  string

/** The variants of `E`, a block or a chooser: the block itself, or each of the chooser's. */
type VariantsOf<E> = E extends { readonly variants: ReadonlyArray<infer V> } ? V : E

/** The tags of `R`'s blocks of class `C`, and of its choosers with a variant of class `C`. */
export type TagsOfClass<R extends Registry, C extends BlockClass> = {
  [T in BlockTags<R>]: [Extract<VariantsOf<R[T]>, { readonly class: C }>] extends [never]
    ? never
    : T
}[BlockTags<R>]

/**
 * The services every block in `R` needs. Only a task's `run`,
 * `renderOutput`, `checkResumed` and its question's `ask`, and any block's
 * view data's `read`, get any (`BEFORE_TRUST`). The app's and the CLI's
 * layers must provide all of them, so a block that needs a new service
 * fails the build of each client until it does.
 */
export type ServicesOf<R extends Registry> = {
  [T in BlockTags<R>]: VariantsOf<R[T]> extends infer V
    ? | (V extends TaskBlock<any, any, infer S, any, any, any, any, any, any> ? S : never)
      | ServicesOfViewData<ViewDataDeclared<V>>
    : never
}[BlockTags<R>]

/** A tag resolved to its block, with the props an alias locks. */
export interface Resolved {
  /** The tag as written. */
  readonly tag: string
  readonly block: AnyBlock
  /** Empty for a block's own tag. */
  readonly locked: Readonly<Record<string, unknown>>
}

/**
 * The block `tag` names, through an alias if need be, and a chooser's
 * variant by `pick`. Undefined for an unknown tag, an alias of anything but
 * a block, and a chooser `pick` finds no variant of.
 */
function resolve(
  registry: Registry,
  tag: string,
  pick: (chooser: AnyChooser) => AnyBlock | undefined,
): Resolved | undefined {
  if (!Object.hasOwn(registry, tag)) return undefined
  const entry = registry[tag]!
  if (isChooser(entry)) {
    const block = pick(entry)
    return block === undefined ? undefined : { tag, block, locked: {} }
  }
  if (!isAlias(entry)) return { tag, block: entry, locked: {} }
  const target = Object.hasOwn(registry, entry.of) ? registry[entry.of] : undefined
  if (target === undefined || isAlias(target) || isChooser(target)) return undefined
  return { tag, block: target, locked: entry.locked as Readonly<Record<string, unknown>> }
}

/**
 * The block a tag names as the parser reads it: a chooser's variant is the
 * one its `choose` picks from `written`, each prop as the author wrote it.
 * `undefined` for an unknown tag.
 */
export function resolveTag(
  registry: Registry,
  tag: string,
  written: Readonly<Record<string, unknown>>,
): Resolved | undefined {
  return resolve(registry, tag, (chooser) => chooser.choose(written))
}

/** Every block `tag` may name: a block, an alias's block, or each of a chooser's variants. */
export function blocksOf(registry: Registry, tag: string): ReadonlyArray<AnyBlock> {
  const entry = Object.hasOwn(registry, tag) ? registry[tag] : undefined
  if (entry !== undefined && isChooser(entry)) return entry.variants
  const resolved = resolve(registry, tag, () => undefined)
  return resolved === undefined ? [] : [resolved.block]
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

/** The props `block` only shows (`ShownProps.props`). None for a display block, which shows every one, or a credential block, which shows none. */
export function shownPropsOf(block: AnyBlock): ReadonlyArray<string> {
  switch (block.class) {
    case "form":
    case "task":
      return block.shown?.props ?? []
    case "display":
    case "credential":
      return []
  }
}

/**
 * The prop a credential block lists its roles in (`Reach.prop`): the
 * engine reads it role by role, so nothing waits for what it reads, and a
 * change to it starts nothing over. None for any other block.
 */
export const rolesPropOf = (block: AnyBlock): string | undefined =>
  block.class === "credential" ? block.reach?.prop : undefined

/**
 * The props `block` declares cosmetic (`cosmetic`), and a credential
 * block's roles (`rolesPropOf`), which its login does not depend on. None
 * for a display block, which holds nothing a reload keeps.
 */
export const cosmeticPropsOf = (block: AnyBlock): ReadonlyArray<string> => {
  if (block.class === "display") return []
  const roles = rolesPropOf(block)
  return roles === undefined ? (block.cosmetic ?? []) : [...(block.cosmetic ?? []), roles]
}

/** The props whose text is markdown: a display block's (`DisplayBlock.markdown`), or those a form or task shows. */
export function markdownPropsOf(block: AnyBlock): ReadonlyArray<string> {
  switch (block.class) {
    case "display":
      return block.markdown ?? []
    case "form":
    case "task":
      return block.shown?.markdown ?? []
    case "credential":
      return []
  }
}

/** The schema of what `block`'s runs find (`TaskBlock.findings`): none for a block that finds nothing. */
export const findingsSchemaOf = (block: AnyBlock): Schema.Codec<unknown, unknown> | undefined =>
  block.class === "task" ? block.findings : undefined

/**
 * What `block` gives to blocks that name it: what it lists (`provides`),
 * and what its members make it give. A task that names the path it makes a
 * repository in (`TaskBlock.repository`) provides `repository`, and a
 * credential block that maps its values to a git credential
 * (`CredentialBlock.gitCredential`) provides `git-credential`, so neither
 * can be listed without the member that serves it, or the reverse.
 */
export function providesOf(block: AnyBlock): ReadonlyArray<Capability> {
  switch (block.class) {
    case "display":
    case "form":
      return block.provides
    case "task":
      return block.repository === undefined ? block.provides : [...block.provides, "repository"]
    case "credential":
      return block.gitCredential === undefined
        ? block.provides
        : [...block.provides, "git-credential"]
  }
}

/** What `block` reads for its view (`ViewData`): none for a credential block, or one that reads none. */
export const viewDataOf = (block: AnyBlock): ViewData<any, unknown, any> | undefined =>
  block.class === "credential" ? undefined : block.viewData

/** What a person may ask `block` (`Lookup`): none for any block but a task that declares one. */
export const lookupOf = (block: AnyBlock): Lookup<any, any> | undefined =>
  block.class === "task" ? block.lookup : undefined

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

/** What is wrong with `block`, the block `tag` names or one of its variants. */
function blockProblems(tag: string, block: AnyBlock): ReadonlyArray<string> {
  const problems: string[] = []
  if (block.class === "display" && block.page !== undefined) {
    if (block.children.kind !== "markdown")
      problems.push(`${tag}: is a page, so its markdown children are the page`)
    if (!/^[a-z]+(?: [a-z]+)*$/.test(block.page.noun))
      problems.push(`${tag}: a page's noun is lower-case words, as "chapter"`)
  } else if (block.class === "task") {
    const keys = (block.question?.choices ?? []).map((choice) => choice.key)
    for (const twice of new Set(keys.filter((key, i) => keys.indexOf(key) !== i)))
      problems.push(`${tag}: its question offers ${twice} more than once`)
    if (keys.includes(""))
      problems.push(
        `${tag}: its question offers a choice with an empty key, which no answer can name`,
      )
    for (const long of keys.filter((key) => key.length > MAX_CHOICE_KEY_CHARS))
      problems.push(
        `${tag}: its question's choice ${long.slice(0, 20)}… is longer than ${MAX_CHOICE_KEY_CHARS} characters, the most an answer names`,
      )
    const declared: ReadonlyArray<MachineEffect> = block.effects
    for (const choice of block.question?.choices ?? []) {
      // The types rule it out; a block made past them still says nothing an agent may give does more.
      const { personOnly, effects }: { personOnly?: true; effects?: ReadonlyArray<string> } = choice
      if (personOnly !== true && effects !== undefined)
        problems.push(
          `${tag}: its question's choice ${choice.key} declares ${effects.join(", ")} and what it does, so an agent could give it: a choice that does more than its block is personOnly`,
        )
    }
    for (const choice of block.question?.choices ?? [])
      for (const effect of choice.effects ?? [])
        if (declared.includes(effect))
          problems.push(
            `${tag}: its question's choice ${choice.key} declares ${effect}, which the block declares already`,
          )
  }
  switch (block.class) {
    case "form":
    case "task":
      if (block.shown !== undefined && !isStruct(block.props))
        problems.push(`${tag}: shows props, but its props schema is no struct to pick them from`)
      break
    case "display":
    case "credential":
      break
  }
  for (const prop of isStruct(block.props) ? Object.keys(block.props.fields) : [])
    if (prop.includes("."))
      problems.push(`${tag}: ${prop} has a dot, as a nested markdown key does`)
  for (const prop of cosmeticPropsOf(block)) {
    if (Object.hasOwn(block.references, prop))
      problems.push(`${tag}: ${prop} names blocks it reads (references), so it is not cosmetic`)
    if ("prop" in block.children && block.children.prop === prop)
      problems.push(`${tag}: its children fill ${prop}, so it is not cosmetic`)
  }
  if (block.class === "display")
    for (const prop of block.asWritten ?? [])
      if (block.markdown?.includes(prop) === true)
        problems.push(
          `${tag}: keeps ${prop} as written (asWritten), but draws it filled (markdown): name it in one`,
        )
  return problems
}

/** What is wrong with a chooser's variants (`Chooser`). */
function chooserProblems(tag: string, chooser: AnyChooser): ReadonlyArray<string> {
  const problems: string[] = []
  if (chooser.variants.length < 2) problems.push(`${tag}: a chooser has two or more variants`)
  const classes = new Set<BlockClass>()
  for (const variant of chooser.variants) {
    if (variant.name !== tag)
      problems.push(`${tag}: its ${variant.class} variant is named ${variant.name}`)
    if (classes.has(variant.class))
      problems.push(`${tag}: two of its variants are ${variant.class} blocks`)
    classes.add(variant.class)
    problems.push(...blockProblems(`${tag} (${variant.class})`, variant))
  }
  return problems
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
      else if (isChooser(target)) problems.push(`${tag}: aliases ${entry.of}, which is a chooser`)
    } else if (isChooser(entry)) problems.push(...chooserProblems(tag, entry))
    else problems.push(...blockProblems(tag, entry))
    return problems
  })
}
