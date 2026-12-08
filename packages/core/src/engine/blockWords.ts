/**
 * The words a block's view shows that the engine or the block wrote, as
 * every client gets them: a block's question (`BlockView.question`) and a
 * notice under its description (`BlockView.notices`); and why its read of
 * its view data failed, which only the session's log gets.
 *
 * Each is redacted (`redactSecrets`), then each invisible character
 * marked, once, here: a window draws them as they are, and an agent, the
 * test CLI and the log get them alike. A line, such as a question's
 * subject, a path, or a heading, has its tabs and line breaks marked too
 * (`markedOneLine`), so none passes for a space; a message keeps them
 * (`markedInvisible`).
 *
 * - Only a text's start is redacted (`readOf`), twice the limit: the
 *   redaction takes time that grows faster than its text, a run of
 *   `oauth2:` with no `@` after it longest, and the engine shows these
 *   in the session's lock.
 * - Redacted before it is marked: a mark inside a secret would split it,
 *   and the secret would show in pieces around the mark.
 * - Cut to the limit once marked, as a mark is longer than the character
 *   it names, never inside a mark (`startMarkedWithin`).
 */
import { Array as Arr } from "effect"
import type { Notice, Question } from "@runbooks/blocks-core/contract"
import { markedInvisible, markedOneLine, startMarkedWithin } from "../document/invisible.ts"
import { redactSecrets } from "../domain/vcs/redact.ts"
import { LIMITS } from "./protocol.ts"

/** How a text is marked: `markedOneLine` for a line, `markedInvisible` for several. */
type Mark = (text: string) => string

/**
 * The start of `text` that is redacted when a view shows at most `max`
 * characters of it: all of it, up to twice `max`. Past that it is cut
 * there, and the run of characters other than whitespace that the cut
 * splits goes too. No secret holds whitespace, so a secret the cut splits,
 * whose start the redaction can't tell for one, never shows, however
 * much the secrets before it shrink as they are redacted.
 */
const readOf = (max: number, text: string): string => {
  const bound = 2 * max
  if (text.length <= bound) return text
  let end = bound
  if (!/\s/.test(text.charAt(bound))) while (end > 0 && !/\s/.test(text.charAt(end - 1))) end--
  return text.slice(0, end)
}

/**
 * `text` as a view shows it, `mark` marking it, in at most `max`
 * characters: its start redacted (`readOf`), then marked, then, when that
 * is longer than `max` or the start is not all of `text`, cut to the
 * longest start whose marks fit before an ellipsis.
 */
const shownWithin = (max: number, mark: Mark, text: string): string => {
  const read = readOf(max, text)
  const redacted = redactSecrets(read)
  const shown = mark(redacted)
  if (read.length === text.length && shown.length <= max) return shown
  return `${mark(startMarkedWithin(redacted, max - 1, mark))}…`
}

/** A question's words: all of it but the choices it offers, which the engine shows as the block's. */
export type QuestionWords = Omit<Question, "choices">

/**
 * A block's question as every client gets it, and as a reply names its
 * subject: `subject`, its label and `heading` each one line, `message`
 * several, the label, heading and message each cut to
 * `LIMITS.maxQuestionChars`. A subject is never cut, as a reply names it:
 * one longer than the limit as written is left as it is, unread, for the
 * engine refuses it by its length and shows none of it.
 */
export const shownQuestion = ({
  subject,
  subjectLabel,
  heading,
  message,
}: QuestionWords): QuestionWords => ({
  subject:
    subject.length > LIMITS.maxQuestionChars ? subject : markedOneLine(redactSecrets(subject)),
  ...(subjectLabel === undefined
    ? {}
    : { subjectLabel: shownWithin(LIMITS.maxQuestionChars, markedOneLine, subjectLabel) }),
  heading: shownWithin(LIMITS.maxQuestionChars, markedOneLine, heading),
  message: shownWithin(LIMITS.maxQuestionChars, markedInvisible, message),
})

/**
 * A notice as a block's view holds it: its heading one line, its message
 * several, each cut to `LIMITS.maxNoticeChars`.
 */
const shownNotice = ({ heading, message }: Notice): Notice => ({
  heading: shownWithin(LIMITS.maxNoticeChars, markedOneLine, heading),
  message: shownWithin(LIMITS.maxNoticeChars, markedInvisible, message),
})

/**
 * Why a block's read of its view data failed, its defect's message, as the
 * session's log gets it: one line, cut to `LIMITS.maxNoticeChars`, as a
 * notice's heading is.
 */
export const shownReadFailure = (message: string): string =>
  shownWithin(LIMITS.maxNoticeChars, markedOneLine, message)

/**
 * `held`, a block's notices, oldest first, with `notice` after them, as
 * its view holds it (`shownNotice`): the newest `LIMITS.maxNotices`, so
 * past it the oldest go.
 */
export const noticesWith = (
  held: ReadonlyArray<Notice>,
  notice: Notice,
): Arr.NonEmptyReadonlyArray<Notice> =>
  Arr.append(held.slice(1 - LIMITS.maxNotices), shownNotice(notice))
