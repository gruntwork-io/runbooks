import {
  type Capability,
  ifClass,
  type Reach,
  type ShowCondition,
} from "@runbooks/blocks-core/contract"
import {
  type AnyBlock,
  blocksOf,
  effectsOf,
  type Registry,
  rolesPropOf,
  SHOWN_SHARED_PROPS,
  shownPropsOf,
} from "@runbooks/blocks-core/registry"
import { Function, Result, Schema, SchemaAST, SchemaIssue } from "effect"
import { SharedProps } from "./document.ts"
import { provides } from "./graph.ts"

export interface TaskProp {
  readonly name: string
  readonly scope: string
  readonly gitCredential: boolean
  readonly newer?: string
}

export function taskPropsOf(registry: Registry): ReadonlyMap<string, TaskProp> {
  const declared = Object.keys(registry)
    .flatMap((tag) => blocksOf(registry, tag))
    .flatMap((block): ReadonlyArray<TaskProp> => {
      const signIn = ifClass(block, "credential")
      if (signIn?.taskProp === undefined) return []
      const { name, older } = signIn.taskProp
      const gitCredential = provides(block, "git-credential")
      const prop = { name, scope: signIn.scope, gitCredential }
      return [...(older === undefined ? [] : [{ ...prop, name: older, newer: name }]), prop]
    })
  return new Map(declared.map((prop) => [prop.name, prop]))
}

export interface TargetList {
  readonly tag: string
  readonly list: string
  readonly before: string | undefined
  /** The older prop that names the sign-in block with this list. */
  readonly signInProp: string | undefined
}

export function targetListsOf(registry: Registry): ReadonlyArray<TargetList> {
  const blocks = new Set(Object.keys(registry).flatMap((tag) => blocksOf(registry, tag)))
  return [...blocks].flatMap((block) => {
    const reach = reachOf(block)
    return reach === undefined
      ? []
      : [
          {
            tag: block.name,
            list: reach.prop,
            before: reach.taskPropBefore,
            signInProp: ifClass(block, "credential")?.taskProp?.name,
          },
        ]
  })
}

/** The prop a block reads an older name as: its own git credential prop, or else the newer name among its `envFrom` sources. */
export const readAsOf = (block: AnyBlock, prop: TaskProp): string | undefined =>
  prop.newer === undefined
    ? undefined
    : ((prop.gitCredential ? credentialPropOf(block) : undefined) ??
      (takes(block, "envFrom") ? prop.newer : undefined))

export type SharedKey = keyof typeof SharedProps.fields

export const SHARED_KEYS: ReadonlySet<string> = new Set(Object.keys(SharedProps.fields))

export const isShared = (key: string): key is SharedKey => SHARED_KEYS.has(key)

const SHOWN_SHARED: ReadonlySet<string> = new Set(
  SHOWN_SHARED_PROPS satisfies ReadonlyArray<SharedKey>,
)

export const isShownShared = (prop: string): boolean => SHOWN_SHARED.has(prop)

const drawsProp = (block: AnyBlock, prop: string): boolean =>
  isShownShared(prop) || shownPropsOf(block).includes(prop) || rolesPropOf(block) === prop

export function onlyShows(block: AnyBlock, prop: string): boolean {
  switch (block.class) {
    case "display":
      return true
    case "form":
    case "task":
    case "credential":
      return drawsProp(block, prop)
  }
}

export function showConditionOf(
  block: AnyBlock,
  props: Result.Result<unknown, unknown>,
  named: SharedProps["showWhenBlock"],
): ShowCondition | undefined {
  switch (block.class) {
    case "task":
      return named === undefined
        ? undefined
        : { _tag: "Result", block: named.id, endings: named.status }
    case "display":
      return Result.isSuccess(props) ? block.showWhen?.(props.success) : undefined
    case "form":
    case "credential":
      return undefined
    default:
      return Function.absurd(block)
  }
}

export function wantsPageRepository(block: AnyBlock): boolean {
  switch (block.class) {
    case "task":
      return true
    case "display":
    case "form":
    case "credential":
      return false
  }
}

export function isSignIn(block: AnyBlock): boolean {
  switch (block.class) {
    case "credential":
      return true
    case "display":
    case "form":
    case "task":
      return false
  }
}

export const SHARED_REFERENCES = [
  ["inputsId", "values"],
  ["dependsOn", "run"],
  ["envFrom", "env"],
] as const satisfies ReadonlyArray<readonly [SharedKey, Capability]>

export function takes(block: AnyBlock, key: SharedKey): boolean {
  switch (key) {
    case "title":
    case "inputsId":
      return true
    case "description":
    case "autoCollapse":
      return classTakes(block).header
    case "dependsOn":
    case "showWhenBlock":
      return classTakes(block).run
    case "envFrom":
    case "env":
    case "exclusive":
      return classTakes(block).run && effectsOf(block).includes("process")
    case "suggestFrom":
      return classTakes(block).fields && block.ignoredSettings !== undefined
  }
}

