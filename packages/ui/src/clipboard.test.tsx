import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { installDom } from "./test-dom.ts"

// A copy button's feedback, in a jsdom page (test-dom.ts), as a button the
// window draws uses it.
const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { copyToClipboard, useCopyToClipboard } = await import("./clipboard.ts")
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
const wait = (ms: number) => act(() => Bun.sleep(ms))

describe("a copy button's feedback", () => {
  it("copies the text and says so, then says nothing once its time is up", async () => {
    const written = clipboardOf()
    render(<Button text="prod-deploy" copiedForMs={50} />)
    expect(said()).toBe("")
    await click("Copy")
    expect(written).toEqual(["prod-deploy"])
    expect(said()).toBe("Copied")
    await wait(100)
    expect(said()).toBe("")
  })

  it("says it copied for as long again after each copy", async () => {
    clipboardOf()
    render(<Button text="x" copiedForMs={120} />)
    await click("Copy")
    await wait(80)
    await click("Copy")
    // 160 ms after the first copy, 80 after the second: the second's time isn't up.
    await wait(80)
    expect(said()).toBe("Copied")
    await wait(100)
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
    await wait(100)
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
    await wait(100)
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
    const live = new Set<unknown>()
    const set = globalThis.setTimeout
    const clear = globalThis.clearTimeout
    Reflect.set(globalThis, "setTimeout", (run: () => void, ms: number) => {
      const timer = set(() => {
        live.delete(timer)
        run()
      }, ms)
      live.add(timer)
      return timer
    })
    Reflect.set(globalThis, "clearTimeout", (timer: ReturnType<typeof setTimeout>) => {
      live.delete(timer)
      clear(timer)
    })
    try {
      const { unmount } = render(<Button text="x" copiedForMs={60_000} />)
      await click("Copy")
      expect(said()).toBe("Copied")
      expect(live.size).toBe(1)
      unmount()
      expect(live.size).toBe(0)
    } finally {
      Reflect.set(globalThis, "setTimeout", set)
      Reflect.set(globalThis, "clearTimeout", clear)
    }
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
