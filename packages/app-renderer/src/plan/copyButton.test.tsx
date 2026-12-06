import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { installDom } from "../testDom.ts"

// What a copy button of a plan says it copies: a plan's address can be as
// long as the plan allows, and a tooltip is one line, so it says the start of
// a long one and that it cut it. A click copies the whole of it.

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { CopyButton } = await import("./copyButton.tsx")
afterEach(cleanup)

/** The page's clipboard, which the window writes through (`@runbooks/ui/clipboard`). */
function clipboardThat(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText, readText: () => Promise.resolve("") },
    configurable: true,
  })
}
const held: string[] = []
beforeEach(() => {
  held.length = 0
  clipboardThat((text) => {
    held.push(text)
    return Promise.resolve()
  })
})
afterEach(() => Reflect.deleteProperty(navigator, "clipboard"))

/** What the open tooltip says. */
const says = (): string =>
  screen
    .queryAllByRole("tooltip")
    .map((tip) => tip.textContent)
    .join("")

/** A button for `value`, clicked: the tooltip it opens says what the copy came to. */
async function copied(value: string) {
  render(<CopyButton value={value} what="address" />)
  const button = screen.getByRole("button")
  await act(async () => {
    fireEvent.click(button)
  })
  return { button, said: says() }
}

/** A value of exactly `length` characters, as an address starts. */
const address = (length: number): string => `aws_s3_bucket.${"a".repeat(length)}`.slice(0, length)

describe("a copy button of a plan's address", () => {
  it("says the start of a long address and that it cut it, and copies all of it", async () => {
    const value = address(4000)
    const { said } = await copied(value)
    expect(said).toBe(`Copied ${value.slice(0, 99)}…`)
    expect(held).toEqual([value])
  })

  it("says the start of a long address on hover, and names the button by all of it", () => {
    const value = address(4000)
    render(<CopyButton value={value} what="address" />)
    const button = screen.getByRole("button")
    act(() => button.focus())
    expect(says()).toBe(`Copy address ${value.slice(0, 99)}…`)
    expect(button.getAttribute("aria-label")).toBe(`Copy address ${value}`)
  })

  it("says the start of a long address when the clipboard takes nothing", async () => {
    clipboardThat(() => Promise.reject(new Error("Document is not focused.")))
    const value = address(4000)
    const { said } = await copied(value)
    expect(said).toBe(`${value.slice(0, 99)}… was not copied: Document is not focused.`)
  })

  it("says an address of 100 characters whole, and one of 101 cut", async () => {
    const fits = address(100)
    expect((await copied(fits)).said).toBe(`Copied ${fits}`)
    cleanup()
    const over = address(101)
    expect((await copied(over)).said).toBe(`Copied ${over.slice(0, 99)}…`)
  })

  // An emoji is two UTF-16 units and one character. With 97, 98 and 99
  // characters before it, it is the 98th, the 99th and the 100th: the first
  // fits whole, and a cut by units would end the other two on its first unit.
  it("cuts at a character, not a UTF-16 unit: an emoji at the cut is whole or left out, never half", async () => {
    const cases = [
      [97, `${"a".repeat(97)}\u{1F600}…`],
      [98, `${"a".repeat(98)}…`],
      [99, `${"a".repeat(99)}…`],
    ] as const
    for (const [before, shown] of cases) {
      const { said } = await copied(`${"a".repeat(before)}\u{1F600}${"b".repeat(300)}`)
      // In a unicode pattern, only half of a pair is a surrogate.
      expect(/\p{Surrogate}/u.test(said)).toBe(false)
      expect(said).toBe(`Copied ${shown}`)
      cleanup()
    }
  })

  it("cuts a long address with hidden characters in it where its marks still fit, never inside one", async () => {
    const value = `a\u202e${"b".repeat(300)}`
    const { said } = await copied(value)
    const shown = said.slice("Copied ".length)
    expect(shown).toMatch(/^a\[U\+202E\]b+…$/)
    expect(shown.length).toBe(100)
  })
})
