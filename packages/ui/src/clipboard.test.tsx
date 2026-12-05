import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from "bun:test"
import { installDom } from "./test-dom.ts"

// A copy button's feedback, in a jsdom page (test-dom.ts), as a button the
// window draws uses it. Time is the test's: the timers are fake, and a test
// moves them by the milliseconds the button says, so it holds under any load.
const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { copyToClipboard, useCopyToClipboard } = await import("./clipboard.ts")
beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())
afterEach(cleanup)
afterEach(() => Reflect.deleteProperty(navigator, "clipboard"))

/** The page's clipboard: each write is kept, and takes `answer`. */
function clipboardOf(answer: () => Promise<void> = () => Promise.resolve()) {
  const written: string[] = []
  Object.defineProperty(navigator, "clipboard", {
    value: {
      writeText: (text: string) => {
        written.push(text)
        return answer()
      },
    },
    configurable: true,
  })
  return written
}

/** A button that copies `text`, and says what its last copy came to. */
function Button({
  text,
  copiedForMs,
  notCopiedForMs,
}: {
  readonly text: string
  readonly copiedForMs?: number
  readonly notCopiedForMs?: number
}) {
  const { result, copy, notCopied } = useCopyToClipboard({
    ...(copiedForMs === undefined ? {} : { copiedForMs }),
    ...(notCopiedForMs === undefined ? {} : { notCopiedForMs }),
  })
  return (
    <>
      <button type="button" onClick={() => copy(text)}>
        Copy
      </button>
      <button type="button" onClick={() => notCopied("Nothing to copy.")}>
        Nothing
      </button>
      <p data-testid="said">
        {result === undefined
          ? ""
          : result._tag === "Copied"
            ? "Copied"
            : `Not copied: ${result.reason}`}
      </p>
    </>
  )
}

const said = () => screen.getByTestId("said").textContent
const click = (name: string) => act(async () => void fireEvent.click(screen.getByText(name)))
/** Lets `ms` milliseconds pass: each timer due by then runs. */
const wait = (ms: number) => act(() => void jest.advanceTimersByTime(ms))

describe("a copy button's feedback", () => {
  it("copies the text and says so, then says nothing once its time is up", async () => {
    const written = clipboardOf()
    render(<Button text="prod-deploy" copiedForMs={50} />)
    expect(said()).toBe("")
    await click("Copy")
    expect(written).toEqual(["prod-deploy"])
    expect(said()).toBe("Copied")
    wait(49)
    expect(said()).toBe("Copied")
    wait(1)
    expect(said()).toBe("")
  })

  it("says it copied for as long again after each copy", async () => {
    clipboardOf()
    render(<Button text="x" copiedForMs={120} />)
    await click("Copy")
    wait(80)
    await click("Copy")
    // 199 ms after the first copy, 119 after the second: the second's time isn't up.
    wait(119)
    expect(said()).toBe("Copied")
    wait(1)
    expect(said()).toBe("")
  })

  it("says why the clipboard took nothing, until the next copy, which says it copied", async () => {
    let refuse = true
    clipboardOf(() =>
      refuse ? Promise.reject(new Error("Write permission denied.")) : Promise.resolve(),
    )
    render(<Button text="x" copiedForMs={50} />)
    await click("Copy")
    expect(said()).toBe("Not copied: Write permission denied.")
    wait(60_000)
    expect(said()).toBe("Not copied: Write permission denied.")
    refuse = false
    await click("Copy")
    expect(said()).toBe("Copied")
  })

  it("says why it took nothing for as long as the button says, when it says", async () => {
    clipboardOf(() => Promise.reject(new Error("Busy.")))
    render(<Button text="x" notCopiedForMs={50} />)
    await click("Copy")
    expect(said()).toBe("Not copied: Busy.")
    wait(49)
    expect(said()).toBe("Not copied: Busy.")
    wait(1)
    expect(said()).toBe("")
  })

  it("says why nothing was copied when the caller had nothing to copy, writing nothing", async () => {
    const written = clipboardOf()
    render(<Button text="x" />)
    await click("Nothing")
    expect(said()).toBe("Not copied: Nothing to copy.")
    expect(written).toEqual([])
  })

  it("leaves no timer behind once the button goes", async () => {
    clipboardOf()
    const { unmount } = render(<Button text="x" copiedForMs={60_000} />)
    await click("Copy")
    expect(said()).toBe("Copied")
    expect(jest.getTimerCount()).toBe(1)
    unmount()
    expect(jest.getTimerCount()).toBe(0)
  })
})

describe("a copy with no button", () => {
  it("says the clipboard took it", async () => {
    const written = clipboardOf()
    expect(await copyToClipboard("1.2.3")).toEqual({ _tag: "Copied" })
    expect(written).toEqual(["1.2.3"])
  })

  it("says why, and doesn't reject, when the page has no clipboard", async () => {
    const result = await copyToClipboard("1.2.3")
    expect(result._tag).toBe("NotCopied")
  })
})
