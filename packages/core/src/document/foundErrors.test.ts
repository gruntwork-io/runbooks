import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { SAID_CHARS } from "../domain/boilerplate/said.ts"
import { ConfigError, MAX_ERRORS } from "./configError.ts"
import { type FoundError, FoundErrors } from "./foundErrors.ts"

const RUNBOOK = "demo/runbook.mdx"

const at = (line: number, file = RUNBOOK) => ({
  file,
  span: { start: { line, column: 1 }, end: { line, column: 2 } },
})

const found = (line: number, over: Partial<FoundError> = {}): FoundError => ({
  code: "badProp",
  message: `at ${line}`,
  location: at(line),
  ...over,
})

const listed = (errors: FoundErrors) =>
  errors.list().errors.map(({ error }) => error.location.span.start.line)

describe("FoundErrors", () => {
  it("lists the first errors in file order whatever order they are found in, and counts the rest at the first of them", () => {
    const errors = new FoundErrors(RUNBOOK, 3)
    for (const line of [7, 2, 9, 1, 5, 3, 8]) errors.add(found(line))
    const { errors: first, more } = errors.list()
    expect(first.map(({ error }) => error.message)).toEqual(["at 1", "at 2", "at 3"])
    expect(more?.error.message).toBe("And 4 more errors from here on, not listed one by one.")
    expect(more?.error.location.span.start.line).toBe(5)
    expect(more?.error.code).toBe("badProp")
  })

  it("lists the runbook's own errors ahead of those in the files its blocks name", () => {
    const errors = new FoundErrors(RUNBOOK, 2)
    errors.add(found(1, { location: at(1, "demo/files/a.txt") }))
    errors.add(found(9))
    errors.add(found(3))
    expect(errors.list().errors.map(({ error }) => error.location.file)).toEqual([RUNBOOK, RUNBOOK])
    expect(errors.list().more?.error.location.file).toBe("demo/files/a.txt")
  })

  it("counts none, and says so, when it lists every error it was given", () => {
    const errors = new FoundErrors(RUNBOOK, 3)
    for (const line of [3, 1, 2]) errors.add(found(line))
    expect(listed(errors)).toEqual([1, 2, 3])
    expect(errors.list().more).toBeUndefined()
  })

  it("says one more error, not one more errors", () => {
    const errors = new FoundErrors(RUNBOOK, 1)
    errors.add(found(1))
    errors.add(found(2))
    expect(errors.list().more?.error.message).toBe(
      "And 1 more error from here on, not listed one by one.",
    )
  })

  it("lists none, and counts every one, when there is no room", () => {
    const errors = new FoundErrors(RUNBOOK, 0)
    errors.add(found(4))
    errors.add(found(2))
    expect(listed(errors)).toEqual([])
    expect(errors.list().more?.error.location.span.start.line).toBe(2)
    expect(errors.list().more?.error.message).toContain("And 2 more errors")
  })

  it("lists the errors that refuse the runbook ahead of the others, wherever they are", () => {
    const errors = new FoundErrors(RUNBOOK, 2)
    errors.add(found(1))
    errors.add(found(2))
    errors.add(found(90, { code: "notAllowed" }))
    expect(errors.refuses()).toBe(true)
    expect(errors.list().errors.map(({ error }) => error.code)).toEqual(["notAllowed", "badProp"])
    expect(errors.list().more?.error.location.span.start.line).toBe(2)
  })

  it("lists the first MAX_ERRORS by default", () => {
    const errors = new FoundErrors(RUNBOOK)
    for (let line = MAX_ERRORS + 5; line >= 1; line--) errors.add(found(line))
    expect(listed(errors)).toEqual(Array.from({ length: MAX_ERRORS }, (_, index) => 1 + index))
    expect(errors.list().more?.error.message).toContain("And 5 more errors")
  })

  it("names each block the count is in: the block of the first not listed, and each left with no error", () => {
    const errors = new FoundErrors(RUNBOOK, 2)
    errors.add(found(1, { index: 0 }))
    errors.add(found(2, { index: 1 }))
    errors.add(found(3, { index: 1 }))
    errors.add(found(4, { index: 2 }))
    errors.add(found(5, { index: 0 }))
    errors.add(found(6, { index: 3 }))
    const { errors: first, more } = errors.list()
    expect(first.map(({ index }) => index)).toEqual([0, 1])
    expect([...(more?.blocks ?? [])].sort((a, b) => a - b)).toEqual([1, 2, 3])
  })

  it("searches for a suggestion only for an error it lists, once", () => {
    const searched: number[] = []
    const errors = new FoundErrors(RUNBOOK, 2)
    for (const line of [3, 1, 2, 4]) {
      errors.add(
        found(line, {
          suggestion: () => {
            searched.push(line)
            return `mean ${line}`
          },
        }),
      )
    }
    expect(searched).toEqual([])
    const { errors: first } = errors.list()
    expect(searched.sort((a, b) => a - b)).toEqual([1, 2])
    expect(first.map(({ error }) => error.suggestion)).toEqual(["mean 1", "mean 2"])
  })

  it("builds the message of an error only for an error it lists, once", () => {
    const built: number[] = []
    const errors = new FoundErrors(RUNBOOK, 2)
    for (const line of [3, 1, 2, 4]) {
      errors.add(
        found(line, {
          message: () => {
            built.push(line)
            return `says ${line}`
          },
        }),
      )
    }
    expect(built).toEqual([])
    const { errors: first } = errors.list()
    expect(built.sort((a, b) => a - b)).toEqual([1, 2])
    expect(first.map(({ error }) => error.message)).toEqual(["says 1", "says 2"])
  })

  it("takes a million errors, all but 100 of them past those it lists, in under half a second", () => {
    const pool = Array.from({ length: 1_000 }, (_, index) => found(1 + index))
    const took = [1, 2, 3].map(() => {
      const errors = new FoundErrors(RUNBOOK)
      const start = performance.now()
      for (let added = 0; added < 1_000_000; added++) {
        const next = pool[added % pool.length]
        if (next !== undefined) errors.add(next)
      }
      const round = performance.now() - start
      expect(errors.list().more?.error.message).toBe(
        `And ${1_000_000 - MAX_ERRORS} more errors from here on, not listed one by one.`,
      )
      return round
    })
    // Other work on the machine only adds to a round.
    expect(Math.min(...took)).toBeLessThan(500)
  })

  it("gives an error no suggestion when its search finds none", () => {
    const errors = new FoundErrors(RUNBOOK)
    errors.add(found(1, { suggestion: () => undefined }))
    errors.add(found(2, { suggestion: "text" }))
    expect(errors.list().errors.map(({ error }) => error.suggestion)).toEqual([undefined, "text"])
  })

  it("says which blocks an error was found in, whether it lists the error or leaves it out", () => {
    const errors = new FoundErrors(RUNBOOK, 1)
    errors.add(found(1, { index: 4 }))
    errors.add(found(2, { index: 7 }))
    errors.add(found(3))
    expect(listed(errors)).toEqual([1])
    expect(errors.erroredSoFar()).toEqual(new Set([4, 7]))
  })

  it("cuts the id of the block an error is in as a message cuts it, in each error and in the one that counts the rest", () => {
    const long = "b".repeat(100_000)
    const cut = { tag: "Run", id: `${"b".repeat(SAID_CHARS)}…` }
    const errors = new FoundErrors(RUNBOOK, 2)
    for (const line of [1, 2, 3])
      errors.add(found(line, { location: { ...at(line), block: { tag: "Run", id: long } } }))
    const { errors: first, more } = errors.list()
    expect(first).toHaveLength(2)
    for (const { error } of first) expect(error.location.block).toEqual(cut)
    expect(more?.error.location.block).toEqual(cut)
  })

  it("cuts the tag of the block an error is in as it cuts its id, whether the block has an id or not", () => {
    const long = "T".repeat(100_000)
    const cut = `${"T".repeat(SAID_CHARS)}…`
    const errors = new FoundErrors(RUNBOOK, 2)
    errors.add(found(1, { location: { ...at(1), block: { tag: long, id: "a" } } }))
    errors.add(found(2, { location: { ...at(2), block: { tag: long } } }))
    errors.add(found(3, { location: { ...at(3), block: { tag: long } } }))
    const { errors: first, more } = errors.list()
    expect(first.map(({ error }) => error.location.block)).toEqual([
      { tag: cut, id: "a" },
      { tag: cut },
    ])
    expect(more?.error.location.block).toEqual({ tag: cut })
  })

  it("leaves a block's id alone when it is short, and an error with no block or no id as it is", () => {
    const errors = new FoundErrors(RUNBOOK)
    errors.add(found(1, { location: { ...at(1), block: { tag: "Run", id: "short-id" } } }))
    errors.add(found(2, { location: { ...at(2), block: { tag: "Run" } } }))
    errors.add(found(3))
    expect(errors.list().errors.map(({ error }) => error.location.block)).toEqual([
      { tag: "Run", id: "short-id" },
      { tag: "Run" },
      undefined,
    ])
  })
})

