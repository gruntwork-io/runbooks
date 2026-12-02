/**
 * Whether `{{ if }}` takes its branch for a value, as Go's text/template
 * decides: false, 0, a missing value, and an empty string, list or map are
 * false, and everything else is true.
 *
 * The app renders scripts and templates with Go templates. The renderer
 * resolves `{{ if }}` in text props itself, and the `runbooks test` CLI does
 * so in scripts, so both call this to take the branch the app takes. The
 * renderer bundles this module directly, so it must stay free of Node and
 * Electron imports.
 */
export function isTemplateTrue(value: unknown): boolean {
  if (value === null || value === undefined) return false
  if (typeof value === "boolean") return value
  if (typeof value === "number") return value !== 0
  if (typeof value === "bigint") return value !== 0n
  if (typeof value === "string") return value !== ""
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === "object") return Object.keys(value).length > 0
  return true
}
