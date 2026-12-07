import { describe, expect, it } from "bun:test"
import { ConfigError, MAX_ERRORS } from "@runbooks/core/document/configError"
import { restMessage } from "@runbooks/core/document/foundErrors"
import { documentErrors, failedOnErrors } from "./documentErrors.ts"

const RUNBOOK = "/work/demo/runbook.mdx"

const error = (line: number, over: { message?: string; file?: string; rest?: number } = {}) =>
  new ConfigError({
    code: "badProp",
    message: over.message ?? `error at ${line}`,
    location: {
      file: over.file ?? RUNBOOK,
      span: { start: { line, column: 1 }, end: { line, column: 5 } },
    },
    ...(over.rest === undefined ? {} : { rest: over.rest }),
  })

/** A block with `errors`, as the document holds it. */
const block = (...errors: ReadonlyArray<ConfigError>) => ({ tag: "Widget", errors })

describe("a runbook's errors as its document lists them", () => {
  it("lists each error as the window does, and says how many there are", () => {
    const listing = documentErrors([block(error(3)), block(error(7))], RUNBOOK)
    expect(listing.total).toBe(2)
    expect(listing.lines).toEqual(["[Widget] Line 3: error at 3", "[Widget] Line 7: error at 7"])
    expect(listing.errors.map((each) => each.message)).toEqual(["error at 3", "error at 7"])
  })

  it("lists the runbook's own errors ahead of those in other files, whatever order the blocks come in", () => {
    const other = error(1, { file: "/work/demo/vars/boilerplate.yml", message: "two fields" })
    const listing = documentErrors([block(other), block(error(9)), block(error(2))], RUNBOOK)
    expect(listing.lines).toEqual([
      "[Widget] Line 2: error at 2",
      "[Widget] Line 9: error at 9",
      "[Widget] vars/boilerplate.yml, line 1: two fields",
    ])
  })

  it("counts the errors the document leaves out once, not once for each block that carries the count", () => {
    const listed = Array.from({ length: MAX_ERRORS }, (_, index) => block(error(index + 1)))
    // The document gives its count to each block with no error of its own, a copy of it each.
    const counted = Array.from({ length: 4_900 }, () =>
      block(error(MAX_ERRORS + 1, { message: restMessage(4_900), rest: 4_900 })),
    )
    const listing = documentErrors([...listed, ...counted], RUNBOOK)
    expect(listing.total).toBe(5_000)
    expect(listing.errors).toHaveLength(MAX_ERRORS + 1)
    expect(listing.lines).toHaveLength(MAX_ERRORS + 1)
    expect(listing.lines.at(-1)).toBe(
      `[Widget] Line ${MAX_ERRORS + 1}: And 4900 more errors from here on, not listed one by one.`,
    )
  })

  it("counts the errors an error says it counts, whatever its words are", () => {
    const counts = error(2, { message: "Several more are not listed.", rest: 3 })
    const listing = documentErrors([block(error(1)), block(counts)], RUNBOOK)
    expect(listing.total).toBe(1 + 3)
    expect(listing.lines.at(-1)).toBe(
      "[Widget] Line 2: And 3 more errors from here on, not listed one by one.",
    )
  })

  it("adds up the counts of the parser's and the engine's errors into one line", () => {
    const listing = documentErrors(
      [
        block(error(1)),
        block(error(2, { message: restMessage(3), rest: 3 })),
        block(error(5, { message: restMessage(4), rest: 4 })),
      ],
      RUNBOOK,
    )
    expect(listing.total).toBe(1 + 3 + 4)
    expect(listing.lines).toEqual([
      "[Widget] Line 1: error at 1",
      "[Widget] Line 2: And 7 more errors from here on, not listed one by one.",
    ])
    // The report still holds each as the document does.
    expect(listing.errors).toHaveLength(3)
  })

  it("lists no more than the document does, and counts the rest, if it is given more", () => {
    const blocks = Array.from({ length: MAX_ERRORS + 50 }, (_, index) => block(error(index + 1)))
    const listing = documentErrors(blocks, RUNBOOK)
    expect(listing.total).toBe(MAX_ERRORS + 50)
    expect(listing.lines).toHaveLength(MAX_ERRORS + 1)
    expect(listing.lines.at(-1)).toBe(
      `[Widget] Line ${MAX_ERRORS + 1}: And 50 more errors from here on, not listed one by one.`,
    )
  })

  it("lists an error of two blocks once", () => {
    const shared = error(4)
    expect(documentErrors([block(shared), block(shared, error(4))], RUNBOOK).total).toBe(1)
  })
})

describe("a message that holds characters nobody sees", () => {
  const ESCAPE = String.fromCodePoint(0x1b)
  const OVERRIDE = String.fromCodePoint(0x202e)

  it("lists an error as one line, with each such character written as its code point", () => {
    const hostile = error(3, { message: `one\ntwo\r${ESCAPE}[31mred${OVERRIDE}\tend` })
    const listing = documentErrors([{ tag: "Wid\nget", errors: [hostile] }], RUNBOOK)
    expect(listing.lines).toEqual([
      "[Wid[U+000A]get] Line 3: one[U+000A]two[U+000D][U+001B][31mred[U+202E][U+0009]end",
    ])
    expect(failedOnErrors(listing, false).split("\n")).toHaveLength(1 + 1)
  })
})

describe("why a test case fails on its runbook's errors", () => {
  const listing = documentErrors([block(error(3)), block(error(7))], RUNBOOK)

  it("lists each error in the first case, after how many there are and what to do", () => {
    expect(failedOnErrors(listing, false).split("\n")).toEqual([
      "The runbook has 2 configuration errors in blocks no `config_error` step of this test case names, so no block ran. Fix the errors, or give the test case a `config_error` step for each block that has one.",
      "[Widget] Line 3: error at 3",
      "[Widget] Line 7: error at 7",
    ])
  })

  it("says the later cases have the same, in one line", () => {
    expect(failedOnErrors(listing, true)).toBe(
      "The runbook has the same 2 configuration errors in blocks no `config_error` step of this test case names, listed above, so no block ran. Fix the errors, or give the test case a `config_error` step for each block that has one.",
    )
  })

  it("says one error, not one errors", () => {
    expect(failedOnErrors(documentErrors([block(error(3))], RUNBOOK), false)).toStartWith(
      "The runbook has 1 configuration error in blocks",
    )
  })
})
