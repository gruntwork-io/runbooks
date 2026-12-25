declare const setImmediate: (run: () => void) => unknown
const realImmediate = setImmediate

const TURNS_A_MILLISECOND = 20
const FRAME_MILLIS = 16
const QUIET_MILLIS = 5
const MOST_LEFT_MILLIS = 2_000

const ACT_FLAG = "IS_REACT_ACT_ENVIRONMENT"
const NOTHING_OPEN = "nothing open"

/** Bun gives these to each module a test loads: a file of the window's own can't import bun:test. */
declare const beforeEach: (run: () => void) => void
declare const afterEach: (run: () => Promise<void>) => void
declare const jest: {
  readonly useFakeTimers: () => unknown
  readonly useRealTimers: () => unknown
  readonly isFakeTimers: () => boolean
  readonly advanceTimersByTime: (millis: number) => unknown
}

/** jsdom's frames come from one interval, which a test's end would leave on a clock that has stopped. */
const FRAMES: Readonly<Record<string, unknown>> = {
  requestAnimationFrame: (draw: FrameRequestCallback) =>
    setTimeout(() => draw(performance.now()), FRAME_MILLIS),
  cancelAnimationFrame: clearTimeout,
}

/** Bun sets `clock` on fake timers, and Testing Library knows them by it. */
function seenAsFake(seen: boolean): void {
  if (seen) Reflect.set(setTimeout, "clock", true)
  else Reflect.deleteProperty(setTimeout, "clock")
}

/** False once a test has started or ended bun's fake timers itself. */
const areQuick = () => jest.isFakeTimers() && !Object.hasOwn(setTimeout, "clock")

function start(): () => void {
  jest.useFakeTimers()
  // Seen as fake, the timers would be moved 50 ms a look by `waitFor`, past what the page shows between.
  seenAsFake(false)
  const ownFrames = Object.keys(FRAMES).flatMap((name) =>
    name in globalThis ? [[name, Reflect.get(globalThis, name)] as const] : [],
  )
  for (const [name] of ownFrames) Reflect.set(globalThis, name, FRAMES[name])
  let running = true
  let turn = 0
  const tick = () => {
    if (!running || !areQuick()) return
    if (++turn % TURNS_A_MILLISECOND === 0) jest.advanceTimersByTime(1)
    realImmediate(tick)
  }
  realImmediate(tick)
  return () => {
    if (!running) return
    running = false
    for (const [name, own] of ownFrames) Reflect.set(globalThis, name, own)
    jest.useRealTimers()
  }
}

/** Testing Library makes a wait's observer with `window.MutationObserver`, which isn't the global a page's own code names. */
function watchObservers(): () => void {
  const page = window
  const own = page.MutationObserver
  const made: MutationObserver[] = []
  page.MutationObserver = class extends own {
    constructor(run: MutationCallback) {
      super(run)
      made.push(this)
    }
  }
  return () => {
    made.forEach((observer) => observer.disconnect())
    page.MutationObserver = own
  }
}

/** Testing Library makes React's flag true in an act and false in a wait, then puts back what it found. */
const waitIsOpen = () => typeof Reflect.get(globalThis, ACT_FLAG) === "boolean"

/** Moves the clock until the act that a test left open ends. A `waitFor` rejects at its next look, on finding fake timers, but goes on observing the page. */
async function endLeftWait(): Promise<void> {
  let quiet = 0
  for (let millis = 0; quiet < QUIET_MILLIS && millis < MOST_LEFT_MILLIS; millis++) {
    await new Promise<void>((resolve) => {
      if (jest.isFakeTimers()) {
        seenAsFake(true)
        jest.advanceTimersByTime(1)
        seenAsFake(false)
        realImmediate(resolve)
      } else setTimeout(resolve, 1)
    })
    quiet = waitIsOpen() ? 0 : quiet + 1
  }
}

let stop = () => {}

/** Gives each test timers whose clock goes on by a millisecond every few turns of the event loop, so a wait takes its turns, not its time. */
export function quickTimers(): void {
  let ownFlag: unknown
  let unwatch: (() => void) | undefined
  beforeEach(() => {
    ownFlag = Reflect.get(globalThis, ACT_FLAG)
    Reflect.set(globalThis, ACT_FLAG, NOTHING_OPEN)
    unwatch = typeof window === "undefined" ? undefined : watchObservers()
    stop = start()
  })
  afterEach(async () => {
    // A test that ran out of time is still in its wait, and React draws nothing for the tests after it while its act is open.
    if (waitIsOpen()) await endLeftWait()
    unwatch?.()
    stop()
    Reflect.set(globalThis, ACT_FLAG, ownFlag)
  })
}

/** Called first by a test that waits for a real worker, or that moves the clock itself. */
export function realTimers(): void {
  stop()
}
