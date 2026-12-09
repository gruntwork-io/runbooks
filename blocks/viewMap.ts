/**
 * The view map: MDX tag to the React component that draws a block, and what
 * a view gets. Only the app loads it. The views are blocks/views.ts, one
 * line per view, which this file reads as a namespace. Their type comes
 * from the registry: a view with the wrong props fails the build, and so
 * does a display block with no view, since that class has no default. Form,
 * task and credential blocks without one get their class's view. A form's
 * or a task's own view takes the place of its markdown children, and its
 * class's view still draws below it: a form's fields and actions, a task's
 * fields, actions, log and outputs.
 *
 * The engine sends a block's props as JSON (`DocumentBlock.props`), so the map
 * the frame draws from gives each view its props decoded with its block's
 * own schema (`viewsFromJson`), and what its block's latest run found and
 * what it read for its view, each decoded with its block's schema for it.
 * A view gets a display block's every prop, and of another block's only
 * those it shows (`ShownProps`), filled, but a display block's `asWritten`
 * props as written: its type is its block's (`ViewPropsOf`), and its
 * decode keeps only those.
 */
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
  ActOnCredential,
  Answer,
  CancelBlock,
  FieldView,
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

/** Each command a view sends, as a view sends it. */
type Requested = ViewRpc extends infer R
  ? R extends ViewRpc
    ? { readonly _tag: Rpc.Tag<R> } & Omit<Rpc.Payload<R>, "session" | "block">
    : never
  : never

/** An answer to the question the window shows, naming what it is about. */
type Reply = Extract<Answer, { readonly subject: string }>

/**
 * What a view may ask the engine for. The frame adds the session and the
 * block. A run's answer to its block's question is a reply to the
 * question the window shows, naming its subject (`Reply`), never an
 * answer sent ahead, for a question no one saw.
 */
export type ViewRequest = Requested extends infer Q
  ? Q extends { readonly _tag: "RunBlock" }
    ? Omit<Q, "answer"> & { readonly answer?: Reply }
    : Q
  : never

/**
 * What the person asked the block's runbook not to show again, by key, as a
 * note's "Don't show me this again" asks. It lasts across launches, and a
 * key hides only in the runbook it was hidden in. A view that hides itself
 * also stops drawing itself, unless the window could not keep the hide
 * (`notKept`): then it says so.
 */
export interface Hidden {
  readonly has: (key: string) => boolean
  readonly hide: (key: string) => void
  /** Why the window could not keep `key` hidden past this run, once it tried; else undefined. */
  readonly notKept: (key: string) => string | undefined
}

/**
 * What a block's view gets. `F` is what its block's runs find
 * (`TaskBlock.findings`), and `V` what it reads for its view
 * (`ViewData`): each never for a block that has none.
 */
