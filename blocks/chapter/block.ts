import { defineDisplay } from "@runbooks/blocks-core/contract"
import { ChapterProps } from "./shape.ts"

export const chapter = defineDisplay({
  name: "Chapter",
  since: "0.28.0",
  class: "display",
  props: ChapterProps,
  children: { kind: "markdown" },
  references: {},
  page: { noun: "chapter" },
})
