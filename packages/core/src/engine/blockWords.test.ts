/**
 * The words a block's view shows that the engine or the block wrote
 * (`blockWords.ts`): redacted, then marked, once. The engine posts a
 * notice one at a time, and clears a block's as its next run starts, so
 * no run of today's blocks reaches the limit: these post past it
 * directly.
 */
import { afterEach, describe, expect, it } from "bun:test"
import type { Notice } from "@runbooks/blocks-core/contract"
import { clearRegisteredSecrets, registerSecret } from "../domain/vcs/redact.ts"
import { noticesWith, shownQuestion } from "./blockWords.ts"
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
