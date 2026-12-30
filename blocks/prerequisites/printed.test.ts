import { describe, expect, it } from "bun:test"
import { Arbitrary } from "effect"
import { between, holds, textOf } from "@runbooks/core/test-utils/holds"
import { printedOf, shareOf } from "./printed.ts"

const ESC = "\u001b"
const PASSWORD = "Qz7Xv9Kj2Wm4Pb6T"
const TOKEN = `ghp_${PASSWORD}${PASSWORD}`

const line = (text: string, cut = 0) => ({ line: text, source: "stdout" as const, cut })
const linesOf = (text: string) => text.split("\n").map((each) => line(each))
const passwordRunsIn = (text: string) =>
  Array.from({ length: PASSWORD.length - 2 }, (_, at) => PASSWORD.slice(at, at + 3)).filter((run) =>
    text.includes(run),
  )
const printed = (text: string) => printedOf({ lines: linesOf(text) })
const encodedLength = (text: string) => JSON.stringify(text).length - 2

describe("what a check's tool printed", () => {
  it.each([
    [
      "a URL's password",
      `fatal: https://me:${PASSWORD}@example.com/x`,
      "fatal: https://[REDACTED]@example.com/x",
    ],
    ["a token split by colour codes", `key ghp_${ESC}[31m${PASSWORD}${PASSWORD}`, "key [REDACTED]"],
    [
      "a token split by a colour code written with colons",
      `key ghp_${ESC}[38:2::1:2:3m${PASSWORD}${PASSWORD}`,
      "key [REDACTED]",
    ],
    [
      "a header's value on the next line",
      `Authorization:\n${PASSWORD}`,
      "Authorization:\n[REDACTED]",
    ],
  ])("hides %s", (_, text, shown) => {
    expect(printed(text)).toEqual({ shown: { text: shown }, log: shown.split("\n") })
  })

  it.each([
    ["a password in a URL", `could not read https://me:${PASSWORD}@example.com/x.git`],
    ["a token", `the token in use is ${TOKEN} for this host`],
    ["a login before a host's refusal", `me:${PASSWORD}@host: Permission denied (publickey).`],
  ])("shows no part of %s on a line cut at any place", (_, whole) => {
    for (let at = 1; at <= whole.length; at++) {
      const kept = line(whole.slice(0, at), whole.length - at)
      const { shown, log } = printedOf({ lines: [line("before"), kept, line("after")] })
      const text = `${shown.text}\n${log.join("\n")}`
      expect({ at, leaked: passwordRunsIn(text) }).toEqual({ at, leaked: [] })
    }
  })

  it("hides a secret before it cuts a line to length", () => {
    const before = "x".repeat(985)
    expect(printed(`${before} ${TOKEN}`).shown).toEqual({ text: `${before} [REDACTED]` })
  })

  it("drops a cut line's last three words, and keeps the lines around it", () => {
    const kept = printedOf({
      lines: [line("before"), line("one two three four", 9), line("after")],
    })
    expect(kept).toEqual({
      shown: { text: "before\none …\nafter", more: true },
      log: ["before", "one …", "after"],
    })
  })

  it("shows 10 lines and logs the rest", () => {
    const eleven = Array.from({ length: 11 }, (_, at) => `line ${at}`)
    const ten = eleven.slice(0, 10)
    expect(printed(ten.join("\n")).shown).toEqual({ text: ten.join("\n") })
    expect(printed(eleven.join("\n"))).toEqual({
      shown: { text: ten.join("\n"), more: true },
      log: eleven,
    })
  })

  it("shows 1,000 characters of a line", () => {
    const most = "x".repeat(1_000)
    expect(printed(most).shown).toEqual({ text: most })
    expect(printed(`${most}y`).shown).toEqual({ text: `${most}…`, more: true })
  })

  it("shows 4,000 characters of a tool's lines", () => {
    const thousand = "y".repeat(1_000)
    const most = [thousand, thousand, thousand, "y".repeat(997)].join("\n")
    expect(printed(most).shown).toEqual({ text: most })
    expect(printed(`${most}z`).shown).toEqual({ text: `${most}…`, more: true })
  })

  it("cuts no emoji in half", () => {
    const before = "x".repeat(999)
    expect(printed(`${before}\u{1f600}y`).shown).toEqual({ text: `${before}…`, more: true })
  })

  it("leaves out blank lines and lines of colour codes only", () => {
    expect(printed(`\n  one  \n \t\n${ESC}[31m${ESC}[0m\ntwo`)).toEqual({
      shown: { text: "one\ntwo" },
      log: ["one", "two"],
    })
    expect(printed("")).toEqual({ shown: { text: "" }, log: [] })
  })

  it("logs 16,000 characters of a line and 65,536 in all, then …", () => {
    expect(printed("x".repeat(16_001)).log).toEqual([`${"x".repeat(16_000)}…`])
    const log = printed(Array(1_000).fill("z".repeat(99)).join("\n")).log.join("\n")
    expect(log).toHaveLength(65_537)
    expect(log).toEndWith("z…")
  })

  it("ends the log with … where lines weren't kept", () => {
    expect(printedOf({ lines: linesOf("one"), more: true })).toEqual({
      shown: { text: "one", more: true },
      log: ["one", "…"],
    })
  })
})

describe("the share of several texts", () => {
  it("gives a short one what it needs and the long ones the rest evenly, as JSON writes them", () => {
    const long = `${ESC}"`.repeat(2_000)
    const share = shareOf(["short", long, long], 1_005)
    expect(share({ text: "short" })).toEqual({ text: "short" })
    const { text, more } = share({ text: long })
    expect(more).toBe(true)
    expect(text).toEndWith("…")
    expect(encodedLength(text)).toBeLessThanOrEqual(500)
    expect(encodedLength(text)).toBeGreaterThan(500 - encodedLength(ESC))
  })

  it("gives nothing where there is no room", () => {
    expect(shareOf(["one", "two"], 0)({ text: "one" })).toEqual({ text: "", more: true })
  })

  it("stays within the room, and keeps a text no longer than an even part of it", () => {
    const text = textOf(["a", ESC, '"', "\\", "\n", "é", "\u{1f600}"], 30)
    const inputs = Arbitrary.all({
      texts: Arbitrary.array(text, { minLength: 1, maxLength: 5 }),
      room: between(0, 60),
    })
    return holds(inputs, { runs: 1_000, least: { cut: 300 } }, ({ texts, room }) => {
      const share = shareOf(texts, room)
      const given = texts.map((each) => share({ text: each }))
      const used = given.reduce((sum, each) => sum + encodedLength(each.text), 0)
      expect(used).toBeLessThanOrEqual(room)
      for (const [at, each] of texts.entries())
        if (encodedLength(each) <= Math.floor(room / texts.length))
          expect(given[at]).toEqual({ text: each })
      return given.some(({ more }) => more === true) ? "cut" : undefined
    })
  })
})
