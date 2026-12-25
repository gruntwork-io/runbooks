import { StringDecoder } from "node:string_decoder"
import { cutText } from "@runbooks/core/cut-text"

export const MAX_LINE_LENGTH = 64 * 1024

export interface LineSplitter {
  readonly write: (chunk: Buffer) => void
  readonly end: () => void
}

export function lineSplitter(
  onLine: (line: string, continues: boolean) => void,
  maxLength: number = MAX_LINE_LENGTH,
): LineSplitter {
  const decoder = new StringDecoder("utf8")
  let rest = ""
  const pieces = (text: string): string => {
    while (text.length > maxLength) {
      const piece = cutText(text, maxLength)
      onLine(piece, true)
      text = text.slice(piece.length)
    }
    return text
  }
  const take = (text: string, ended: boolean) => {
    rest += text
    let start = 0
    for (const found of rest.matchAll(/\r\n|\r|\n/g)) {
      if (!ended && found[0] === "\r" && found.index === rest.length - 1) break
      onLine(pieces(rest.slice(start, found.index)), false)
      start = found.index + found[0].length
    }
    const left = rest.slice(start)
    const held = left.endsWith("\r") ? "\r" : ""
    rest = pieces(left.slice(0, left.length - held.length)) + held
    if (ended && rest !== "") {
      onLine(rest, false)
      rest = ""
    }
  }
  return {
    write: (chunk) => take(decoder.write(chunk), false),
    end: () => take(decoder.end(), true),
  }
}
