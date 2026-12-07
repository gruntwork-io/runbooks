/**
 * How much longer `run` takes on one input made of 16n units than on 16
 * inputs of n units each: the same text, so about 1 when `run` is linear in
 * it and about 16 when it is quadratic. Another process on the machine only
 * ever adds time, so the two sides are timed in turn and each is its fastest
 * of three: a slow moment slows one sample, not one side.
 */
export function bigOverSmall(
  run: (input: string) => unknown,
  make: (n: number) => string,
  n: number,
  reps: number,
): number {
  const small = make(n)
  const big = make(16 * n)
  const time = (input: string, times: number) => {
    const start = performance.now()
    for (let i = 0; i < times; i++) run(input)
    return performance.now() - start
  }
  time(small, 16 * reps) // so neither side pays for the first compile
  const smalls: number[] = []
  const bigs: number[] = []
  for (let i = 0; i < 3; i++) {
    smalls.push(time(small, 16 * reps))
    bigs.push(time(big, reps))
  }
  return Math.min(...bigs) / Math.min(...smalls)
}
