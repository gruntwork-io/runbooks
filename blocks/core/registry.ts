import { Function, Schema } from "effect"
import type {
  Alias,
  BlockClass,
  Capability,
  Chooser,
  CredentialBlock,
  DisplayBlock,
  FormBlock,
  FormOutputDecls,
  Lookup,
  MachineEffect,
  OutputDecls,
  PassedViewData,
  ReadViewData,
  ScriptSource,
  Suggests,
  TaskBlock,
  Templates,
  ViewData,
} from "./contract.ts"
import { ifClass, MAX_CHOICE_KEY_CHARS, ONLY_MARKS_DONE } from "./contract.ts"

export type AnyBlock =
  | DisplayBlock<any, any, any>
  | FormBlock<any, any, any, any>
  | TaskBlock<any, any, any, any, any, any, any, any, any>
  | CredentialBlock<any>

export type AnyChooser = Chooser<ReadonlyArray<AnyBlock>>

export type Entry = AnyBlock | Alias<any> | AnyChooser

export type Registry = { readonly [tag: string]: Entry }

/** A block's folder in blocks/: `DeployApp` is `deploy-app`. */
export const folderOf = (name: string): string =>
  name.replace(/([a-z0-9])([A-Z])/gu, "$1-$2").toLowerCase()

export const isAlias = (entry: Entry): entry is Alias<any> => "of" in entry

export const isChooser = (entry: Entry): entry is AnyChooser => "variants" in entry

export type PropsOf<E> = E extends { readonly props: Schema.Codec<infer P, unknown> }
  ? P
  : E extends Alias<infer S>
    ? S["Type"]
    : E extends { readonly variants: ReadonlyArray<infer V> }
      ? PropsOf<V>
      : never

export type ViewPropsOf<B> = B extends { readonly variants: ReadonlyArray<infer V> }
  ? ViewPropsOf<V>
  : B extends { readonly class: "display" }
    ? PropsOf<B>
    : B extends { readonly shown?: { readonly props: ReadonlyArray<string> } }
      ? Pick<PropsOf<B>, NonNullable<B["shown"]>["props"][number] & keyof PropsOf<B>>
      : never

export type FindingsOf<B> = B extends { readonly variants: ReadonlyArray<infer V> }
  ? FindingsOf<V>
  : B extends TaskBlock<any, any, any, any, any, infer F, any, any, any>
    ? F
    : never

type ViewDataDeclared<B> = B extends { readonly viewData?: infer D } ? NonNullable<D> : never

/** Each takes `D` bare, so `never` distributes to never, where a match on it infers unknown. */
type ValueOfViewData<D> = D extends ViewData<any, infer V, any> ? V : never
type ServicesOfViewData<D> = D extends ReadViewData<any, any, infer S> ? S : never

export type ViewDataOf<B> = B extends { readonly variants: ReadonlyArray<infer V> }
  ? ViewDataOf<V>
  : ValueOfViewData<ViewDataDeclared<B>>

export type BlockTags<R extends Registry> = {
  [T in keyof R]: R[T] extends AnyBlock | AnyChooser ? T : never
}[keyof R] &
  string

type VariantsOf<E> = E extends { readonly variants: ReadonlyArray<infer V> } ? V : E

export type TagsOfClass<R extends Registry, C extends BlockClass> = {
  [T in BlockTags<R>]: [Extract<VariantsOf<R[T]>, { readonly class: C }>] extends [never]
    ? never
    : T
}[BlockTags<R>]

export type ServicesOf<R extends Registry> = {
  [T in BlockTags<R>]: VariantsOf<R[T]> extends infer V
    ? | (V extends TaskBlock<any, any, infer S, any, any, any, any, any, any> ? S : never)
      | ServicesOfViewData<ViewDataDeclared<V>>
    : never
}[BlockTags<R>]

export interface Resolved {
  readonly tag: string
  readonly block: AnyBlock
  readonly locked: Readonly<Record<string, unknown>>
}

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
  return { tag, block: entry.of, locked: entry.locked as Readonly<Record<string, unknown>> }
}

