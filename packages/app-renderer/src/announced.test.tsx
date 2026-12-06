import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from "bun:test"
import { installDom } from "./testDom.ts"

// The two status regions a screen reader announces, in a jsdom page
// (testDom.ts). Time is the test's: the timers are fake, and a test moves
// them by the milliseconds the window waits, so it holds under any load.
const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen } = await import("@testing-library/react")
const { Announced, StatusRegion } = await import("./announced.tsx")
beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())
afterEach(cleanup)

const region = () => screen.getByRole("status")
/** Lets `ms` milliseconds pass: each timer due by then runs. */
const wait = (ms: number) => act(() => void jest.advanceTimersByTime(ms))

describe("a status drawn as something is posted", () => {
  it("is drawn empty, and says its words 100 milliseconds later", () => {
    render(<Announced>Saved</Announced>)
    expect(region().textContent).toBe("")
    wait(99)
    expect(region().textContent).toBe("")
    wait(1)
    expect(region().textContent).toBe("Saved")
  })

  it("is for a screen reader alone", () => {
    render(<Announced>Saved</Announced>)
    expect(region().classList.contains("sr-only")).toBe(true)
  })
})

describe("a status drawn once and kept", () => {
  it("says nothing until it has something to say", () => {
    render(<StatusRegion said={undefined} />)
    wait(1_000)
    expect(region().textContent).toBe("")
  })

  it("says what it has to say 100 milliseconds after it has it", () => {
    const { rerender } = render(<StatusRegion said={undefined} />)
    rerender(<StatusRegion said={{ words: "Step 3 of 5" }} />)
    expect(region().textContent).toBe("")
    wait(99)
    expect(region().textContent).toBe("")
    wait(1)
    expect(region().textContent).toBe("Step 3 of 5")
  })

  it("is for a screen reader alone", () => {
    render(<StatusRegion said={{ words: "Step 3 of 5" }} />)
    expect(region().classList.contains("sr-only")).toBe(true)
  })

  it("empties at once for words that repeat the last, and says them again 100 milliseconds later", () => {
    const { rerender } = render(<StatusRegion said={{ words: "Step 3 of 5" }} />)
    const kept = region()
    wait(100)
    expect(kept.textContent).toBe("Step 3 of 5")
    rerender(<StatusRegion said={{ words: "Step 3 of 5" }} />)
    expect(region()).toBe(kept)
    expect(kept.textContent).toBe("")
    wait(99)
    expect(kept.textContent).toBe("")
    wait(1)
    expect(kept.textContent).toBe("Step 3 of 5")
  })

  it("says nothing once it has nothing to say again", () => {
    const { rerender } = render(<StatusRegion said={{ words: "Step 3 of 5" }} />)
    wait(100)
    rerender(<StatusRegion said={undefined} />)
    expect(region().textContent).toBe("")
  })
})
