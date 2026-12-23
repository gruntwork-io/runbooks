import { defineDisplay } from "@runbooks/blocks-core/contract"
import { AdmonitionProps } from "./shape.ts"

export const admonition = defineDisplay({
  name: "Admonition",
  since: "0.1.0",
  class: "display",
  props: AdmonitionProps,
  children: { kind: "markdown" },
  references: {},
  shown: { markdown: ["title", "description"] },
})
