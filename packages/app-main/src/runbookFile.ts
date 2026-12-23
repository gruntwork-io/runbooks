import path from "node:path"

export const RUNBOOK_FILE = "runbook.mdx"

export const RUNBOOK_EXTENSIONS = ["mdx", "md"] as const

export const isRunbookFile = (file: string): boolean =>
  RUNBOOK_EXTENSIONS.some((extension) => path.extname(file).toLowerCase() === `.${extension}`)

export const NOT_A_RUNBOOK = `This isn't a runbook. A runbook is a .mdx or .md file, or a folder that has a ${RUNBOOK_FILE}.`
