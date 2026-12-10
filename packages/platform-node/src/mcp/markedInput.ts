/** A tool gives the agent no raw text beside the marked text: that would undo marking. */
import { marksIn } from "@runbooks/core/document/invisible"

export interface MarkRefusal {
  readonly path: ReadonlyArray<string>
  readonly message: string
}

const MAX_MARKS_NAMED = 3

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

export function refusedMarks(args: unknown): ReadonlyArray<MarkRefusal> {
  const refusals: MarkRefusal[] = []
  const pending: Place[] = [{ value: args, parent: undefined, key: undefined }]
  for (let place = pending.pop(); place !== undefined; place = pending.pop()) {
    const { value } = place
    if (typeof value === "string") {
      const message = refusalOf("Holds", value)
      if (message !== undefined) refusals.push({ path: pathOf(place), message })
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
