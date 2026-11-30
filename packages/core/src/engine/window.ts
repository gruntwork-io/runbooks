/**
 * A bounded list: the last items of a list that only grows, within a count
 * and a number of characters, each item addressed by its place in the whole
 * list. A session's event log and each run's log are one.
 */

/** How much a window keeps: past either bound, its oldest items go. */
export interface WindowBounds<A> {
  readonly items: number
  readonly chars: number
  /** An item's characters, as the bound counts them. */
  readonly charsOf: (item: A) => number
}

/** The last items of a list that only grows, each addressed by its place in the whole list. */
export interface Window<A> {
  /** The place of the first item kept. */
  readonly start: () => number
  /** How many items the list has had. */
  readonly end: () => number
  /**
   * Adds `items`, then drops the oldest until the window holds at most
   * `bounds.items` of them and `bounds.chars` characters. The newest stays
   * whatever its size, so what was just added can be read.
   */
  readonly push: (items: ReadonlyArray<A>) => void
  /** Kept items from `from` (clamped to `start`) up to `to`. */
  readonly slice: (from: number, to?: number) => ReadonlyArray<A>
}

/** A window whose list has had `start` items already, none of them kept. */
export function makeWindow<A>(bounds: WindowBounds<A>, start = 0): Window<A> {
  // items[head] is the first kept. Dropped items stay in front of it until
  // they are more than the kept ones, then go in one splice: a push that
  // drops as many as it adds costs the same however many are kept.
  const items: A[] = []
  const sizes: number[] = []
  let head = 0
  let chars = 0
  return {
    start: () => start,
    end: () => start + items.length - head,
    push: (more) => {
      for (const item of more) {
        const size = bounds.charsOf(item)
        items.push(item)
        sizes.push(size)
        chars += size
      }
      const kept = () => items.length - head
      while (kept() > bounds.items || (kept() > 1 && chars > bounds.chars)) {
        chars -= sizes[head]!
        head++
        start++
      }
      if (head > kept()) {
        items.splice(0, head)
        sizes.splice(0, head)
        head = 0
      }
    },
    slice: (from, to) =>
      items.slice(
        head + Math.max(from, start) - start,
        to === undefined ? undefined : head + Math.max(to, start) - start,
      ),
  }
}
