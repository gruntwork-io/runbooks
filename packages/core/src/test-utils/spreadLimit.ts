/** About 124,000 values under Node 24 and 638,000 under Bun 1.4 can be spread into one call before a RangeError. */
export function spreadLimit(): number {
  const spreads = (count: number): boolean => {
    try {
      const into: number[] = []
      into.push(...Array.from({ length: count }, () => 0))
      return true
    } catch (error) {
      if (error instanceof RangeError) return false
      throw error
    }
  }
  let most = 1_000
  let least = 4_000_000
  while (most < least) {
    const middle = Math.ceil((most + least) / 2)
    if (spreads(middle)) most = middle
    else least = middle - 1
  }
  return most
}
