/** Big over small time: about 1 when `run` is linear in the text, about 16 when it is quadratic. */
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
