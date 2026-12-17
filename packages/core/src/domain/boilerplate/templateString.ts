import { actionSpans } from "../../document/valueTemplate.ts"

export function templateExpressionAt(text: string): number {
  for (const span of actionSpans(text)) if (span._tag === "Action") return span.start
  return -1
}

export function isTemplateString(v: unknown): boolean {
  return typeof v === "string" && templateExpressionAt(v) >= 0
}

export const holdsBraces = (text: string): boolean => !actionSpans(text).next().done
