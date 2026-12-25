const MOST_MILLIS = 10_000
const still = new Int32Array(new SharedArrayBuffer(4))

/** Waits for what another process does while this one's timers are fake. */
export async function untilInRealTime(holds: () => boolean): Promise<void> {
  for (let millis = 0; !holds(); millis++) {
    if (millis === MOST_MILLIS) throw new Error("It did not happen.")
    Atomics.wait(still, 0, 0, 1)
    await new Promise<void>((resolve) => {
      setImmediate(resolve)
    })
  }
}
