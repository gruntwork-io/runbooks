import confetti from "canvas-confetti"

export interface Stage {
  readonly reducedMotion: () => boolean
  readonly make: (options: confetti.GlobalOptions) => confetti.CreateTypes
  readonly events: () => Pick<EventTarget, "addEventListener" | "removeEventListener">
}

const BURST: confetti.Options = { particleCount: 90, spread: 70, startVelocity: 55 }

export function celebration(stage: Stage): () => void {
  let made: confetti.CreateTypes | undefined
  return () => {
    if (stage.reducedMotion()) return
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
    Promise.all([
      cannon({ ...BURST, angle: 60, origin: { x: 0, y: 0.9 } }),
      cannon({ ...BURST, angle: 120, origin: { x: 1, y: 0.9 } }),
    ]).then(stopListening, stopListening)
  }
}

export const celebrate = celebration({
  reducedMotion: () =>
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  make: (options) => confetti.create(undefined, options),
  events: () => window,
})