export function resolveTag(
  registry: Registry,
  tag: string,
  written: Readonly<Record<string, unknown>>,
): Resolved | undefined {
  return resolve(registry, tag, (chooser) => chooser.choose(written))
}

export function blocksOf(registry: Registry, tag: string): ReadonlyArray<AnyBlock> {
  const entry = Object.hasOwn(registry, tag) ? registry[tag] : undefined
  if (entry !== undefined && isChooser(entry)) return entry.variants
  const resolved = resolve(registry, tag, () => undefined)
  return resolved === undefined ? [] : [resolved.block]
}

const isStruct = (
  schema: Schema.Codec<unknown, unknown>,
): schema is Schema.Struct<{ readonly [name: string]: Schema.Codec<unknown, unknown> }> =>
  "fields" in schema && "mapFields" in schema

/** The shared props every block with a header draws; core checks that each is one of its shared props. */
export const SHOWN_SHARED_PROPS = ["title", "description"] as const

const messagePropsOf = (block: AnyBlock): ReadonlyArray<string> =>
  Object.values(ifClass(block, "task")?.messages ?? {})

const withMessages = (props: ReadonlyArray<string>, block: AnyBlock): ReadonlyArray<string> => [
  ...new Set([...props, ...messagePropsOf(block)]),
]

export function shownPropsOf(block: AnyBlock): ReadonlyArray<string> {
  switch (block.class) {
    case "form":
      return block.shown?.props ?? []
    case "task":
      return withMessages(block.shown?.props ?? [], block)
    case "display":
    case "credential":
      return []
  }
}

export const rolesPropOf = (block: AnyBlock): string | undefined =>
  ifClass(block, "credential")?.reach?.prop

const ownShownSharedProps = (block: AnyBlock): ReadonlyArray<string> => {
  const { props } = block
  return isStruct(props)
    ? SHOWN_SHARED_PROPS.filter((prop) => Object.hasOwn(props.fields, prop))
    : []
}

export function cosmeticPropsOf(block: AnyBlock): ReadonlyArray<string> {
  switch (block.class) {
    case "display":
      return []
    case "form":
      return [...ownShownSharedProps(block), ...(block.cosmetic ?? [])]
    case "task":
      return withMessages([...ownShownSharedProps(block), ...(block.cosmetic ?? [])], block)
    case "credential": {
      const roles = rolesPropOf(block)
      return [...ownShownSharedProps(block), ...(roles === undefined ? [] : [roles])]
    }
  }
}

export function markdownPropsOf(block: AnyBlock): ReadonlyArray<string> {
  switch (block.class) {
    case "display":
    case "form":
      return block.shown?.markdown ?? []
    case "task":
      return withMessages(block.shown?.markdown ?? [], block)
    case "credential":
      return []
  }
}

export const repositoryOutputOf = (block: AnyBlock): string | undefined =>
  ifClass(block, "task")?.repository?.output

export function providesOf(block: AnyBlock): ReadonlyArray<Capability> {
  switch (block.class) {
    case "display":
      return []
    case "form":
      return ["values"]
    case "task":
      return [
        "run",
        ...(block.provides ?? []),
        ...(block.repository === undefined ? [] : (["repository"] as const)),
      ]
    case "credential":
      return block.gitCredential === undefined ? ["env"] : ["env", "git-credential"]
  }
}

export function outputDeclsOf(
  block: AnyBlock,
  props: unknown,
): OutputDecls<string> | FormOutputDecls {
  switch (block.class) {
    case "display":
      return {}
    case "form":
    case "task":
    case "credential":
      return block.outputs(props)
  }
}

export function ownFieldsOf(block: AnyBlock): FormBlock<any>["fields"] | undefined {
  switch (block.class) {
    case "form":
    case "task":
      return block.fields
    case "display":
    case "credential":
      return undefined
    default:
      return Function.absurd(block)
  }
}

