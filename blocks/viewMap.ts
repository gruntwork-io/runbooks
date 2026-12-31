import { type ComponentType, createElement, type ReactNode } from "react"
import { type Array as Arr, Option, Schema } from "effect"
import type { Rpc } from "effect/rpc"
import type {
  BlockTags,
  FindingsOf,
  PropsOf,
  Registry,
  TagsOfClass,
  ViewDataOf,
  ViewPropsOf,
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
import type { RowButton } from "@runbooks/ui/step-button"
import type * as registry from "./index.ts"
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
  /** `next` is sent only once `request` was taken. */
  readonly act: (request: ViewRequest, next?: ViewRequest) => void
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
  /** Draws these words as the step's result line, in the frame's place for it. None for null. `busy`: the view is at work, with no run. */
  readonly resultLine: (words: ReactNode, busy?: boolean) => ReactNode
  readonly belowLine: (content: ReactNode) => ReactNode
  readonly rowButton: (button: RowButton) => ReactNode
  readonly hidden: Hidden
  readonly fields?: ReadonlyArray<FieldView>
  readonly locked?: boolean
  readonly viewData?: ViewDataDecoded<V>
  readonly blockers?: (by: ReadonlyArray<Blocker>) => ReactNode
  readonly oneLine: (text: string) => ReactNode
  /** What a button that the view draws itself is heard as, from the word on it. `rowButton` does it by itself. */
  readonly heard: (word: string) => string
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
    : never
}

export type ViewsFor<R extends Registry> = {
  readonly [T in TagsOfClass<R, "display">]: Shaped & View<PropsOf<R[T]>, never, ViewDataOf<R[T]>>
} & {
  readonly [T in Exclude<BlockTags<R>, TagsOfClass<R, "display">>]?: Shaped &
    View<ViewPropsOf<R[T]>, FindingsOf<R[T]>, ViewDataOf<R[T]>>
}

type JsonView = View<Schema.Json, Schema.Json, Schema.Json>

const unread = (what: string) => createElement("p", { className: "block-no-view" }, what)

const decodedOf = (
  json: unknown,
  decode: ((json: unknown) => Option.Option<unknown>) | undefined,
): Option.Option<unknown> =>
  json === undefined || decode === undefined ? Option.some(undefined) : decode(json)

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
    const findings = decodedOf(found, decodeFindings)
    if (Option.isNone(findings))
      return unread(`The window can't read what <${tag}>'s latest run found.`)
    const read = viewData?._tag === "Read" ? viewData.data : undefined
    const data = decodedOf(read, decodeData)
    if (Option.isNone(data)) return unread(`The window can't read what <${tag}> read for its view.`)
    const shown: ViewDataDecoded<unknown> | undefined =
      viewData?._tag !== "Read"
        ? viewData
        : data.value === undefined
          ? undefined
          : { _tag: "Read", data: data.value }
    return createElement(Own, {
      ...rest,
      props: decoded.value,
      ...(findings.value === undefined ? {} : { findings: findings.value }),
      ...(shown === undefined ? {} : { viewData: shown }),
    })
  }
}

export type JsonViews = Readonly<Partial<Record<string, JsonView>>>

export const variantViewKey = (block: {
  readonly block: string
  readonly class: BlockClass
}): string => `${block.block} ${block.class}`

export const viewsFromJson = <O extends Readonly<Record<string, Shaped>>>(
  own: O & TakesItsShapes<O>,
): JsonViews =>
  Object.fromEntries(
    Object.entries(own as Record<string, Shaped & View<any, any, any>>).flatMap(([tag, Own]) =>
      Own.shapes.map((shape) => [
        Own.shapes.length === 1 ? tag : variantViewKey({ block: tag, class: shape.class }),
        fromJson(tag, shape, Own),
      ]),
    ),
  )

export const views = viewsFromJson(ownViews satisfies ViewsFor<typeof registry>)
