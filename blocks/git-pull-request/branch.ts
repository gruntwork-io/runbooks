/**
 * Whether a name is one git takes for a new branch: git's own rules for a
 * ref's name (`git check-ref-format`), and git's for a branch (not `-` at
 * the start, not `HEAD`), checked without running git, so a prop's name is
 * refused when the runbook opens and a typed one before any git runs.
 */

/** Characters no ref name holds besides ASCII control characters and space. */
const FORBIDDEN: ReadonlySet<string> = new Set(["~", "^", ":", "?", "*", "[", "\\"])

/** Whether `name` holds an ASCII control character, a space, or one of FORBIDDEN. */
const holdsForbidden = (name: string): boolean => {
  for (let index = 0; index < name.length; index++) {
    const code = name.charCodeAt(index)
    if (code <= 32 || code === 127 || FORBIDDEN.has(name.charAt(index))) return true
  }
  return false
}

/** Why `name` is no name for a new branch, or undefined when it is one. */
export const branchProblem = (name: string): string | undefined => {
  if (name === "") return "it is empty"
  if (name.startsWith("-")) return "it starts with -"
  if (name === "@" || name === "HEAD") return `git keeps ${name} for itself`
  if (holdsForbidden(name)) return "it holds a space, a control character, or one of ~ ^ : ? * [ \\"
  if (name.includes("..")) return "it holds .."
  if (name.includes("@{")) return "it holds @{"
  if (name.startsWith("/") || name.endsWith("/") || name.includes("//"))
    return "it starts or ends with /, or holds //"
  if (name.endsWith(".")) return "it ends with ."
  for (const part of name.split("/")) {
    if (part.startsWith(".")) return `its part ${part} starts with .`
    if (part.endsWith(".lock")) return `its part ${part} ends with .lock`
  }
  return undefined
}
