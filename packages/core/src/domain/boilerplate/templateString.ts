export function templateExpressionAt(text: string): number {
  const open = text.indexOf("{{")
  return open >= 0 && text.lastIndexOf("}}") >= open + 2 ? open : -1
}

export function isTemplateString(v: unknown): boolean {
  return typeof v === "string" && templateExpressionAt(v) >= 0
}
