import { describe, expect, it } from "bun:test"
import { ConfigError, MAX_ERRORS } from "@runbooks/core/document/configError"
import { restMessage } from "@runbooks/core/document/foundErrors"
import { documentErrors, failedOnErrors, kindsOf } from "./documentErrors.ts"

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
    expect(
      failedOnErrors(listing, false, { unnamed: true, unnamable: false, counted: false }, []).split(
        "\n",
      ),
    ).toHaveLength(1 + 1)
  })
})

/** A block with `errors`, as the document holds it, with its index and the id it may have. */
const placed = (index: number, id: string | undefined, ...errors: ReadonlyArray<ConfigError>) => ({
  tag: "Widget",
  index,
  ...(id === undefined ? {} : { id }),
  errors,
})

const COUNT = error(9, { message: restMessage(4), rest: 4 })

describe("the kinds of error a test case leaves", () => {
  it("tells an error in a block with an id, one in a block with none, and the one that counts the rest", () => {
    expect(kindsOf([placed(0, "one", error(3))])).toEqual({
      unnamed: true,
      unnamable: false,
      counted: false,
    })
    expect(kindsOf([placed(0, undefined, error(3))])).toEqual({
      unnamed: false,
      unnamable: true,
      counted: false,
    })
    expect(kindsOf([placed(0, "one", COUNT)])).toEqual({
      unnamed: false,
      unnamable: false,
      counted: true,
    })
    expect(kindsOf([placed(0, "one", error(3)), placed(1, undefined, COUNT)])).toEqual({
      unnamed: true,
      unnamable: false,
      counted: true,
    })
  })
})

describe("why a test case fails on its runbook's errors", () => {
  const listing = documentErrors([block(error(3)), block(error(7))], RUNBOOK)
  const named = { unnamed: true, unnamable: false, counted: false }

  it("lists each error in the first case, after how many there are and what to do", () => {
    const [first, ...lines] = failedOnErrors(listing, false, named, []).split("\n")
    expect(first).toStartWith("The runbook has 2 configuration errors")
    expect(first).toContain("`config_error` step")
    expect(lines).toEqual(["[Widget] Line 3: error at 3", "[Widget] Line 7: error at 7"])
  })

  it("says the later cases have the same, in one line, with the advice that still applies", () => {
    const message = failedOnErrors(listing, true, named, [])
    expect(message).toStartWith("The runbook has the same 2 configuration errors")
    expect(message).toContain("listed above")
    expect(message).toContain("`config_error` step")
    expect(message).not.toContain("\n")
  })

  it("says one error, not one errors", () => {
    expect(
      failedOnErrors(documentErrors([block(error(3))], RUNBOOK), false, named, []),
    ).toStartWith("The runbook has 1 configuration error ")
  })

  it("gives the advice for each kind left and for no other", () => {
    const advice = (kinds: Parameters<typeof failedOnErrors>[2]) => {
      const message = failedOnErrors(listing, false, kinds, [])
      return [
        message.includes("`config_error` step"),
        message.includes("give it an id"),
        message.includes(`${MAX_ERRORS} or fewer`),
      ]
    }
    expect(advice({ unnamed: true, unnamable: false, counted: false })).toEqual([
      true,
      false,
      false,
    ])
    expect(advice({ unnamed: false, unnamable: true, counted: false })).toEqual([
      false,
      true,
      false,
    ])
    expect(advice({ unnamed: false, unnamable: false, counted: true })).toEqual([
      false,
      false,
      true,
    ])
    expect(advice({ unnamed: true, unnamable: true, counted: true })).toEqual([true, true, true])
  })

  it("names the ids of the steps that name no block, as one line, a few of them and how many more", () => {
    const some = failedOnErrors(listing, true, named, ["onee"])
    expect(some).toContain('"onee"')
    expect(some).not.toContain("\n")
    const many = failedOnErrors(listing, true, named, ["a", "b", "c", "d", "e", "f", "g"])
    expect(many).toContain('"a", "b", "c", "d", "e" and 2 more')
    expect(many).not.toContain('"f"')
  })

  it("names one id in the singular and two or more in the plural", () => {
    const one = failedOnErrors(listing, true, named, ["onee"])
    expect(one).toContain(
      'The `config_error` step for "onee" names no block: the runbook has no block with that id.',
    )
    const two = failedOnErrors(listing, true, named, ["onee", "twoo"])
    expect(two).toContain(
      'The `config_error` steps for "onee", "twoo" name no block: the runbook has no block with those ids.',
    )
  })

  it("writes what a reader doesn't see in a step's id as its code point", () => {
    const message = failedOnErrors(listing, true, named, [`one${String.fromCodePoint(0x202e)}`])
    expect(message).toContain("one[U+202E]")
    expect(message).not.toContain(String.fromCodePoint(0x202e))
  })
})