export function effectsOf(block: AnyBlock): ReadonlyArray<MachineEffect> {
  switch (block.class) {
    case "display":
    case "form":
      return []
    case "task":
    case "credential":
      return block.effects
  }
}

/** What the trust notice says a block with these props can do. The engine decides by `effectsOf`. */
export function effectsFor(block: AnyBlock, props: unknown): ReadonlyArray<MachineEffect> {
  switch (block.class) {
    case "display":
    case "form":
      return []
    case "task":
    case "credential": {
      const unused = block.unusedEffects?.(props) ?? []
      return block.effects.filter((effect) => !unused.some((each) => each === effect))
    }
  }
}

export function suggestsOf(block: AnyBlock, props: unknown): Suggests | undefined {
  switch (block.class) {
    case "credential":
      return block.suggests?.(props)
    case "display":
    case "form":
    case "task":
      return undefined
    default:
      return Function.absurd(block)
  }
}

function templatesOf(block: AnyBlock): Templates<any> {
  switch (block.class) {
    case "display":
    case "task":
      return block.templates ?? {}
    case "form":
    case "credential":
      return {}
  }
}

/** Boilerplate's are kept as written, Runbooks' are filled in. */
export const templatedProps = (
  block: AnyBlock,
  by: "boilerplate" | "runbooks",
): ReadonlyArray<string> =>
  Object.entries(templatesOf(block)).flatMap(([prop, filler]) => (filler === by ? [prop] : []))

/** The texts of a block's props that Boilerplate, or Runbooks, fills in. */
export const templateTexts = (
  block: AnyBlock,
  props: any,
  by: "boilerplate" | "runbooks",
): ReadonlyArray<string> =>
  templatedProps(block, by).flatMap((prop) =>
    typeof props[prop] === "string" ? [props[prop]] : [],
  )

export function viewDataOf(block: AnyBlock): ViewData<any, unknown, any> | undefined {
  switch (block.class) {
    case "display":
    case "form":
    case "task":
      return block.viewData
    case "credential":
      return undefined
    default:
      return Function.absurd(block)
  }
}

export function readViewDataOf(block: AnyBlock): ReadViewData<any, unknown, any> | undefined {
  const viewData = viewDataOf(block)
  return viewData !== undefined && "read" in viewData ? viewData : undefined
}

export function passedViewDataOf(block: AnyBlock): PassedViewData<any, unknown> | undefined {
  const viewData = viewDataOf(block)
  return viewData !== undefined && "pass" in viewData ? viewData : undefined
}

/** Every reader of a task's scripts but the one that asks whether it stays done calls this. */
export function scriptSourcesOf(block: AnyBlock, props: unknown): ReadonlyArray<ScriptSource<any>> {
  const sources = ifClass(block, "task")?.scripts?.sources(props)
  return sources === undefined || sources === ONLY_MARKS_DONE ? [] : sources
}

export const staysDoneOf = (block: AnyBlock, props: unknown): boolean =>
  ifClass(block, "task")?.scripts?.sources(props) === ONLY_MARKS_DONE

export const lookupOf = (block: AnyBlock): Lookup<any, any> | undefined =>
  ifClass(block, "task")?.lookup

function shownPropsSchema(block: AnyBlock): Schema.Codec<unknown, unknown> | undefined {
  if (!isStruct(block.props)) return undefined
  const { fields } = block.props
  const shown = shownPropsOf(block).flatMap((name) =>
    Object.hasOwn(fields, name) ? [[name, fields[name]!] as const] : [],
  )
  return Schema.Struct(Object.fromEntries(shown))
}

export function viewPropsSchema(block: AnyBlock): Schema.Codec<unknown, unknown> | undefined {
  switch (block.class) {
    case "display":
      return block.props
    case "form":
    case "task":
    case "credential":
      return shownPropsSchema(block)
    default:
      return Function.absurd(block)
  }
}

