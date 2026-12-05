/**
 * What a tool's arguments may not hold: a mark (`MARK_PATTERN`).
 *
 * Every tool gives each character a reader doesn't see written as its
 * mark, such as `Caf[U+00AD]e` for a default with a soft hyphen in it
 * (`markedJson`). An agent that sends that text back, as a field's value, a
 * field's name or an option, sends the 12 characters it was shown, not the
 * 4 the runbook holds: the engine would enter them, or look for a field
 * that has no such name. So a tool refuses an argument that holds a mark,
 * and says to send the character itself. A tool gives the agent no raw text
 * beside the marked text: that would undo marking.
 */
import { marksIn } from "@runbooks/core/document/invisible"

/** One problem in a tool's arguments, as the SDK reports one: where, and what. */
export interface MarkRefusal {
  readonly path: ReadonlyArray<string>
  readonly message: string
}

/** The marks one text names, at most: those past them are found once these are sent as themselves. */
const MAX_MARKS_NAMED = 3

/** What is wrong with a text, that `lead` says holds a mark, and what to send in its place. */
function refusalOf(lead: string, text: string): string | undefined {
  const found = marksIn(text, MAX_MARKS_NAMED + 1)
  const [first, ...others] = found.slice(0, MAX_MARKS_NAMED)
  if (first === undefined) return undefined
  if (others.length === 0 && found.length === 1)
    return `${lead} the mark ${first.text}, which stands for a character you can't see: send ${first.name} itself${first.count === 1 ? "," : `, ${first.count} times,`} not the text ${first.text}.`
  const named = [first, ...others]
  const more = found.length > MAX_MARKS_NAMED ? " and others" : ""
  return `${lead} the marks ${named.map((mark) => mark.text).join(", ")}${more}, which stand for characters you can't see: send each character itself (${named.map((mark) => mark.name).join(", ")}${more}), not the text of its mark.`
}

/** A place in the arguments, and the way to it: the one that holds it. */
interface Place {
  readonly value: unknown
  readonly parent: Place | undefined
  readonly key: string | undefined
}

const pathOf = (place: Place): ReadonlyArray<string> => {
  const path: string[] = []
  for (let at: Place | undefined = place; at !== undefined; at = at.parent)
    if (at.key !== undefined) path.push(at.key)
  return path.reverse()
}

/**
 * Each place in `args`, a tool's arguments as the SDK parsed them, whose
 * text holds a mark: a string, or a key of an object. One problem for each,
 * at its path, with the text of its marks and never the rest of the value,
 * which may be a secret. Read once with no recursion, in the order the
 * arguments are written; the SDK has already bounded their elements
 * (`MCP_LIMITS.maxArgumentElements`).
 */
export function refusedMarks(args: unknown): ReadonlyArray<MarkRefusal> {
  const refusals: MarkRefusal[] = []
  const pending: Place[] = [{ value: args, parent: undefined, key: undefined }]
  for (let place = pending.pop(); place !== undefined; place = pending.pop()) {
    const { value } = place
    if (typeof value === "string") {
      const message = refusalOf("Holds", value)
      if (message !== undefined) refusals.push({ path: pathOf(place), message })
    } else if (Array.isArray(value)) {
      for (let index = value.length - 1; index >= 0; index--)
        pending.push({ value: value[index], parent: place, key: String(index) })
    } else if (typeof value === "object" && value !== null) {
      const entries = Object.entries(value)
      for (const [key] of entries) {
        const message = refusalOf("A name in it holds", key)
        if (message !== undefined) refusals.push({ path: pathOf(place), message })
      }
      for (let index = entries.length - 1; index >= 0; index--)
        pending.push({ value: entries[index]![1], parent: place, key: entries[index]![0] })
    }
  }
  return refusals
}
