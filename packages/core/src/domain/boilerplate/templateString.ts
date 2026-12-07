/**
 * Whether an input value is a Go-template expression, which the main process
 * resolves against the other inputs before rendering (holdsOf in
 * engine/form.ts).
 *
 * The form (web/) uses the same test to decide which values it shows as
 * linked tokens, so a value shown as linked is exactly one main resolves. The
 * renderer bundles this module directly, so it must stay free of imports.
 */

/**
 * Where the first Go-template expression in `text` starts, or -1: the first
 * `{{` with a `}}` after it, which may be on a later line. A `}}` after a
 * later `{{` is after the first one too, so the text's last `}}` decides,
 * and no `{{` is matched to a `}}` by a scan of its own.
 */
export function templateExpressionAt(text: string): number {
  const open = text.indexOf("{{")
  return open >= 0 && text.lastIndexOf("}}") >= open + 2 ? open : -1
}

export function isTemplateString(v: unknown): boolean {
  return typeof v === "string" && templateExpressionAt(v) >= 0
}