function blockProblems(tag: string, block: AnyBlock): ReadonlyArray<string> {
  const problems: string[] = []
  const page = ifClass(block, "display")?.page
  const task = ifClass(block, "task")
  if (page !== undefined) {
    if (block.children.kind !== "markdown")
      problems.push(`${tag}: is a page, so its markdown children are the page`)
    if (!/^[a-z]+(?: [a-z]+)*$/.test(page.noun))
      problems.push(`${tag}: a page's noun is lower-case words, as "chapter"`)
  }
  if (task !== undefined) {
    if (task.inheritsFields === true && task.fields === undefined)
      problems.push(`${tag}: reads its own form first (inheritsFields), but has none (fields)`)
    if (task.freshPath === true && !task.effects.includes("process"))
      problems.push(
        `${tag}: reads the PATH anew for its run (freshPath), but starts no process (effects)`,
      )
    const writes = [
      ...(task.effects.includes("files") ? ["effects"] : []),
      ...(task.repository === undefined ? [] : ["repository"]),
      ...(task.renderOutput === undefined ? [] : ["renderOutput"]),
    ]
    if (writes.length > 0 && task.writtenNames === undefined)
      problems.push(
        `${tag}: writes files or folders (${writes.join(", ")}), but doesn't list their names (writtenNames): give each name, or an empty list when no author or form fills one`,
      )
    const keys = (task.question?.choices ?? []).map((choice) => choice.key)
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
    const declared: ReadonlyArray<MachineEffect> = task.effects
    for (const choice of task.question?.choices ?? []) {
      const { personOnly, effects }: { personOnly?: true; effects?: ReadonlyArray<string> } = choice
      if (personOnly !== true && effects !== undefined)
        problems.push(
          `${tag}: its question's choice ${choice.key} declares ${effects.join(", ")} and what it does, so an agent could give it: a choice that does more than its block is personOnly`,
        )
    }
    for (const choice of task.question?.choices ?? [])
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
  const drawn = [...shownPropsOf(block), ...markdownPropsOf(block)]
  for (const prop of templatedProps(block, "boilerplate"))
    if (drawn.includes(prop))
      problems.push(
        `${tag}: leaves ${prop} to Boilerplate (templates), but draws it filled (shown or messages): name it in one`,
      )
  return problems
}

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

function taskPropProblems(registry: Registry): ReadonlyArray<string> {
  const owners = new Map<string, string>()
  return Object.entries(registry).flatMap(([tag, entry]) =>
    isAlias(entry)
      ? []
      : blocksOf(registry, tag).flatMap((block) => {
          const taskProp = ifClass(block, "credential")?.taskProp
          if (taskProp === undefined) return []
          return [taskProp.older, taskProp.name].flatMap((name) => {
            const owner = name === undefined ? undefined : owners.get(name)
            if (name !== undefined) owners.set(name, owner ?? tag)
            return owner === undefined ? [] : [`${tag}: ${name} is ${owner}'s taskProp too`]
          })
        }),
  )
}

export function registryProblems(registry: Registry): ReadonlyArray<string> {
  const each = Object.entries(registry).flatMap(([tag, entry]) => {
    const problems: string[] = []
    if (entry.name !== tag) problems.push(`${tag}: its entry is named ${entry.name}`)
    if (!/^[A-Z][A-Za-z0-9]*$/.test(tag)) problems.push(`${tag}: a tag is PascalCase`)
    if (!/^\d+\.\d+\.\d+$/.test(entry.since))
      problems.push(`${tag}: since ${entry.since} is not a version`)
    if (isAlias(entry)) {
      if (!Object.values(registry).includes(entry.of))
        problems.push(`${tag}: aliases ${entry.of.name}, which is not in the registry`)
    } else if (isChooser(entry)) problems.push(...chooserProblems(tag, entry))
    else problems.push(...blockProblems(tag, entry))
    return problems
  })
  return [...each, ...taskPropProblems(registry)]
}
