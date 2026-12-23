import { type ComponentType, createElement, type ReactNode } from "react"
import { type Array as Arr, Option, Schema } from "effect"
import type { Rpc } from "effect/rpc"
import {
  blocksOf,
  type BlockTags,
  type FindingsOf,
  findingsSchemaOf,
  isAlias,
  type PropsOf,
  type Registry,
  type TagsOfClass,
  type ViewDataOf,
  viewDataOf,
  type ViewPropsOf,
  viewPropsSchema,
} from "@runbooks/blocks-core/registry"
import type { BlockClass, NestedMarkdownKey, StringPropOf } from "@runbooks/blocks-core/contract"
import type { Blocker, BlockStatus } from "@runbooks/blocks-core/status"
import type {
  AcceptNextFiles,
  ActOnCredential,
  Answer,
  CancelBlock,
  FieldView,
  KeepNextFiles,
  ResetBlock,
  RunBlock,
  SetValues,
  ViewDataDecoded,
} from "@runbooks/core/protocol"
import type { Lookup } from "@runbooks/ui/lookup"
import * as registry from "./index.ts"
import * as ownViews from "./views.ts"

type ViewRpc =
  | typeof RunBlock
  | typeof CancelBlock
  | typeof ResetBlock
  | typeof SetValues
  | typeof ActOnCredential
  | typeof AcceptNextFiles
  | typeof KeepNextFiles

type Requested = ViewRpc extends infer R
  ? R extends ViewRpc
    ? { readonly _tag: Rpc.Tag<R> } & Omit<Rpc.Payload<R>, "session" | "block">
    : never
  : never

type Reply = Extract<Answer, { readonly subject: string }>

export type ViewRequest = Requested extends infer Q
  ? Q extends { readonly _tag: "RunBlock" }
    ? Omit<Q, "answer"> & { readonly answer?: Reply }
    : Q
  : never

export interface Hidden {
  readonly has: (key: string) => boolean
  readonly hide: (key: string) => void
  readonly notKept: (key: string) => string | undefined
}

export interface ViewProps<P, F = never, V = never> {
  readonly props: P
  readonly markdown: Readonly<Partial<Record<StringPropOf<P> | NestedMarkdownKey<P>, ReactNode>>>
  readonly status: BlockStatus | undefined
  readonly findings?: F
  readonly act: (request: ViewRequest) => void
  readonly lookup: Lookup
  readonly slot: (
    field: string,
    content: {
      readonly node?: ReactNode
      readonly placeholder?: string
      readonly options?: ReadonlyArray<string>
    },
  ) => ReactNode
  readonly sectionSlot: (section: string, content: { readonly node?: ReactNode }) => ReactNode
  readonly hidden: Hidden
  readonly fields?: ReadonlyArray<FieldView>
  readonly viewData?: ViewDataDecoded<V>
  readonly blockers?: (by: ReadonlyArray<Blocker>) => ReactNode
  readonly oneLine: (text: string) => ReactNode
  readonly instructionMode: boolean
  readonly sessionFolder?: string
  readonly assetUrl: (url: string) => string | undefined
  readonly children?: ReactNode
}

export type View<P, F = never, V = never> = ComponentType<ViewProps<P, F, V>>

export interface ViewShape {
  readonly class: BlockClass
  readonly props: Schema.Codec<any, unknown>
  readonly findings?: Schema.Codec<any, unknown>
  readonly viewData?: Schema.Codec<any, unknown>
}

type Shapes = Arr.NonEmptyReadonlyArray<ViewShape>

export interface Shaped<L extends Shapes = Shapes> {
  readonly shapes: L
}

type PropsRead<S> = S extends { readonly props: Schema.Codec<infer P, unknown> } ? P : never
type FindingsRead<S> = S extends { readonly findings: Schema.Codec<infer F, unknown> } ? F : never
type ViewDataRead<S> = S extends { readonly viewData: Schema.Codec<infer V, unknown> } ? V : never

type KeysOf<P> = P extends unknown ? keyof P : never
type PropsTaken<C> = C extends (given: infer G) => ReactNode
  ? G extends { readonly props?: infer P }
    ? P
    : never
  : never
type NothingBeside<K> = [K] extends [never] ? unknown : { readonly itsShapeLacks: K }

