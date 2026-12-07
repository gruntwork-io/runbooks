/**
 * A runbook's configuration errors as its session's document lists them, for
 * `runbooks test`. The document lists at most `MAX_ERRORS` and one more that
 * counts the rest, and gives that one to each block with none of its own
 * listed, so a runbook of thousands of broken blocks holds it thousands of
 * times. Here each error is one, in file order, and so is the count.
 */
import { byPlace, type ConfigError, MAX_ERRORS } from "@runbooks/core/document/configError"
import { restMessage } from "@runbooks/core/document/foundErrors"
import { markedOneLine } from "@runbooks/core/document/invisible"
import { blockErrorLine } from "@runbooks/core/document/place"

/** A block of the document with errors: its tag, and each as the document holds it. */
export interface ErroredBlock {
  readonly tag: string
  readonly errors: ReadonlyArray<ConfigError>
}

export interface DocumentErrors {
  /** Each error once, in file order, the one that counts the rest among them. */
  readonly errors: ReadonlyArray<ConfigError>
  /** How many errors the runbook has: those the document lists, and those it counts. */
  readonly total: number
  /**
   * The first `MAX_ERRORS`, each as the window lists it, then one line that
   * counts the rest. A message quotes the runbook's own text, so each line
   * writes what a reader doesn't see, a line break among it, as its code
   * point: no message can end its line and start another.
   */
  readonly lines: ReadonlyArray<string>
}

/** `blocks`' errors, each once, in file order, with the count of those the document leaves out. */
export function documentErrors(
  blocks: ReadonlyArray<ErroredBlock>,
  runbook: string,
): DocumentErrors {
  const seen = new Set<string>()
  const entries: Array<{ readonly tag: string; readonly error: ConfigError }> = []
  for (const { tag, errors } of blocks)
    for (const error of errors) {
      const key = JSON.stringify([error.code, error.message, error.location])
      if (seen.has(key)) continue
      seen.add(key)
      entries.push({ tag, error })
    }
  const place = byPlace(runbook)
  entries.sort((a, b) => place(a.error, b.error))
  const counting = entries.filter(({ error }) => error.rest !== undefined)
  const listed = entries.filter(({ error }) => error.rest === undefined)
  const counted = counting.reduce((sum, { error }) => sum + (error.rest ?? 0), 0)
  // The document lists no more than MAX_ERRORS, and the report holds to it as well.
  const shown = listed.slice(0, MAX_ERRORS)
  const rest = counted + listed.length - shown.length
  const last = counting[0] ?? listed[MAX_ERRORS]
  return {
    errors: entries.map(({ error }) => error),
    total: listed.length + counted,
    lines: [
      ...shown.map(({ tag, error }) => markedOneLine(blockErrorLine(tag, error, runbook))),
      ...(last === undefined || rest === 0
        ? []
        : [
            markedOneLine(
              blockErrorLine(
                last.tag,
                { location: last.error.location, message: restMessage(rest) },
                runbook,
              ),
            ),
          ]),
    ],
  }
}

/**
 * Why a test case fails on the errors of its runbook that no `config_error`
 * step of it expects: how many there are, and what to do. The first case to
 * fail on a set of them lists them; each later case that fails on the same
 * set (`listed`) says it has the same, so a report holds them once.
 */
export function failedOnErrors(errors: DocumentErrors, listed: boolean): string {
  const count =
    errors.total === 1 ? "1 configuration error" : `${errors.total} configuration errors`
  const fix =
    "Fix the errors, or give the test case a `config_error` step for each block that has one."
  return listed
    ? `The runbook has the same ${count} in blocks no \`config_error\` step of this test case names, listed above, so no block ran. ${fix}`
    : [
        `The runbook has ${count} in blocks no \`config_error\` step of this test case names, so no block ran. ${fix}`,
        ...errors.lines,
      ].join("\n")
}
