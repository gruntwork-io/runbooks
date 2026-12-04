/**
 * The words a block's view shows that the engine or the block wrote, as
 * every client gets them: a block's question (`BlockView.question`) and a
 * notice under its description (`BlockView.notices`).
 *
 * Each is redacted (`redactSecrets`), then each invisible character
 * marked, once, here: a window draws them as they are, and an agent, the
 * test CLI and the log get them alike. A line, such as a question's
 * subject, a path, or a heading, has its tabs and line breaks marked too
 * (`markedOneLine`), so none passes for a space; a message keeps them
 * (`markedInvisible`). Redacted first: a mark inside a secret would split
 * it, and the secret would show in pieces around the mark.
 */
import { Array as Arr } from "effect"
import type { Notice, Question } from "@runbooks/blocks-core/contract"
import { cutText } from "../cut-text.ts"
import { markedInvisible, markedOneLine } from "../document/invisible.ts"
import { redactSecrets } from "../domain/vcs/redact.ts"
import { LIMITS } from "./protocol.ts"

/** One line a block wrote, as a view shows it: redacted, then its invisible characters, tabs and line breaks marked. */
const shownLine = (text: string): string => markedOneLine(redactSecrets(text))

/** Text of several lines a block wrote, as a view shows it: redacted, then its invisible characters marked. */
const shownText = (text: string): string => markedInvisible(redactSecrets(text))

/**
 * A block's question as every client gets it, and as a reply names its
 * subject: `subject`, its label and `heading` each one line, `message`
 * several. Not cut: a subject never is, and the engine cuts a label,
 * heading or message as it asks.
 */
export const shownQuestion = ({ subject, subjectLabel, heading, message }: Question): Question => ({
  subject: shownLine(subject),
  ...(subjectLabel === undefined ? {} : { subjectLabel: shownLine(subjectLabel) }),
  heading: shownLine(heading),
  message: shownText(message),
})

/** `text`, cut to `max` characters with an ellipsis. */
export const cutTo = (max: number, text: string): string =>
  text.length <= max ? text : `${cutText(text, max - 1)}…`

/**
 * A notice as a block's view holds it: its heading one line, its message
 * several, each cut to `LIMITS.maxNoticeChars`.
 */
const shownNotice = ({ heading, message }: Notice): Notice => ({
  heading: cutTo(LIMITS.maxNoticeChars, shownLine(heading)),
  message: cutTo(LIMITS.maxNoticeChars, shownText(message)),
})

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
