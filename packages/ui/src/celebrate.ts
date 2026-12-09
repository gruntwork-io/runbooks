/**
 * The confetti the window fires as the runbook is finished, as today's
 * (web/src/components/mdx/Finish/celebrate.ts): by a block's view as its
 * run finishes the session, and by the frame as the person marks done a
 * block whose run would (`MarkDone`). A burst from each bottom
 * corner of the window, aimed up and in, on a full-window canvas that takes
 * no pointer, so it never blocks the page. The library removes the canvas
 * when the last piece falls, in about 3 seconds. Escape, or a click
 * anywhere, clears it at once. Nothing fires while the person asks for
 * less motion (`prefers-reduced-motion`), which is read each time, not
 * once: the library reads it only as it makes its cannon, so it would miss
 * a change made after the first burst.
 */
import confetti from "canvas-confetti"

/** What a celebration needs from the page it fires on. */
export interface Stage {
  /** Whether the person asks for less motion now. */
  readonly reducedMotion: () => boolean
  /** Makes the cannon, which the celebration makes once, with these options. */
  readonly make: (options: confetti.GlobalOptions) => confetti.CreateTypes
  /** Where Escape and a click are heard. */
  readonly events: () => Pick<EventTarget, "addEventListener" | "removeEventListener">
}

const BURST: confetti.Options = { particleCount: 90, spread: 70, startVelocity: 55 }

/** A celebration on `stage`: each call fires one, unless the person asks for less motion. */
export function celebration(stage: Stage): () => void {
  let made: confetti.CreateTypes | undefined
  return () => {
    if (stage.reducedMotion()) return
    // On the page's own thread: the library's default draws in a blob:
    // Worker, which the window's Content-Security-Policy refuses
    // (packages/app-main/src/contentSecurityPolicy.ts).
    made ??= stage.make({ resize: true, useWorker: false })
    const cannon = made
    const events = stage.events()
    const dismiss = () => cannon.reset()
    const onKeyDown = (event: Event) => {
      if ("key" in event && event.key === "Escape") dismiss()
    }
    events.addEventListener("keydown", onKeyDown)
    events.addEventListener("pointerdown", dismiss, true)
    const stopListening = () => {
      events.removeEventListener("keydown", onKeyDown)
      events.removeEventListener("pointerdown", dismiss, true)
    }
    // The two bursts share one animation, so both settle when it ends or is cleared.
    Promise.all([
      cannon({ ...BURST, angle: 60, origin: { x: 0, y: 0.9 } }),
      cannon({ ...BURST, angle: 120, origin: { x: 1, y: 0.9 } }),
    ]).then(stopListening, stopListening)
  }
}

/** The celebration on the window's page. */
export const celebrate = celebration({
  reducedMotion: () =>
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  make: (options) => confetti.create(undefined, options),
  events: () => window,
})
