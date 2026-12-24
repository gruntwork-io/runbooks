import { Effect } from "effect"
import {
  defineChooser,
  defineDisplay,
  defineForm,
  type PassedViewData,
} from "@runbooks/blocks-core/contract"
import type { FormSpec } from "@runbooks/blocks-core/form"
import { IframeFormProps, IframePageProps, type IframeProps, PageValues } from "./shape.ts"

const passedToPage: PassedViewData<IframeProps, PageValues> = {
  schema: PageValues,
  passes: (p) => p.src.kind === "assets",
  pass: (_p, values) => values,
}

export const iframePage = defineDisplay({
  name: "Iframe",
  since: "0.24.0",
  class: "display",
  props: IframePageProps,
  children: { kind: "none" },
  references: {},
  outputsProp: (p) => (p.src.kind === "assets" ? "outputs" : undefined),
  viewData: passedToPage,
})

const formOf = (p: IframeFormProps): FormSpec => ({
  fields: p.outputs.map((name) => ({
    name,
    type: "string",
    description: "",
    required: true,
    validations: [],
    sensitive: false,
    locked: false,
    hidden: false,
    setBy: "view",
  })),
  sections: [],
})

export const iframeForm = defineForm({
  name: "Iframe",
  since: "0.24.0",
  class: "form",
  props: IframeFormProps,
  children: { kind: "none" },
  references: {},
  outputsProp: () => "outputs",
  outputs: (p) => Object.fromEntries(p.outputs.map((name) => [name, { field: name }])),
  fields: (p) => Effect.succeed(formOf(p)),
  shown: { props: ["src", "title", "height", "outputs"] },
  viewData: passedToPage,
})

export const iframe = defineChooser({
  name: "Iframe",
  since: "0.24.0",
  variants: [iframePage, iframeForm],
  choose: (written) =>
    Array.isArray(written["outputs"]) && written["outputs"].length > 0 ? iframeForm : iframePage,
})
