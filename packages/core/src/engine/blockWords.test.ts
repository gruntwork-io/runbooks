/**
 * The words a block's view shows that the engine or the block wrote
 * (`blockWords.ts`): read up to a bound, redacted, then marked, once, and
 * cut to the limit. The engine posts a notice one at a time, and clears a
 * block's as its next run starts, so no run of today's blocks reaches the
 * limit: these post past it directly.
 */
import { afterEach, describe, expect, it } from "bun:test"
import type { Notice } from "@runbooks/blocks-core/contract"
import { clearRegisteredSecrets, registerSecret } from "../domain/vcs/redact.ts"
import { noticesWith, shownQuestion, shownReadFailure } from "./blockWords.ts"
import { LIMITS } from "./protocol.ts"

/** U+202E, which reverses what follows it; U+200B, which draws as nothing; a tab; a line break. */
const TRICKS = "a\u202eb\u200bc\td\ne"
const AS_LINE = "a[U+202E]b[U+200B]c[U+0009]d[U+000A]e"
const AS_TEXT = "a[U+202E]b[U+200B]c\td\ne"

afterEach(clearRegisteredSecrets)

describe("a block's question and notices, as every client gets them", () => {
  it("mark each invisible character: a subject, its label or a heading's tabs and line breaks too, as one line, a message's kept", () => {
    expect(
      shownQuestion({ subject: TRICKS, subjectLabel: TRICKS, heading: TRICKS, message: TRICKS }),
    ).toEqual({
      subject: AS_LINE,
      subjectLabel: AS_LINE,
      heading: AS_LINE,
      message: AS_TEXT,
    })
    expect(noticesWith([], { heading: TRICKS, message: TRICKS })).toEqual([
      { heading: AS_LINE, message: AS_TEXT },
    ])
  })

  it("redact a secret before they mark it, so a secret with an invisible character, tab or line break in it shows in no piece", () => {
    const secrets = ["tok\u200ben-value", "tok\ten-value", "tok\nen-value"]
    for (const secret of secrets) registerSecret(secret)
    const words = secrets.map((secret) => `at ${secret} here`).join(" ")
    const redacted = "at [REDACTED] here at [REDACTED] here at [REDACTED] here"
    expect(
      shownQuestion({ subject: words, subjectLabel: words, heading: words, message: words }),
    ).toEqual({
      subject: redacted,
      subjectLabel: redacted,
      heading: redacted,
      message: redacted,
    })
    expect(noticesWith([], { heading: words, message: words })).toEqual([
      { heading: redacted, message: redacted },
    ])
  })
})

describe("a block's question and notices past the limit", () => {
  const MAX = LIMITS.maxNoticeChars
  const cut = (text: string) => `${text}…`

  it("cut a notice's heading, as its message, to the limit, each ending with an ellipsis", () => {
    const long = "h".repeat(MAX + 10)
    expect(noticesWith([], { heading: long, message: long })).toEqual([
      { heading: cut("h".repeat(MAX - 1)), message: cut("h".repeat(MAX - 1)) },
    ])
  })

  it("never cut a mark in two: one that doesn't fit before the ellipsis goes whole", () => {
    const words = `${"a".repeat(MAX - 3)}\u202eb`
    expect(noticesWith([], { heading: words, message: words })).toEqual([
      { heading: cut("a".repeat(MAX - 3)), message: cut("a".repeat(MAX - 3)) },
    ])
    expect(LIMITS.maxQuestionChars).toBe(MAX)
    expect(
      shownQuestion({ subject: "s", subjectLabel: words, heading: words, message: words }),
    ).toEqual({
      subject: "s",
      subjectLabel: cut("a".repeat(MAX - 3)),
      heading: cut("a".repeat(MAX - 3)),
      message: cut("a".repeat(MAX - 3)),
    })
  })

  it("redact no more than twice the limit of a text, so a long one takes no longer: a run of `oauth2:` takes the redaction longest", () => {
    // 448,000 characters, which the redaction takes seconds over, whole.
    const long = "oauth2:".repeat(64_000)
    expect(noticesWith([], { heading: long, message: long })).toEqual([
      { heading: "…", message: "…" },
    ])
    // Cut before it is redacted: redacted whole, a run with no `@` is left as it is, and cut after, it would show.
    expect(
      shownQuestion({ subject: "s", subjectLabel: long, heading: long, message: long }),
    ).toEqual({
      subject: "s",
      subjectLabel: "…",
      heading: "…",
      message: "…",
    })
    // A subject is never cut: one longer than the limit as written is refused by its length, unread.
    expect(shownQuestion({ subject: long, heading: "h", message: "m" }).subject).toBe(long)
  }, 1_000)

  it("show no piece of a secret the bound cuts in two, however much the secrets before it shrink", () => {
    const secret = `tok${"e".repeat(MAX + 1_000)}`
    registerSecret(secret)
    const words = `${secret} ${secret}`
    expect(noticesWith([], { heading: words, message: words })).toEqual([
      { heading: cut("[REDACTED] "), message: cut("[REDACTED] ") },
    ])
    expect(
      shownQuestion({ subject: "s", subjectLabel: words, heading: words, message: words }),
    ).toEqual({
      subject: "s",
      subjectLabel: cut("[REDACTED] "),
      heading: cut("[REDACTED] "),
      message: cut("[REDACTED] "),
    })
  })
})

const notice = (n: number): Notice => ({ heading: `Heading ${n}`, message: `Message ${n}.` })

describe("a block's notices", () => {
  it("keep the newest, at most the limit, oldest first, as six are posted in turn: each one past it drops the oldest", () => {
    const held: Array<ReadonlyArray<Notice>> = []
    let notices: ReadonlyArray<Notice> = []
    for (let n = 1; n <= 6; n++) {
      notices = noticesWith(notices, notice(n))
      held.push(notices)
    }
    expect(LIMITS.maxNotices).toBe(4)
    expect(held.map((each) => each.map(({ heading }) => heading))).toEqual([
      ["Heading 1"],
      ["Heading 1", "Heading 2"],
      ["Heading 1", "Heading 2", "Heading 3"],
      ["Heading 1", "Heading 2", "Heading 3", "Heading 4"],
      ["Heading 2", "Heading 3", "Heading 4", "Heading 5"],
      ["Heading 3", "Heading 4", "Heading 5", "Heading 6"],
    ])
  })
})

describe("why a block's read of its view data failed, as the log gets it", () => {
  it("is one line, a secret redacted before it is marked, cut to a notice's limit", () => {
    registerSecret("tok\ten-value")
    expect(shownReadFailure("at tok\ten-value\nnext \u202e")).toBe(
      "at [REDACTED][U+000A]next [U+202E]",
    )
    const long = shownReadFailure("broke ".repeat(LIMITS.maxNoticeChars))
    expect(long.length).toBeLessThanOrEqual(LIMITS.maxNoticeChars)
    expect(long.endsWith("…")).toBe(true)
  })
})
