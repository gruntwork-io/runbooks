declare const setImmediate: (run: () => void) => unknown
const realImmediate = setImmediate

const TURNS_A_MILLISECOND = 20
const FRAME_MILLIS = 16

/** What bun:test gives a test file: a file of the window's own can't import it. */
interface TestRunner {
  readonly beforeEach: (run: () => void) => void
  readonly afterEach: (run: () => void) => void
  readonly jest: {
    readonly useFakeTimers: () => unknown
    readonly useRealTimers: () => unknown
    readonly advanceTimersByTime: (millis: number) => unknown
  }
}

/** Gives each test timers whose clock goes on by a millisecond every few turns of the event loop, so a wait takes its turns, not its time; `waitFor` moves it 50 ms a look. */
export function quickTimers({ beforeEach, afterEach, jest }: TestRunner): void {
  let running = 0
  let ownFrames: ReadonlyArray<readonly [string, unknown]> = []
  beforeEach(() => {
    jest.useFakeTimers()
    // jsdom's frames come from one interval, which a test's end would leave on a clock that has stopped.
    const frames = {
      requestAnimationFrame: (draw: FrameRequestCallback) =>
        setTimeout(() => draw(performance.now()), FRAME_MILLIS),
      cancelAnimationFrame: clearTimeout,
    }
    ownFrames = Object.keys(frames).flatMap((name) =>
      name in globalThis ? [[name, Reflect.get(globalThis, name)] as const] : [],
    )
    for (const [name] of ownFrames) Reflect.set(globalThis, name, Reflect.get(frames, name))
    const mine = ++running
    let turn = 0
    const tick = () => {
      if (mine !== running || !Object.hasOwn(setTimeout, "clock")) return
      if (++turn % TURNS_A_MILLISECOND === 0) jest.advanceTimersByTime(1)
      realImmediate(tick)
    }
    realImmediate(tick)
  })
  afterEach(() => {
    running++
    for (const [name, own] of ownFrames) Reflect.set(globalThis, name, own)
    jest.useRealTimers()
  })
}
