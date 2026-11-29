/**
 * The view map: MDX tag to the React component that draws a block. A block's
 * View.tsx exports its entry, `view`, under its tag, which this file imports
 * and spreads into the map: one import per view. Only the app loads it. Its
 * type comes from the registry: a view for a tag the registry lacks, or with
 * the wrong props, fails the build, and so does a display block with no
 * view, since that class has no default. Form, task and credential blocks
 * without one get their class's view. A form's or a task's own view takes
 * the place of its markdown children, and its class's view still draws
 * below it: a form's fields and actions, a task's fields, actions, log and
 * outputs.
 *
 * The engine sends a block's props as JSON (`DocumentBlock.props`), so the map
 * the frame draws from gives each view its props decoded with its block's
 * own schema (`viewsFromJson`). A view gets a display block's every prop, and
 * of another block's only those it shows (`ShownProps`), filled: its type
 * is its block's (`ViewPropsOf`), and its decode keeps only those.
 */
import { type ComponentType, createElement, type ReactNode } from "react"
import { Option, Schema } from "effect"
import type { Rpc } from "effect/rpc"
import {
  type BlockTags,
  type PropsOf,
  type Registry,
  isAlias,
  type TagsOfClass,
  type ViewPropsOf,
  viewPropsSchema,
} from "@runbooks/blocks-core/registry"
import type { StringPropOf } from "@runbooks/blocks-core/contract"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import type {
  ActOnCredential,
  CancelBlock,
  FieldView,
  FolderView,
  ResetBlock,
  RunBlock,
  SetValues,
} from "@runbooks/core/protocol"
import { view as admonition } from "./admonition/View.tsx"
import { view as chapter } from "./chapter/View.tsx"
import { view as dirPicker } from "./dir-picker/View.tsx"
import { view as finish } from "./finish/View.tsx"
import { view as iframe } from "./iframe/View.tsx"
import * as registry from "./index.ts"

type ViewRpc =
  | typeof RunBlock
  | typeof CancelBlock
  | typeof ResetBlock
  | typeof SetValues
  | typeof ActOnCredential

/** What a view may ask the engine for. The frame adds the session and the block. */
export type ViewRequest = ViewRpc extends infer R
  ? R extends ViewRpc
    ? { readonly _tag: Rpc.Tag<R> } & Omit<Rpc.Payload<R>, "session" | "block">
    : never
  : never

/**
 * What the person asked the block's runbook not to show again, by key, as a
 * note's "Don't show me this again" asks. It lasts across launches, and a
 * key hides only in the runbook it was hidden in. The window may not keep a
 * hide, so a view that hides itself also stops drawing itself.
 */
export interface Hidden {
  readonly has: (key: string) => boolean
  readonly hide: (key: string) => void
}

export interface ViewProps<P> {
  readonly props: P
  /**
   * Each of its markdown props (`DisplayBlock.markdown`, or those of the
   * props it shows: `ShownProps.markdown`) that has a tree, rendered by the
   * window's walk inline, its paragraphs unwrapped, as today's app's
   * `InlineMarkdown` draws them. A view draws the prop's text from `props`
   * where this has none.
   */
  readonly markdown: Readonly<Partial<Record<StringPropOf<P>, ReactNode>>>
  /** Absent for a display block, which has no lifecycle. */
  readonly status: BlockStatus | undefined
  readonly act: (request: ViewRequest) => void
  readonly hidden: Hidden
  /**
   * A form's fields, as the engine has them (`BlockView.fields`), which the
   * frame draws below the view too: a form's view sets them with
   * `SetValues`. Absent for a block of another class, and until they are
   * read.
   */
  readonly fields?: ReadonlyArray<FieldView>
  /** A form's folders (`FormBlock.folders`), once the engine listed them. */
  readonly folders?: FolderView
  /**
   * The URL main serves the file `url` names in the runbook's assets/
   * folder at, for the block's session, or undefined when it names none:
   * the core's `assetUrl` (packages/core/src/document/assetUrl.ts),
   * bound to the session by the frame. A block that takes a path in
   * assets/ checks it with the same rule (`assetPath`), so its view gets a
   * URL for each path its props hold.
   */
  readonly assetUrl: (url: string) => string | undefined
  /**
   * The block's markdown children, rendered. The frame draws them only
   * through the view, which draws them where it chooses, or not at all,
   * except in instruction mode, where a task's or a credential block's view
   * is not drawn and the frame draws its children above its instruction.
   */
  readonly children?: ReactNode
}

export type View<P> = ComponentType<ViewProps<P>>

/**
 * The views a registry needs: one for each display block, and any others,
 * each with the props its block's view gets (`ViewPropsOf`).
 */
export type ViewsFor<R extends Registry> = {
  readonly [T in TagsOfClass<R, "display">]: View<PropsOf<R[T]>>
} & {
  readonly [T in Exclude<BlockTags<R>, TagsOfClass<R, "display">>]?: View<ViewPropsOf<R[T]>>
}

/** A view the frame draws with the JSON the engine sends. */
type JsonView = View<Schema.Json>

/**
 * `Own` drawing from JSON props, decoded with `schema`. The engine encoded
 * them with the same schema, so they decode; props that do not would be a
 * bug in the block, so it draws a line that says so in the block's place.
 */
function fromJson<P>(tag: string, schema: Schema.Codec<P, unknown>, Own: View<P>): JsonView {
  const decode = Schema.decodeUnknownOption(schema)
  return function Decoded({ props, ...rest }: ViewProps<Schema.Json>) {
    return Option.match(decode(props), {
      onNone: () =>
        createElement(
          "p",
          { className: "block-no-view" },
          `The window can't read the props of <${tag}>.`,
        ),
      onSome: (decoded) => createElement(Own, { ...rest, props: decoded }),
    })
  }
}

/**
 * The map the frame draws from: each of `own`'s views behind the decode of
 * the props its block's view gets (`viewPropsSchema`), by tag. The frame
 * looks a view up by its block's name, which an alias's block has too, so
 * only a tag that names a block keeps its view, as `ViewsFor` has no slot
 * for an alias. A block whose shown props cannot be picked, which
 * `registryProblems` names, keeps none.
 */
export function viewsFromJson<R extends Registry>(
  blocks: R,
  own: ViewsFor<R>,
): Readonly<Partial<Record<string, JsonView>>> {
  return Object.fromEntries(
    Object.entries<View<any>>(own).flatMap(([tag, Own]) => {
      const entry = Object.hasOwn(blocks, tag) ? blocks[tag] : undefined
      const schema = entry === undefined || isAlias(entry) ? undefined : viewPropsSchema(entry)
      return schema === undefined ? [] : [[tag, fromJson(tag, schema, Own)]]
    }),
  )
}

export const views = viewsFromJson(registry, {
  ...admonition,
  ...chapter,
  ...dirPicker,
  ...finish,
  ...iframe,
})
