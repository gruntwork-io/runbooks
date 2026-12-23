import { namedWord } from "@runbooks/core/domain/exec/blockEnv"
import { MAX_BRANCH_CHARS } from "./fields.ts"

const FORBIDDEN: ReadonlySet<string> = new Set(["~", "^", ":", "?", "*", "[", "\\"])

const holdsForbidden = (name: string): boolean => {
  for (let index = 0; index < name.length; index++) {
    const code = name.charCodeAt(index)
    if (code <= 32 || code === 127 || FORBIDDEN.has(name.charAt(index))) return true
  }
  return false
}

/** git check-ref-format's rules for a ref, and git's for a branch: no leading `-`, not `HEAD`. */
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
    const named = namedWord(part, MAX_BRANCH_CHARS)
    if (part.startsWith(".")) return `its part ${named} starts with .`
    if (part.endsWith(".lock")) return `its part ${named} ends with .lock`
  }
  return undefined
}
