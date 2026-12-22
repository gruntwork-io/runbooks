import { type ComponentType, createElement, type ReactNode } from "react"
import { Option, Schema } from "effect"
import type { Rpc } from "effect/rpc"
import {
  type AnyBlock,
  type BlockTags,
  type FindingsOf,
  type PropsOf,
  type Registry,
  isAlias,
  isChooser,
  findingsSchemaOf,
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
  ShownView,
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
  readonly values?: ShownView["values"]
  readonly viewData?: ViewDataDecoded<V>
  readonly blockers?: (by: ReadonlyArray<Blocker>) => ReactNode
  readonly oneLine: (text: string) => ReactNode
  readonly instructionMode: boolean
  readonly sessionFolder?: string
  readonly assetUrl: (url: string) => string | undefined
  readonly children?: ReactNode
}

export type View<P, F = never, V = never> = ComponentType<ViewProps<P, F, V>>

export type ViewsFor<R extends Registry> = {
  readonly [T in TagsOfClass<R, "display">]: View<PropsOf<R[T]>, never, ViewDataOf<R[T]>>
} & {
  readonly [T in Exclude<BlockTags<R>, TagsOfClass<R, "display">>]?: View<
    ViewPropsOf<R[T]>,
    FindingsOf<R[T]>,
    ViewDataOf<R[T]>
  >
}

type JsonView = View<Schema.Json, Schema.Json, Schema.Json>

const unread = (what: string) => createElement("p", { className: "block-no-view" }, what)

interface Codecs<P, F, V> {
  readonly props: Schema.Codec<P, unknown>
  readonly findings: Schema.Codec<F, unknown> | undefined
  readonly viewData: Schema.Codec<V, unknown> | undefined
}

const decodedOf = <K extends string, A>(
  key: K,
  json: unknown,
  decode: ((json: unknown) => Option.Option<A>) | undefined,
): Option.Option<{ readonly [_ in K]?: A }> =>
  json === undefined || decode === undefined
    ? Option.some({})
    : Option.map(decode(json), (value) => ({ [key]: value }) as { readonly [_ in K]?: A })

function fromJson<P, F, V>(tag: string, codecs: Codecs<P, F, V>, Own: View<P, F, V>): JsonView {
  const decode = Schema.decodeUnknownOption(codecs.props)
  const decodeFindings =
    codecs.findings === undefined ? undefined : Schema.decodeUnknownOption(codecs.findings)
  const decodeData =
    codecs.viewData === undefined ? undefined : Schema.decodeUnknownOption(codecs.viewData)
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
    const shown: ViewDataDecoded<V> | undefined =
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

export function viewsFromJson<R extends Registry>(blocks: R, own: ViewsFor<R>): JsonViews {
  return Object.fromEntries(
    Object.entries<View<any, any, any>>(own).flatMap(([tag, Own]) => {
      const entry = Object.hasOwn(blocks, tag) ? blocks[tag] : undefined
      if (entry === undefined || isAlias(entry)) return []
      const drawn = (key: string, block: AnyBlock): ReadonlyArray<readonly [string, JsonView]> => {
        const schema = viewPropsSchema(block)
        return schema === undefined
          ? []
          : [
              [
                key,
                fromJson(
                  tag,
                  {
                    props: schema,
                    findings: findingsSchemaOf(block),
                    viewData: viewDataOf(block)?.schema,
                  },
                  Own,
                ),
              ],
            ]
      }
      return isChooser(entry)
        ? entry.variants.flatMap((variant) =>
            drawn(variantViewKey({ block: tag, class: variant.class }), variant),
          )
        : drawn(tag, entry)
    }),
  )
}

export const views = viewsFromJson(registry, ownViews)
