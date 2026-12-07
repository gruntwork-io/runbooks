/**
 * The most values this engine spreads into one call, `push(...values)`:
 * about 124,000 under Node 24 and 638,000 under Bun 1.4, past which it
 * throws a `RangeError`. A test that wants the value past it reads it from the engine
 * it runs on.
 */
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
