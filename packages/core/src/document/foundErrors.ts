import {
  byPlace,
  ConfigError,
  type ConfigErrorCode,
  type Location,
  MAX_ERRORS,
  refusesRunbook,
} from "./configError.ts"
import { sameProblem } from "./issueGroups.ts"
import { said, saidBlock } from "../domain/boilerplate/said.ts"

export const restMessage = (rest: number): string =>
  `And ${rest} more ${rest === 1 ? "error" : "errors"} from here on, not listed one by one.`

export interface FoundError<Read = void> {
  readonly code: ConfigErrorCode
  readonly message: string | ((read: Read) => string)
  readonly location: Location
  readonly expected?: string
  readonly received?: string
  readonly suggestion?: string | ((read: Read) => string | undefined)
  readonly index?: number
}

export interface ListedErrors {
  readonly errors: ReadonlyArray<{ readonly error: ConfigError; readonly index?: number }>
  readonly more?: { readonly error: ConfigError; readonly blocks: ReadonlySet<number> }
}

export class FoundErrors<Read = void> {
  private readonly kept: FoundError<Read>[] = []
  private unlisted = 0
  private firstUnlisted: FoundError<Read> | undefined
  private readonly unlistedBlocks = new Set<number>()
  private readonly erroredBlocks = new Set<number>()
  private readonly room: number
  private readonly place: ReturnType<typeof byPlace>

  constructor(runbook: string, room = MAX_ERRORS) {
    this.room = room
    this.place = byPlace(runbook)
  }

  add(found: FoundError<Read>): void {
    if (found.index !== undefined) this.erroredBlocks.add(found.index)
    let low = 0
    let high = this.kept.length
    while (low < high) {
      const middle = (low + high) >> 1
      const against = this.kept[middle]
      if (against !== undefined && this.ranksBefore(found, against)) high = middle
      else low = middle + 1
    }
    if (low >= this.room) return this.leaveOut(found)
    this.kept.splice(low, 0, found)
    const displaced = this.kept.length > this.room ? this.kept.pop() : undefined
    if (displaced !== undefined) this.leaveOut(displaced)
  }

  find(code: ConfigErrorCode): FoundError<Read> | undefined {
    return this.kept.find((found) => found.code === code)
  }

  refuses(): boolean {
    return this.kept.some(({ code }) => refusesRunbook(code))
  }

  erroredSoFar(): ReadonlySet<number> {
    return new Set(this.erroredBlocks)
  }

  list(read: Read): ListedErrors {
    const listed = new Set<string>()
    const errors = this.kept.flatMap((found) => {
      const error = build(found, read)
      const same = JSON.stringify([found.index, sameProblem(error)])
      if (listed.has(same)) return []
      listed.add(same)
      return [{ error, ...(found.index === undefined ? {} : { index: found.index }) }]
    })
    const first = this.firstUnlisted
    if (first === undefined) return { errors }
    const blocks = new Set(this.unlistedBlocks)
    for (const { index } of this.kept) if (index !== undefined) blocks.delete(index)
    if (first.index !== undefined) blocks.add(first.index)
    const rest = this.unlisted
    const error = new ConfigError({
      code: first.code,
      message: restMessage(rest),
      location: quoted(first.location),
      rest,
    })
    return { errors, more: { error, blocks } }
  }

  private leaveOut(found: FoundError<Read>): void {
    this.unlisted += 1
    if (found.index !== undefined) this.unlistedBlocks.add(found.index)
    if (this.firstUnlisted === undefined || this.ranksBefore(found, this.firstUnlisted))
      this.firstUnlisted = found
  }

  private ranksBefore(a: FoundError<Read>, b: FoundError<Read>): boolean {
    const refusing = Number(refusesRunbook(b.code)) - Number(refusesRunbook(a.code))
    return (refusing || this.place(a, b)) < 0
  }
}

/** `error` as a notice shows it: every text through `clean`, and nothing it quoted to fix it. */
export function cleanedError(
  { code, message, location: { file, span }, rest }: ConfigError,
  clean: (text: string) => string,
): ConfigError {
  return new ConfigError({
    code,
    message: clean(message),
    location: { file: clean(file), span },
    ...(rest === undefined ? {} : { rest }),
  })
}

function build<Read>(
  { index: _index, message, suggestion, location, ...found }: FoundError<Read>,
  read: Read,
): ConfigError {
  const fix = typeof suggestion === "function" ? suggestion(read) : suggestion
  return new ConfigError({
    ...found,
    message: typeof message === "function" ? message(read) : message,
    location: quoted(location),
    ...(fix === undefined ? {} : { suggestion: fix }),
  })
}

function quoted(location: Location): Location {
  const { block, prop } = location
  return {
    ...location,
    ...(block === undefined ? {} : { block: saidBlock(block) }),
    ...(prop === undefined ? {} : { prop: said(prop) }),
  }
}
