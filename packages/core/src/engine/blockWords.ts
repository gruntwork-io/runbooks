import { Array as Arr } from "effect"
import type { Notice, Question } from "@runbooks/blocks-core/contract"
import { markedInvisible, markedOneLine, startMarkedWithin } from "../document/invisible.ts"
import { redactSecrets } from "../domain/vcs/redact.ts"
import { LIMITS } from "./protocol.ts"

type Mark = (text: string) => string

const readOf = (max: number, text: string): string => {
  const bound = 2 * max
  if (text.length <= bound) return text
  let end = bound
  if (!/\s/.test(text.charAt(bound))) while (end > 0 && !/\s/.test(text.charAt(end - 1))) end--
  return text.slice(0, end)
}

const shownWithin = (max: number, mark: Mark, text: string): string => {
  const read = readOf(max, text)
  const redacted = redactSecrets(read)
  const shown = mark(redacted)
  if (read.length === text.length && shown.length <= max) return shown
  return `${mark(startMarkedWithin(redacted, max - 1, mark))}…`
}

export type QuestionWords = Omit<Question, "choices">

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

const shownNotice = ({ heading, message }: Notice): Notice => ({
  heading: shownWithin(LIMITS.maxNoticeChars, markedOneLine, heading),
  message: shownWithin(LIMITS.maxNoticeChars, markedInvisible, message),
})

export const shownReadFailure = (message: string): string =>
  shownWithin(LIMITS.maxNoticeChars, markedOneLine, message)

export const noticesWith = (
  held: ReadonlyArray<Notice>,
  notice: Notice,
): Arr.NonEmptyReadonlyArray<Notice> =>
  Arr.append(held.slice(1 - LIMITS.maxNotices), shownNotice(notice))
