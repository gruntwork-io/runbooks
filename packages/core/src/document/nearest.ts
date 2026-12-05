/**
 * The longest name `nearest` compares, in either place. Comparing two names
 * costs the product of their lengths, so no pair costs more than 3,600
 * steps. A name, an id or a prop is shorter, and a message quotes at most
 * 60 characters of a config's text (`said`), so a suggestion that long
 * would be cut too.
 */
const MAX_COMPARED = 60

/**
 * The most candidates `nearest` compares. A search takes at most
 * `MAX_CANDIDATES` x `MAX_COMPARED`^2 steps, about 1.8 million, so a form
 * of 12,000 fields read 100 times costs what 100 searches of 500 do, not
 * 24 times that. A form holds a few dozen fields, a module's inputs a
 * hundred or two, and a runbook a few dozen ids.
 */
export const MAX_CANDIDATES = 500

/**
 * The candidate an author most likely meant by `written`: the same name in
 * another case, or one a few edits away. Undefined when none is close, for
 * a name, or beside a candidate, over `MAX_COMPARED` characters, and when
 * there are more than `MAX_CANDIDATES` candidates: none of them is compared.
 */
export function nearest(written: string, candidates: Iterable<string>): string | undefined {
  const lower = written.toLowerCase()
  if (lower.length > MAX_COMPARED) return undefined
  const names: string[] = []
  for (const candidate of candidates) {
    if (names.length === MAX_CANDIDATES) return undefined
    names.push(candidate)
  }
  let best: string | undefined
  let bestDistance = Math.max(1, Math.floor(written.length / 3)) + 1
  for (const candidate of names) {
    if (candidate === written || candidate.length > MAX_COMPARED) continue
    const other = candidate.toLowerCase()
    // Two names are at least as many edits apart as their lengths differ.
    if (other.length > MAX_COMPARED || Math.abs(other.length - lower.length) >= bestDistance)
      continue
    const distance = other === lower ? 0 : editDistance(lower, other)
    if (distance < bestDistance) {
      best = candidate
      bestDistance = distance
    }
  }
  return best
}

/** Levenshtein distance. */
function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    for (let j = 1; j <= b.length; j++) {
      const substitution = previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)
      current.push(Math.min(previous[j]! + 1, current[j - 1]! + 1, substitution))
    }
    previous = current
  }
  return previous[b.length]!
}
