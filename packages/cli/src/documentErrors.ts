import { byPlace, type ConfigError, MAX_ERRORS } from "@runbooks/core/document/configError"
import { restMessage } from "@runbooks/core/document/foundErrors"
import { markedOneLine, markedOneLineWithin } from "@runbooks/core/document/invisible"
import { sameProblem } from "@runbooks/core/document/issueGroups"
import { blockErrorLine } from "@runbooks/core/document/place"

export interface ErroredBlock {
  readonly tag: string
  readonly errors: ReadonlyArray<ConfigError>
}

export interface MisconfiguredBlock extends ErroredBlock {
  readonly index: number
  readonly id?: string | undefined
}

export interface ErrorKinds {
  readonly unnamed: boolean
  readonly unnamable: boolean
  readonly counted: boolean
}

export function kindsOf(left: ReadonlyArray<MisconfiguredBlock>): ErrorKinds {
  const own = left.filter(({ errors }) => errors.some((error) => error.rest === undefined))
  return {
    unnamed: own.some(({ id }) => id !== undefined),
    unnamable: own.some(({ id }) => id === undefined),
    counted: left.some(({ errors }) => errors.some((error) => error.rest !== undefined)),
  }
}

export interface DocumentErrors {
  readonly errors: ReadonlyArray<ConfigError>
  readonly total: number
  readonly lines: ReadonlyArray<string>
}

export const countErrors = (errors: ReadonlyArray<ConfigError>): number =>
  errors.reduce((sum, { rest }) => sum + (rest ?? 1), 0)

export function documentErrors(
  blocks: ReadonlyArray<ErroredBlock>,
  runbook: string,
): DocumentErrors {
  const seen = new Set<string>()
  const entries: Array<{ readonly tag: string; readonly error: ConfigError }> = []
  for (const { tag, errors } of blocks)
    for (const error of errors) {
      const key = sameProblem(error)
      if (seen.has(key)) continue
      seen.add(key)
      entries.push({ tag, error })
    }
  const place = byPlace(runbook)
  entries.sort((a, b) => place(a.error, b.error))
  const counting = entries.filter(({ error }) => error.rest !== undefined)
  const listed = entries.filter(({ error }) => error.rest === undefined)
  const counted = counting.reduce((sum, { error }) => sum + (error.rest ?? 0), 0)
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

const MAX_MISSING_LISTED = 5

function namesNoBlock(missing: ReadonlyArray<string>): string {
  const ids = missing.slice(0, MAX_MISSING_LISTED).map((id) => `"${markedOneLineWithin(id, 60)}"`)
  if (missing.length === 1)
    return `The \`config_error\` step for ${ids[0]} names no block: the runbook has no block with that id.`
  const more =
    missing.length > MAX_MISSING_LISTED ? ` and ${missing.length - MAX_MISSING_LISTED} more` : ""
  return `The \`config_error\` steps for ${ids.join(", ")}${more} name no block: the runbook has no block with those ids.`
}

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
