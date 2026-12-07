/**
 * The configuration errors a document lists: its first `MAX_ERRORS` in file
 * order, and one that counts the rest. An error is held as what it is made
 * of until it is known to be listed, so one past them costs no `ConfigError`
 * and none of its suggestion's search, whatever the runbook holds.
 */
import {
  byPlace,
  ConfigError,
  type ConfigErrorCode,
  type Location,
  MAX_ERRORS,
  refusesRunbook,
} from "./configError.ts"
import { saidBlock } from "../domain/boilerplate/said.ts"

/** What the error that counts `rest` errors a document does not list says. */
export const restMessage = (rest: number): string =>
  `And ${rest} more ${rest === 1 ? "error" : "errors"} from here on, not listed one by one.`

const REST_MESSAGE = /^And (\d+) more errors? from here on, not listed one by one\.$/u

/**
 * How many errors `error` counts, when it is the one that counts the rest
 * (`FoundErrors.list`), or nothing for any other error. A document gives
 * that error to each block with none of its own listed, so a client that
 * lists the document's errors meets it once for each of those blocks.
 */
export const restCount = (error: { readonly message: string }): number | undefined => {
  const count = REST_MESSAGE.exec(error.message)?.[1]
  return count === undefined ? undefined : Number(count)
}

/** What a `ConfigError` is made of, held until it is known to be listed. */
export interface FoundError {
  readonly code: ConfigErrorCode
  readonly message: string
  readonly location: Location
  readonly expected?: string
  readonly received?: string
  /** The likely fix, or how to search for it, which runs only if the document lists the error. */
  readonly suggestion?: string | (() => string | undefined)
  /** The block it is in, by its index in the document. */
  readonly index?: number
}

/** What a document lists of the errors it found (`FoundErrors.list`). */
export interface ListedErrors {
  /** The errors listed, in the order they rank (`FoundErrors`), each with the block it is in. */
  readonly errors: ReadonlyArray<{ readonly error: ConfigError; readonly index?: number }>
  /**
   * The error that counts the rest, at the first of them, and each block
   * that carries it: that block, and each whose errors were all left out,
   * which would otherwise have none and be configured. None when every
   * error is listed.
   */
  readonly more?: { readonly error: ConfigError; readonly blocks: ReadonlySet<number> }
}

/**
 * The first `room` of the errors added to it, and the count of the rest. They
 * rank in file order (`byPlace`), those that refuse the runbook ahead of the
 * others: a runbook that is refused lists the error that refuses it.
 */
export class FoundErrors {
  /** Those that rank first, in rank order, at most `room`. */
  private readonly kept: FoundError[] = []
  private unlisted = 0
  /** The error that ranks first of those not kept. */
  private firstUnlisted: FoundError | undefined
  /** The blocks that an error not kept is in. */
  private readonly unlistedBlocks = new Set<number>()
  /** The blocks an error was found in, listed or not. */
  private readonly erroredBlocks = new Set<number>()
  private readonly room: number
  private readonly place: ReturnType<typeof byPlace>

  constructor(runbook: string, room = MAX_ERRORS) {
    this.room = room
    this.place = byPlace(runbook)
  }

  add(found: FoundError): void {
    if (found.index !== undefined) this.erroredBlocks.add(found.index)
    // After the kept errors that rank with it or before it.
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

  /** The first error found that has `code`, if it is among those kept. */
  find(code: ConfigErrorCode): FoundError | undefined {
    return this.kept.find((found) => found.code === code)
  }

  /** Whether an error was found in the block at `index`, listed or not. */
  hasErrorIn(index: number): boolean {
    return this.erroredBlocks.has(index)
  }

  /** Whether an error found refuses the runbook: one is always kept. */
  refuses(): boolean {
    return this.kept.some(({ code }) => refusesRunbook(code))
  }

  /** Builds the errors kept, searching for each one's suggestion, and the one that counts the rest. */
  list(): ListedErrors {
    const errors = this.kept.map((found) => ({
      error: build(found),
      ...(found.index === undefined ? {} : { index: found.index }),
    }))
    const first = this.firstUnlisted
    if (first === undefined) return { errors }
    const blocks = new Set(this.unlistedBlocks)
    for (const { index } of this.kept) if (index !== undefined) blocks.delete(index)
    if (first.index !== undefined) blocks.add(first.index)
    const rest = this.unlisted
    const error = new ConfigError({
      code: first.code,
      message: restMessage(rest),
      location: quotedBlock(first.location),
    })
    return { errors, more: { error, blocks } }
  }

  private leaveOut(found: FoundError): void {
    this.unlisted += 1
    if (found.index !== undefined) this.unlistedBlocks.add(found.index)
    if (this.firstUnlisted === undefined || this.ranksBefore(found, this.firstUnlisted))
      this.firstUnlisted = found
  }

  private ranksBefore(a: FoundError, b: FoundError): boolean {
    const refusing = Number(refusesRunbook(b.code)) - Number(refusesRunbook(a.code))
    return (refusing || this.place(a, b)) < 0
  }
}

/**
 * The error `found` is made of, with its suggestion searched for and its
 * block's tag and id cut as a message cuts them (`saidBlock`).
 */
function build({ index: _index, suggestion, location, ...found }: FoundError): ConfigError {
  const fix = typeof suggestion === "function" ? suggestion() : suggestion
  return new ConfigError({
    ...found,
    location: quotedBlock(location),
    ...(fix === undefined ? {} : { suggestion: fix }),
  })
}

/**
 * `location`, with its block's tag and id as a message quotes them
 * (`saidBlock`): the author's may be of any length, and each error lists them.
 */
function quotedBlock(location: Location): Location {
  const { block } = location
  if (block === undefined) return location
  return { ...location, block: saidBlock(block) }
}
