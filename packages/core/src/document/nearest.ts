import { SAID_CHARS } from "../domain/boilerplate/said.ts"

const MAX_COMPARED = SAID_CHARS

const MAX_CANDIDATES = 500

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
