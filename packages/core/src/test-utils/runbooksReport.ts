import { it } from "bun:test"

/** A test of a runbook in a shared command: `arrange` writes it before the command runs. */
export const inTheRun = (title: string, arrange: () => () => void, { skip = false } = {}) => {
  it.skipIf(skip)(title, skip ? () => {} : arrange())
}

/** What a `runbooks` command that checked several runbooks at once ended with. */
export interface Finished {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

const died = (command: string, { status, stdout, stderr }: Finished): Error =>
  new Error(
    `runbooks ${command} did not finish (exit ${status}), so no test can read its report. It printed:\n${stdout}\n${stderr}`,
  )

const missing = (command: string, runbook: string, { stdout, stderr }: Finished): Error =>
  new Error(`runbooks ${command} said nothing of ${runbook}. It printed:\n${stdout}\n${stderr}`)

export interface Tested {
  /** The runbook's own part of the report. */
  readonly out: string
  /** Its test cases, each as its mark and name. */
  readonly cases: ReadonlyArray<string>
}

/** Reads the text report of one `runbooks test`, a runbook's part at a time. */
export const testReport = (ran: Finished) => {
  const end = ran.stdout.search(/^Results: /m)
  if (end < 0) throw died("test", ran)
  const parts = ran.stdout.slice(0, end).split(/^=== (.+) ===$/m)
  const sections = new Map<string, string>()
  for (let at = 1; at < parts.length; at += 2) sections.set(parts[at]!, parts[at + 1]!)
  return {
    runbooks: [...sections.keys()].sort(),
    of: (shownPath: string): Tested => {
      const out = sections.get(shownPath)
      if (out === undefined) throw missing("test", shownPath, ran)
      const cases = [...out.matchAll(/^ {2}([✓✗○] .*) \(\d+\.\d\ds\)$/gm)].map(([, said]) => said!)
      return { out, cases }
    },
  }
}

/** Reads the text report of one `runbooks validate`, by the folder each line is about. */
export const validateReport = (ran: Finished) => {
  const lines = ran.stdout.trimEnd().split("\n")
  const summary = lines.at(-1) ?? ""
  if (!/^\d+ checked: /.test(summary)) throw died("validate", ran)
  return {
    summary,
    of: (folder: string): ReadonlyArray<string> => {
      // An indented line, such as `received:`, belongs to the problem above it.
      let mine = false
      const own = lines.slice(0, -1).filter((line) => {
        if (!line.startsWith(" ")) mine = line.startsWith(`${folder}/`)
        return mine
      })
      if (own.length === 0) throw missing("validate", folder, ran)
      return own
    },
  }
}
