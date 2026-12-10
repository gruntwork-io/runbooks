/**
 * Chapter: a part of a long runbook, named by its `title`, whose content is
 * the markdown and blocks written inside it. The blocks inside it are the
 * runbook's as much as any: their ids, values, outputs and progress steps
 * are shared with the whole runbook.
 *
 * - It is a page of the runbook (`page`), whose noun is "chapter": in a
 *   runbook with two or more, the window shows one at a time, with the
 *   chapter bar, Contents and links to the previous and next chapters.
 *   Content outside every chapter shows with each.
 * - It is written at the top of the runbook: one inside another block or
 *   chapter is a configuration error (`nestedPage`), its content shown
 *   where it is.
 */
import { Schema } from "effect"
import { defineDisplay, requiredTitle } from "@runbooks/blocks-core/contract"

const ChapterProps = Schema.Struct({
  title: requiredTitle('name the chapter, such as title="Deploy"').annotate({
    description:
      'The chapter\'s name, in plain text, which the chapter bar and Contents show. One without it, or with a blank one, is a configuration error, and the chapter is named by its number, such as "Chapter 2". It can read inputs and outputs, as `{{ .inputs.name }}`.',
  }),
})
export type ChapterProps = typeof ChapterProps.Type

export const chapter = defineDisplay({
  name: "Chapter",
  since: "0.28.0",
  class: "display",
  props: ChapterProps,
  children: { kind: "markdown" },
  references: {},
  runbookFiles: () => [],
  provides: [],
  effects: [],
  page: { noun: "chapter" },
})
