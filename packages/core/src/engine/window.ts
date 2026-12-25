export interface WindowBounds<A> {
  readonly items: number
  readonly chars: number
  readonly charsOf: (item: A) => number
}

export interface Window<A> {
  readonly start: () => number
  readonly end: () => number
  readonly push: (items: ReadonlyArray<A>) => void
  readonly slice: (from: number, to?: number) => ReadonlyArray<A>
}

export function batches<A>(
  items: ReadonlyArray<A>,
  size: (item: A) => number,
  limit: number,
): Array<readonly [number, ReadonlyArray<A>]> {
  const runs: Array<readonly [number, Array<A>]> = []
  let total = 0
  items.forEach((item, at) => {
    const itemSize = size(item)
    const current = runs.at(-1)
    if (current === undefined || total + itemSize > limit) {
      runs.push([at, [item]])
      total = itemSize
    } else {
      current[1].push(item)
      total += itemSize
    }
  })
  return runs
}

export function makeWindow<A>(bounds: WindowBounds<A>, start = 0): Window<A> {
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
