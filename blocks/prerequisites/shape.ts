import { Schema } from "effect"
import { CheckFindings } from "./results.ts"
import { ToolListYaml } from "./toolList.ts"

export const prerequisitesShape = {
  class: "task",
  props: Schema.Struct({ yaml: ToolListYaml }),
  findings: CheckFindings,
} as const