describe("an error found twice", () => {
  it("is listed once for each block that has it, at each place, in each wording", () => {
    const errors = new FoundErrors(RUNBOOK)
    for (const index of [0, 0, 1]) errors.add(found(1, { index }))
    errors.add(found(1, { index: 0, message: () => "other words" }))
    errors.add(found(1, { index: 0, message: () => "other words" }))
    errors.add(found(2, { index: 0, message: "at 1" }))
    expect(
      errors
        .list()
        .errors.map(({ error, index }) => [index, error.location.span.start.line, error.message]),
    ).toEqual([
      [0, 1, "at 1"],
      [1, 1, "at 1"],
      [0, 1, "other words"],
      [0, 2, "at 1"],
    ])
  })
})

describe("the error that counts the rest", () => {
  it("carries how many errors it counts, and no other error carries one", () => {
    const errors = new FoundErrors(RUNBOOK, 2)
    for (const line of [1, 2, 3, 4, 5]) errors.add(found(line))
    const { errors: first, more } = errors.list()
    expect(more!.error).toMatchObject({ rest: 3 })
    expect(first.map(({ error }) => "rest" in error)).toEqual([false, false])
  })

  it("reads as a ConfigError only with a whole count of at least one", () => {
    const decode = Schema.decodeUnknownExit(ConfigError)
    const error = (rest: unknown) => ({
      _tag: "ConfigError",
      code: "badProp",
      message: "And some more errors from here on, not listed one by one.",
      location: at(1),
      rest,
    })
    expect([1, 50].map((rest) => decode(error(rest))._tag)).toEqual(["Success", "Success"])
    expect([0, -1, 1.5, "3"].map((rest) => decode(error(rest))._tag)).toEqual([
      "Failure",
      "Failure",
      "Failure",
      "Failure",
    ])
  })
})
