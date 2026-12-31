import { pathParts } from "../relative-path.ts"

export const RUNBOOK_FILE = "runbook.mdx"

export const RUNBOOK_EXTENSIONS = ["mdx", "md"] as const

export const isRunbookFile = (file: string): boolean => {
  const name =
    pathParts(file)
      .filter((part) => part !== "")
      .at(-1) ?? ""
  const dot = name.lastIndexOf(".")
  const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : ""
  return RUNBOOK_EXTENSIONS.some((known) => known === extension)
}

export const NOT_A_RUNBOOK = `This isn't a runbook. A runbook is a .mdx or .md file, or a folder that has a ${RUNBOOK_FILE}.`
