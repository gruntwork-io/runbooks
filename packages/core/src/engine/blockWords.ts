/**
 * The words a block's view shows that the engine or the block wrote, as
 * every client gets them: a notice under its description
 * (`BlockView.notices`), cut to its limit, and the notices a block holds,
 * at most `LIMITS.maxNotices`.
 */
import { Array as Arr } from "effect"
import type { Notice } from "@runbooks/blocks-core/contract"
import { cutText } from "../cut-text.ts"
import { LIMITS } from "./protocol.ts"

/** `text`, cut to `max` characters with an ellipsis. */
export const cutTo = (max: number, text: string): string =>
  text.length <= max ? text : `${cutText(text, max - 1)}…`

/** A notice as a block's view holds it: its heading and message cut to `LIMITS.maxNoticeChars`. */
const cutNotice = ({ heading, message }: Notice): Notice => ({
  heading: cutTo(LIMITS.maxNoticeChars, heading),
  message: cutTo(LIMITS.maxNoticeChars, message),
})

/**
 * `held`, a block's notices, oldest first, with `notice` after them, as
 * its view holds it (`cutNotice`): the newest `LIMITS.maxNotices`, so
 * past it the oldest go.
 */
export const noticesWith = (
  held: ReadonlyArray<Notice>,
  notice: Notice,
): Arr.NonEmptyReadonlyArray<Notice> =>
  Arr.append(held.slice(1 - LIMITS.maxNotices), cutNotice(notice))
