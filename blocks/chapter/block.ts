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