type TakesItsShapes<O> = {
  readonly [T in keyof O]: O[T] extends Shaped<infer L>
    ? View<PropsRead<L[number]>, FindingsRead<L[number]>, ViewDataRead<L[number]>> &
        NothingBeside<Exclude<KeysOf<PropsTaken<O[T]>>, KeysOf<PropsRead<L[number]>>>>
    : O[T]
}

export type ViewsFor<R extends Registry> = {
  readonly [T in TagsOfClass<R, "display">]: Partial<Shaped> &
    View<PropsOf<R[T]>, never, ViewDataOf<R[T]>>
} & {
  readonly [T in Exclude<BlockTags<R>, TagsOfClass<R, "display">>]?: Partial<Shaped> &
    View<ViewPropsOf<R[T]>, FindingsOf<R[T]>, ViewDataOf<R[T]>>
}

type JsonView = View<Schema.Json, Schema.Json, Schema.Json>

const unread = (what: string) => createElement("p", { className: "block-no-view" }, what)

const decodedOf = <K extends string, A>(
  key: K,
  json: unknown,
  decode: ((json: unknown) => Option.Option<A>) | undefined,
): Option.Option<{ readonly [_ in K]?: A }> =>
  json === undefined || decode === undefined
    ? Option.some({})
    : Option.map(decode(json), (value) => ({ [key]: value }) as { readonly [_ in K]?: A })

function fromJson(tag: string, shape: ViewShape, Own: View<any, any, any>): JsonView {
  const decode = Schema.decodeUnknownOption(shape.props)
  const decodeFindings =
    shape.findings === undefined ? undefined : Schema.decodeUnknownOption(shape.findings)
  const decodeData =
    shape.viewData === undefined ? undefined : Schema.decodeUnknownOption(shape.viewData)
  return function Decoded({
    props,
    findings: found,
    viewData,
    ...rest
  }: ViewProps<Schema.Json, Schema.Json, Schema.Json>) {
    const decoded = decode(props)
    if (Option.isNone(decoded)) return unread(`The window can't read the props of <${tag}>.`)
    const findings = decodedOf("findings", found, decodeFindings)
    if (Option.isNone(findings))
      return unread(`The window can't read what <${tag}>'s latest run found.`)
    const read = viewData?._tag === "Read" ? viewData.data : undefined
    const data = decodedOf("data", read, decodeData)
    if (Option.isNone(data)) return unread(`The window can't read what <${tag}> read for its view.`)
    const { data: decodedData } = data.value
    const shown: ViewDataDecoded<unknown> | undefined =
      viewData?._tag !== "Read"
        ? viewData
        : decodedData === undefined
          ? undefined
          : { _tag: "Read", data: decodedData }
    return createElement(Own, {
      ...rest,
      props: decoded.value,
      ...findings.value,
      ...(shown === undefined ? {} : { viewData: shown }),
    })
  }
}

export type JsonViews = Readonly<Partial<Record<string, JsonView>>>

export const variantViewKey = (block: {
  readonly block: string
  readonly class: BlockClass
}): string => `${block.block} ${block.class}`

const shapesOf = (blocks: Registry, tag: string): ReadonlyArray<ViewShape> =>
  blocksOf(blocks, tag).flatMap((block) => {
    const props = viewPropsSchema(block)
    if (props === undefined) return []
    const findings = findingsSchemaOf(block)
    const viewData = viewDataOf(block)?.schema
    return [
      {
        class: block.class,
        props,
        ...(findings === undefined ? {} : { findings }),
        ...(viewData === undefined ? {} : { viewData }),
      },
    ]
  })

export function viewsFromJson<R extends Registry, O extends ViewsFor<R>>(
  blocks: R,
  own: O & TakesItsShapes<O>,
): JsonViews {
  return Object.fromEntries(
    Object.entries<Partial<Shaped> & View<any, any, any>>(own).flatMap(([tag, Own]) => {
      const entry = Object.hasOwn(blocks, tag) ? blocks[tag] : undefined
      if (entry === undefined || isAlias(entry)) return []
      const shapes = Own.shapes ?? shapesOf(blocks, tag)
      return shapes.map((shape) => [
        shapes.length === 1 ? tag : variantViewKey({ block: tag, class: shape.class }),
        fromJson(tag, shape, Own),
      ])
    }),
  )
}

export const views = viewsFromJson(registry, ownViews)