export interface ViewProps<P, F = never, V = never> {
  readonly props: P
  /**
   * Each of its markdown props (`DisplayBlock.markdown`, or those of the
   * props it shows: `ShownProps.markdown`) that has a tree, and each
   * markdown text nested in a prop it shows (`ShownProps.nestedMarkdown`)
   * under its `nestedMarkdownKey`, rendered by the window's walk inline,
   * its paragraphs unwrapped, as today's app's `InlineMarkdown` draws
   * them. A view draws the text from `props` where this has none.
   */
  readonly markdown: Readonly<Partial<Record<StringPropOf<P> | NestedMarkdownKey<P>, ReactNode>>>
  /** Absent for a display block, which has no lifecycle. */
  readonly status: BlockStatus | undefined
  /**
   * What the block's latest run found (`TaskBlock.findings`), decoded with
   * its block's schema, once the run has ended, a failed one's too
   * (`BlockView.findings`). Absent while it runs, before its first run,
   * after a reset, and for a block that finds nothing, but for a block
   * that folds its form (`TaskFold`): a run started while it is folded,
   * as one the view starts from what it drew there, keeps the findings it
   * was folded for until that run ends, with `status` Running.
   */
  readonly findings?: F
  readonly act: (request: ViewRequest) => void
  /**
   * Asks the block's lookup (`TaskBlock.lookup`) `request`, as JSON its
   * schema decodes, for a person's choice: `done` gets what came of it,
   * once. The function it returns stops the ask, as the view does when its
   * choice moves on: `done` is not called after it. A block with no
   * lookup, or an untrusted session, is a `Failed` that says so.
   */
  readonly lookup: Lookup
  /**
   * What the view draws in the block's own form: `node` under the field
   * `field`, `placeholder` in its empty box, and for a list field the
   * names `options` it is chosen from, for as long as this is drawn. An
   * empty `options` says there is none to choose from, which is not the
   * same as giving none. The view bounds them: the window keeps the list
   * as given, with no cap on its length, no dropping of a name given
   * twice, and no marking of one that holds a character a reader doesn't
   * see. A view that takes the names from a host, as a lookup's reply does,
   * caps them, drops repeats and blanks, and whatever draws a name marks it
   * (`markedOneLine`). Nothing until the form has drawn the field, and for a
   * block with no form.
   */
  readonly slot: (
    field: string,
    content: {
      readonly node?: ReactNode
      readonly placeholder?: string
      readonly options?: ReadonlyArray<string>
    },
  ) => ReactNode
  /**
   * What the view draws after the section `section` of the block's own
   * form, outside the section's fold: `node` shows whether the section is
   * open or folded, for as long as this is drawn. Apart from `slot`, which
   * names a field: a field and a section of one name do not collide.
   * Nothing until the form has drawn the section, for a section the form
   * does not have, and for a block with no form.
   */
  readonly sectionSlot: (section: string, content: { readonly node?: ReactNode }) => ReactNode
  readonly hidden: Hidden
  /**
   * A form's fields, or a task's own form's, as the engine has them
   * (`BlockView.fields`), which the frame draws below the view too: the
   * view sets them with `SetValues`. Absent for a block with no form, and
   * until they are read.
   */
  readonly fields?: ReadonlyArray<FieldView>
  /**
   * The values of the forms the block's `inputsId` names, for a block
   * whose `viewValues(props)` is true, as the engine last sent them
   * (`ShownView.values`): a sensitive one is `<redacted>`. Absent for any
   * other block, and for one that reads no form.
   */
  readonly values?: ShownView["values"]
  /**
   * What the block reads for its view (`viewData` in the block contract),
   * as the engine has it now (`ShownView.viewData`), a `Read`'s data
   * decoded with its block's schema: the folders DirPicker picks from, or
   * the file TemplateInline renders. Absent before trust, so a view that
   * declares it says what trust gives it, and for a block that declares
   * none.
   */
  readonly viewData?: ViewDataDecoded<V>
  /**
   * The blocks `by` names, drawn as the frame draws a blocked block's
   * "Waiting for:" list: each a link to its frame that shows its page and
   * scrolls to it, and what the block waits for it to do. For a view that
   * says what something of its own waits for, as view data's `Waiting`
   * does. The frame binds it to the blocks on the page.
   */
  readonly blockers?: (by: ReadonlyArray<Blocker>) => ReactNode
  /**
   * `text` meant as one line, such as a path the runbook names, drawn as
   * the window draws one (app-renderer's `ScriptText`, `oneLine`): each
   * invisible character, tab and line break a mark that names it, so none
   * reorders or hides what the view shows. A tooltip has no marks to draw:
   * it says `markedOneLine(text)`.
   */
  readonly oneLine: (text: string) => ReactNode
  /**
   * Whether the window is in instruction mode (`Settings.instructionMode`),
   * where it runs nothing and asks for no trust. A view that would ask the
   * person to trust the runbook, or to act, says instead what to do by
   * hand.
   */
  readonly instructionMode: boolean
  /**
   * The session's own folder, its working folder, as an absolute path: where
   * a clone goes and where a script starts. The window reads it once as it
   * follows the session (`GetSessionFolder`), so it is absent until then and
   * for a page that follows no session. A view that says where something
   * goes in the folder says `session/<its path>` and gives this whole on
   * hover, as the window shows each path in it.
   */
  readonly sessionFolder?: string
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

export type View<P, F = never, V = never> = ComponentType<ViewProps<P, F, V>>

/**
 * The views a registry needs: one for each display block, and any others,
 * each with the props its block's view gets (`ViewPropsOf`), what its
 * runs find (`FindingsOf`) and what it reads for its view (`ViewDataOf`).
 */
export type ViewsFor<R extends Registry> = {
  readonly [T in TagsOfClass<R, "display">]: View<PropsOf<R[T]>, never, ViewDataOf<R[T]>>
} & {
  readonly [T in Exclude<BlockTags<R>, TagsOfClass<R, "display">>]?: View<
    ViewPropsOf<R[T]>,
    FindingsOf<R[T]>,
    ViewDataOf<R[T]>
  >
}

/**
 * A view the frame draws with the JSON the engine sends: its props, what
 * its block's latest run found, and what it read for its view.
 */
type JsonView = View<Schema.Json, Schema.Json, Schema.Json>

/** A line in a block's place that says what of the engine's JSON the window can't read. */
const unread = (what: string) => createElement("p", { className: "block-no-view" }, what)

/** What a block's schemas for its view decode: its props, its runs' findings, its view data. */
interface Codecs<P, F, V> {
  readonly props: Schema.Codec<P, unknown>
  readonly findings: Schema.Codec<F, unknown> | undefined
  readonly viewData: Schema.Codec<V, unknown> | undefined
}

/**
 * `json` decoded by `decode`, under `key`: nothing for absent JSON, or for
 * a schema the block has none of; None for JSON it can't read.
 */
const decodedOf = <K extends string, A>(
  key: K,
  json: unknown,
  decode: ((json: unknown) => Option.Option<A>) | undefined,
): Option.Option<{ readonly [_ in K]?: A }> =>
  json === undefined || decode === undefined
    ? Option.some({})
    : Option.map(decode(json), (value) => ({ [key]: value }) as { readonly [_ in K]?: A })

/**
 * `Own` drawing from JSON props, from what its block's latest run found,
 * and from a `Read` of its view data, each decoded with its block's
 * schema for it (`codecs`). The engine encoded each with the same schema,
 * so they decode; JSON that does not would be a bug in the block, so it
 * draws a line that says so in the block's place.
 */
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
    // Only a `Read` holds the block's data; each other state is the engine's own.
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

/** A view map the frame draws from: by block name, and for a chooser's variant, by its name and class (`variantViewKey`). */
export type JsonViews = Readonly<Partial<Record<string, JsonView>>>

/**
 * The key a chooser's variant's view is under, by the block's name and
 * class as the document names it: one per class, as each variant decodes
 * its own props. Any other block's view is under its name, so the frame
 * looks a block up under this, then under its name.
 */
export const variantViewKey = (block: {
  readonly block: string
  readonly class: BlockClass
}): string => `${block.block} ${block.class}`

/**
 * The map the frame draws from: each of `own`'s views behind the decode of
 * the props its block's view gets (`viewPropsSchema`), by tag, and a
 * chooser's view once for each variant, behind that variant's decode. The
 * frame looks a view up by its block's name and class (`variantViewKey`), and an
 * alias's block has its block's name, so only a tag that names a block or a
 * chooser keeps its view, as `ViewsFor` has no slot for an alias. A block
 * whose shown props cannot be picked, which `registryProblems` names, keeps
 * none.
 */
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
