const ESC = "\u001b"
const BEL = "\u0007"
const ST = `${ESC}\\`

const isLetter = (char: string | undefined) => char !== undefined && /^[a-zA-Z]$/u.test(char)

const isAny = (char: string | undefined) =>
  char !== undefined && char !== "\n" && char !== "\r" && char !== "\u2028" && char !== "\u2029"

export function sequenceEnd(text: string, at: number): number {
  const next = text[at + 1]
  if (next === "[") {
    let end = at + 2
    while (end < text.length && /^[0-9;:?]$/u.test(text[end]!)) end++
    return isLetter(text[end]) ? end + 1 : -1
  }
  if (next === "]") return oscEnd(text, at)
  if (next !== undefined && "()*/+-".includes(next)) return isAny(text[at + 2]) ? at + 3 : -1
  return isLetter(next) ? at + 2 : -1
}

export function stripAnsi(text: string): string {
  if (!text.includes(ESC)) return text
  let kept = ""
  let at = 0
  while (at < text.length) {
    const esc = text.indexOf(ESC, at)
    if (esc < 0) {
      kept += text.slice(at)
      break
    }
    kept += text.slice(at, esc)
    const end = sequenceEnd(text, esc)
    if (end < 0) {
      kept += ESC
      at = esc + 1
    } else at = end
  }
  return kept
}

export function charsetEnd(text: string, at: number): number {
  const next = text[at + 1]
  if (next === undefined || !"()*/+-".includes(next)) return -1
  return isAny(text[at + 2]) ? at + 3 : at + 2
}

export function oscEnd(text: string, at: number): number {
  if (text[at + 1] !== "]") return -1
  let end = at + 2
  while (end < text.length && text[end] !== BEL && text[end] !== ESC) end++
  if (text[end] === BEL) return end + 1
  return text.startsWith(ST, end) ? end + ST.length : end
}
