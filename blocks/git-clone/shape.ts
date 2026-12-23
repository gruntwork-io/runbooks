import { Schema } from "effect"
import { CloneFindings } from "./findings.ts"

export const gitCloneShape = {
  class: "task",
  props: Schema.Struct({}),
  findings: CloneFindings,
} as const
