import { Result, Schema } from "effect"
import { shownPropsOf, templatedProps, viewPropsSchema } from "@runbooks/blocks-core/registry"
import type { BlockNode, ConfiguredNode } from "../../document/document.ts"
import {
  type FillSources,
  fill,
  fillJson,
  fillMarkdown,
  fillProps,
  jsonHoldsReference,
} from "../../document/fill.ts"
import { blockMarkdownTree } from "../../document/markdown.ts"
import { holdsReference } from "../../document/valueTemplate.ts"
import {
  type EncodedProps,
  descriptionTreeOf,
  markdownOf,
  ownerOf,
  pickedProps,
  propsIn,
  sentProps,
} from "../nodeReads.ts"
import type { ShownView } from "../protocol.ts"
import type { ShownHost } from "../sessionShown.ts"

interface ShownViewHost extends Pick<
  ShownHost,
  | "runbook"
  | "records"
  | "recordAt"
  | "nextRunOf"
  | "rendersOutput"
  | "mayHide"
  | "hiddenAt"
  | "fillSourcesOf"
> {}

export interface ShownViews {
  readonly shownOf: (node: BlockNode) => ShownView | undefined
}

export const makeShownView = (host: ShownViewHost): ShownViews => {
  const { runbook, records, recordAt, nextRunOf } = host
  const { rendersOutput, mayHide, hiddenAt, fillSourcesOf } = host

  const showingOf = (
    node: BlockNode,
  ):
    | {
        readonly node: ConfiguredNode
        readonly written: Schema.Json
        readonly showing: EncodedProps
      }
    | undefined => {
    if (node._tag === "Misconfigured") return undefined
    const sent = runbook().documentView.blocks[node.index]
    if (sent?._tag !== "Configured" || sent.props === undefined) return undefined
    const { block } = node
    switch (block.class) {
      case "display": {
        const asWritten = templatedProps(block, "boilerplate")
        const showing = Object.fromEntries(
          Object.entries(propsIn(sent.props)).filter(([name]) => !asWritten.includes(name)),
        )
        return { node, written: sent.props, showing }
      }
      case "form":
      case "task":
      case "credential": {
        const showing = pickedProps(sent.props, shownPropsOf(block))
        return jsonHoldsReference(showing) ? { node, written: sent.props, showing } : undefined
      }
    }
  }

  type Showing = NonNullable<ReturnType<typeof showingOf>>

  const filledProps = (
    shows: Showing,
    sources: FillSources,
  ): Result.Result<Schema.Json, unknown> => {
    const { block, props } = shows.node
    switch (block.class) {
      case "display":
        return Result.flatMap(
          fillProps(block.props, props, sources, templatedProps(block, "boilerplate")),
          ({ value }) => sentProps(block, value),
        )
      case "form":
      case "task":
      case "credential":
        return filledShownProps(shows, sources)
    }
  }

  const filledShownProps = (
    { node, written, showing }: Showing,
    sources: FillSources,
  ): Result.Result<Schema.Json, unknown> => {
    const schema = viewPropsSchema(node.block)
    if (schema === undefined) return Result.fail("no struct to pick its shown props from")
    const filled = Object.fromEntries(
      Object.entries(showing).map(([name, value]) => [name, fillJson(value, sources).value]),
    )
    return Result.map(Schema.decodeUnknownResult(schema)(filled), () => ({
      ...propsIn(written),
      ...filled,
    }))
  }

  const shownOf = (node: BlockNode): ShownView | undefined => {
    const { title, description } = node.shared
    const shows = showingOf(node)
    const hidden = mayHide(node) ? hiddenAt(node.index) : undefined
    const viewData = records.get(node.index)?.viewData?.shown
    const nextRun = nextRunOf(node)
    const nextFiles = records.get(node.index)?.nextFiles?.shown
    const mayShowFiles = nextFiles !== undefined || rendersOutput(node)
    const reads =
      (title !== undefined && holdsReference(title)) ||
      (description !== undefined && holdsReference(description)) ||
      (shows !== undefined && jsonHoldsReference(shows.showing))
    if (!reads)
      return hidden === undefined &&
        viewData === undefined &&
        nextRun === undefined &&
        !mayShowFiles
        ? undefined
        : {
            index: node.index,
            ...(hidden === true ? { hidden } : {}),
            ...(viewData === undefined ? {} : { viewData }),
            ...(nextRun === undefined ? {} : { nextRun }),
            ...(nextFiles === undefined ? {} : { nextFiles }),
          }
    const sources = fillSourcesOf(node)
    const kept = recordAt(node.index).markdownFilled
    const descriptionTree = descriptionTreeOf(
      node,
      description,
      (text) => fillMarkdown(text, sources, kept).value,
    )
    const filled = shows === undefined ? undefined : filledProps(shows, sources)
    const shownProps =
      shows === undefined || filled === undefined
        ? undefined
        : Result.getOrElse(filled, () => shows.written)
    const markdown =
      shows === undefined || filled === undefined
        ? undefined
        : markdownOf(
            ownerOf(shows.node),
            shows.node.block,
            shows.written,
            shows.node.props,
            Result.isSuccess(filled)
              ? (text) => fillMarkdown(text, sources, kept).value
              : blockMarkdownTree,
          )
    return {
      index: node.index,
      ...(title === undefined ? {} : { title: fill(title, sources).value }),
      ...(description === undefined ? {} : { description: fill(description, sources).value }),
      ...(descriptionTree === undefined ? {} : { descriptionTree }),
      ...(shownProps === undefined ? {} : { props: shownProps }),
      ...(markdown === undefined ? {} : { markdown }),
      ...(hidden === true ? { hidden } : {}),
      ...(viewData === undefined ? {} : { viewData }),
      ...(nextRun === undefined ? {} : { nextRun }),
      ...(nextFiles === undefined ? {} : { nextFiles }),
    }
  }

  return { shownOf }
}