export function classTakes(block: AnyBlock): {
  readonly header: boolean
  readonly run: boolean
  readonly id: boolean
  readonly fields: boolean
  readonly fillsEachProp: boolean
} {
  switch (block.class) {
    case "display":
      return { header: false, run: false, id: false, fields: false, fillsEachProp: false }
    case "form":
      return { header: true, run: false, id: true, fields: true, fillsEachProp: false }
    case "credential":
      return { header: true, run: false, id: true, fields: false, fillsEachProp: true }
    case "task":
      return {
        header: true,
        run: true,
        id: true,
        fields: block.fields !== undefined,
        fillsEachProp: false,
      }
  }
}

export const needsId = (block: AnyBlock): boolean => classTakes(block).id

export const hasFields = (block: AnyBlock): boolean => classTakes(block).fields

export const childrenPropOf = (block: AnyBlock): string | undefined =>
  block.children.kind === "yaml" || block.children.kind === "fence"
    ? block.children.prop
    : undefined

export const credentialPropOf = (block: AnyBlock): string | undefined =>
  Object.entries(block.references).find(([, entry]) => entry === "git-credential")?.[0]

export type WrittenProp =
  | { readonly kind: "id"; readonly required: boolean }
  | { readonly kind: "own"; readonly name: string }
  | { readonly kind: "shared"; readonly name: SharedKey }
  | { readonly kind: "deprecated"; readonly name: string; readonly readAs: string }

export function writtenProps(registry: Registry, block: AnyBlock): ReadonlyArray<WrittenProp> {
  const own = propKeys(block.props) ?? new Set<string>()
  const childrenProp = childrenPropOf(block)
  const credentialProp = credentialPropOf(block)
  const deprecated: WrittenProp[] = []
  for (const prop of taskPropsOf(registry).values()) {
    const { name } = prop
    if (own.has(name)) continue
    if (prop.newer !== undefined && prop.gitCredential && credentialProp !== undefined)
      deprecated.push({ kind: "deprecated", name, readAs: credentialProp })
    else if (takes(block, "envFrom"))
      deprecated.push({ kind: "deprecated", name, readAs: "envFrom" })
  }
  return [
    { kind: "id", required: needsId(block) },
    ...[...own]
      .filter((name) => name !== childrenProp)
      .map((name) => ({ kind: "own" as const, name })),
    ...[...SHARED_KEYS]
      .filter(isShared)
      .filter((name) => !own.has(name) && takes(block, name))
      .map((name) => ({ kind: "shared" as const, name })),
    ...deprecated,
  ]
}

export const reachOf = (block: AnyBlock): Reach<any> | undefined =>
  ifClass(block, "credential")?.reach

export function propKeys(schema: Schema.Top): ReadonlySet<string> | undefined {
  const keys = new Set<string>()
  const collect = (ast: SchemaAST.AST): boolean => {
    if (ast._tag === "Objects") {
      for (const signature of ast.propertySignatures) keys.add(String(signature.name))
      return ast.indexSignatures.length === 0
    }
    if (ast._tag === "Union") return ast.types.every(collect)
    return false
  }
  return collect(SchemaAST.toEncoded(schema.ast)) ? keys : undefined
}

export const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1()

export function writtenSchema({ props, writtenChecks }: AnyBlock): AnyBlock["props"] {
  return writtenChecks === undefined ? props : props.check(...writtenChecks)
}

/**
 * What a block's checks say of its props with one added that they don't say without it.
 * Undefined where its cross checks can't run.
 */
export function refusalsOfAdding(
  props: AnyBlock["props"],
  input: Readonly<Record<string, unknown>>,
  name: string,
  value: unknown,
): ReadonlyArray<string> | undefined {
  const added = { ...input, [name]: value }
  const fields = withoutCrossChecks(props)
  if (fields !== props && Result.isFailure(Schema.decodeUnknownResult(fields)(added)))
    return undefined
  const problems = (candidate: unknown): ReadonlyArray<string> => {
    const read = Schema.decodeUnknownResult(props)(candidate, { errors: "all" })
    return Result.isFailure(read)
      ? formatIssue(read.failure.issue).issues.map(({ message }) => message)
      : []
  }
  const before = new Set(problems(input))
  return problems(added).filter((problem) => !before.has(problem))
}

export const withoutCrossChecks = (props: AnyBlock["props"]): AnyBlock["props"] => {
  const { ast } = props
  return SchemaAST.isObjects(ast) && ast.checks !== undefined
    ? Schema.make(
        new SchemaAST.Objects(
          ast.propertySignatures,
          ast.indexSignatures,
          ast.annotations,
          undefined,
          ast.encoding,
          ast.context,
          ast.encodingChecks,
        ),
      )
    : props
}
