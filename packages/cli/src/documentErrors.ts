/**
 * A runbook's configuration errors as its session's document lists them, for
 * `runbooks test`. The document lists at most `MAX_ERRORS` and one more that
 * counts the rest, and gives that one to each block with none of its own
 * listed, so a runbook of thousands of broken blocks holds it thousands of
 * times. Here each error is one, in file order, and so is the count.
 */
import { byPlace, type ConfigError, MAX_ERRORS } from "@runbooks/core/document/configError"
import { restMessage } from "@runbooks/core/document/foundErrors"
import { markedOneLine, markedOneLineWithin } from "@runbooks/core/document/invisible"
import { blockErrorLine } from "@runbooks/core/document/place"

/** A block of the document with errors: its tag, and each as the document holds it. */
export interface ErroredBlock {
  readonly tag: string
  readonly errors: ReadonlyArray<ConfigError>
}

/** A misconfigured block of the document: its place, its id if it has one, and its errors. */
export interface MisconfiguredBlock extends ErroredBlock {
  readonly index: number
  readonly id?: string | undefined
}

/**
 * The kinds of error a test case leaves unexpected. Each has its own
 * remedy, so a failure advises only those that apply (`failedOnErrors`).
 */
export interface ErrorKinds {
  /** An error in a block with an id that no `config_error` step names. */
  readonly unnamed: boolean
  /** An error in a block with no id, which no step can name. */
  readonly unnamable: boolean
  /** The error that counts the errors past the first `MAX_ERRORS`, which no step expects. */
  readonly counted: boolean
}

/** The kinds of error `left` holds, each block with its unexpected errors. */
export function kindsOf(left: ReadonlyArray<MisconfiguredBlock>): ErrorKinds {
  const own = left.filter(({ errors }) => errors.some((error) => error.rest === undefined))
  return {
    unnamed: own.some(({ id }) => id !== undefined),
    unnamable: own.some(({ id }) => id === undefined),
    counted: left.some(({ errors }) => errors.some((error) => error.rest !== undefined)),
  }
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

/**
 * How many errors `errors` stand for: each is one, and the error that counts
 * the rest stands for the errors it counts (`ConfigError.rest`).
 */
export const countErrors = (errors: ReadonlyArray<ConfigError>): number =>
  errors.reduce((sum, { rest }) => sum + (rest ?? 1), 0)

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
  const errors = entries.map(({ error }) => error)
  return {
    errors,
    total: countErrors(errors),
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

/** The most ids of `config_error` steps that name no block that a failure lists, then how many more. */
const MAX_MISSING_LISTED = 5

/** The sentence about the `config_error` steps whose block ids no block has. */
function namesNoBlock(missing: ReadonlyArray<string>): string {
  const ids = missing.slice(0, MAX_MISSING_LISTED).map((id) => `"${markedOneLineWithin(id, 60)}"`)
  if (missing.length === 1)
    return `The \`config_error\` step for ${ids[0]} names no block: the runbook has no block with that id.`
  const more =
    missing.length > MAX_MISSING_LISTED ? ` and ${missing.length - MAX_MISSING_LISTED} more` : ""
  return `The \`config_error\` steps for ${ids.join(", ")}${more} name no block: the runbook has no block with those ids.`
}

/**
 * Why a test case fails on the errors of its runbook that it doesn't expect:
 * how many there are, and what to do about each kind (`kinds`), only those
 * left. The first case to fail on a set of them lists them; each later case
 * that fails on the same set (`listed`) says it has the same, so a report
 * holds them once. `missing` are the ids of its `config_error` steps that
 * name no block, which the case never reached.
 */
export function failedOnErrors(
  errors: DocumentErrors,
  listed: boolean,
  kinds: ErrorKinds,
  missing: ReadonlyArray<string>,
): string {
  const count =
    errors.total === 1 ? "1 configuration error" : `${errors.total} configuration errors`
  const advice = [
    ...(kinds.unnamed
      ? [
          "Fix the errors in blocks that have an id, or give the test case a `config_error` step for each of those blocks.",
        ]
      : []),
    ...(kinds.unnamable ? ["A step can't name a block with no id: give it an id."] : []),
    ...(kinds.counted
      ? [
          `No step expects the error that counts the errors past the first ${MAX_ERRORS}: fix errors until the runbook has ${MAX_ERRORS} or fewer.`,
        ]
      : []),
    ...(missing.length === 0 ? [] : [namesNoBlock(missing)]),
  ]
  const first = [
    listed
      ? `The runbook has the same ${count} this test case doesn't expect, listed above, so no block ran.`
      : `The runbook has ${count} this test case doesn't expect, so no block ran.`,
    ...advice,
  ].join(" ")
  return listed ? first : [first, ...errors.lines].join("\n")
}
