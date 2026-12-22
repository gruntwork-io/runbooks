import { readFileSync } from "node:fs"
import path from "node:path"
import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { installDom } from "../testDom.ts"
import { shownText } from "./ansi.ts"

const uninstall = installDom()
afterAll(uninstall)
const { cleanup, render, screen } = await import("@testing-library/react")
const { TerminalText } = await import("./terminalText.tsx")
afterEach(cleanup)

describe("ansi-to-react's default export", () => {
  it("is still CommonJS, so terminalText.tsx unwraps it: once the package ships ESM, drop the unwrap and this test", () => {
    const manifest: unknown = JSON.parse(
      readFileSync(
        path.resolve(import.meta.dirname, "../../../../node_modules/ansi-to-react/package.json"),
        "utf8",
      ),
    )
    expect(manifest).toMatchObject({ main: "lib/index.js" })
    for (const field of ["type", "module", "exports"]) expect(manifest).not.toHaveProperty(field)
  })
})

describe("a line of output", () => {
  it("links a URL in coloured output", () => {
    render(<TerminalText text={"\x1b[1mOpen https://github.com/login/device now\x1b[0m"} />)
    const links = screen.getAllByRole("link")
    expect(links).toHaveLength(1)
    expect(links[0]?.getAttribute("href")).toBe("https://github.com/login/device")
    expect(links[0]?.textContent).toBe("https://github.com/login/device")
  })

  it("links a URL that is a whole colour span", () => {
    render(<TerminalText text={"PR: \x1b[36mhttps://github.com/acme/infra/pull/12\x1b[0m done"} />)
    expect(screen.getByRole("link").getAttribute("href")).toBe(
      "https://github.com/acme/infra/pull/12",
    )
  })

  it("leaves bare file names in coloured output as text", () => {
    // The classic (not fuzzy) linkify mode: .tf is a real TLD.
    render(<TerminalText text={"\x1b[32m+ create\x1b[0m main.tf"} />)
    expect(screen.queryAllByRole("link")).toHaveLength(0)
  })

  it("links a URL in plain output, and a www. one to https", () => {
    render(<TerminalText text="Open https://github.com/login/device or www.example.com now" />)
    expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
      "https://github.com/login/device",
      "https://www.example.com",
    ])
  })

  for (const [what, text] of [
    ["a javascript: URL", "javascript:alert(1)"],
    ["a file: URL", "file:///etc/hosts"],
    ["a data: URL", "data:text/html,<b>x</b>"],
    ["an OSC 8 link to javascript:", "\x1b]8;;javascript:alert(1)\x1b\\click me\x1b]8;;\x1b\\"],
  ]) {
    it(`makes no link of ${what}, on a plain line or a coloured one`, () => {
      const { container } = render(
        <>
          <TerminalText text={`Open ${text} now`} />
          <TerminalText text={`\x1b[31mOpen ${text} now\x1b[0m`} />
        </>,
      )
      expect(container.querySelectorAll(".terminal-text")).toHaveLength(2)
      expect(container.querySelector("a")).toBeNull()
    })
  }

  it("colours with classes, which app.css colours, not inline styles", () => {
    const { container } = render(<TerminalText text={"\x1b[31merror\x1b[0m"} />)
    const red = container.querySelector(".ansi-red-fg")
    expect(red?.textContent).toBe("error")
    expect(container.querySelector("[style]")).toBeNull()
  })

  it("draws each character a reader doesn't see as its code point, in plain and in coloured output, and keeps the colour", () => {
    const plain = render(<TerminalText text={"rm \u202E/tmp\u200B\u200B\u{E0041} \u001b1"} />)
    expect(plain.container.textContent).toBe("rm [U+202E]/tmp[U+200B ×2][U+E0041] [U+001B]1")
    plain.unmount()
    const coloured = render(<TerminalText text={"\x1b[31mred\u202E\x1b[0m \u{E0041}ok"} />)
    expect(coloured.container.textContent).toBe("red[U+202E] [U+E0041]ok")
    expect(coloured.container.querySelector(".ansi-red-fg")?.textContent).toBe("red[U+202E]")
    expect(coloured.container.innerHTML).not.toMatch(/[\u202E\u{E0041}]/u)
    coloured.unmount()
    const stray = render(<TerminalText text={"\x1b[31mred\x1b1x\x1b[0m"} />)
    expect(stray.container.textContent).toBe("red[U+001B]1x")
    expect(stray.container.querySelector(".ansi-red-fg")?.textContent).toBe("red[U+001B]1x")
    expect(stray.container.innerHTML).not.toContain("\u001b")
  })

  for (const [what, text] of [
    ["plain text", "Apply complete! Resources: 3 added"],
    ["a plain line's backspace, shown as it is", "Draft\b!"],
    ["a plain line's escape that isn't CSI", "ok\x1bM next"],
    ["colours", "\x1b[32mCreation complete\x1b[0m after 2s"],
    ["a coloured line's backspaces", "\x1b[32mDraft\b!\x1b[0m Draft"],
    ["a coloured line's carriage returns", "50%\r\x1b[32m100%\x1b[0m done\r\n"],
    ["cursor and mode sequences", "\x1b[2K\x1b[1A\x1b[?25l\x1b[32mok\x1b[0m \x1b[>4;2mup"],
    ["a malformed CSI", "\x1b[32mok\x1b[;\x1b[0m"],
    ["an escape that isn't CSI", "\x1b[32mok\x1bM\x1b= next"],
    ["charset and OSC sequences", "\x1b(B\x1b]11;?\x07\x1b[31merror\x1b[0m"],
    ["a URL", "\x1b[36mhttps://github.com/acme/infra/pull/12\x1b[0m opened"],
    ["hidden characters in plain output", "rm \u202E/\u200Btmp\u{E0041} done"],
    [
      "hidden characters in coloured output",
      "\x1b[31mfail\u202E\x1b[0m \u200B\u200B\x1b[2K ok\x1bM",
    ],
  ] as const)
    it(`draws the text shownText gives, for ${what}`, () => {
      const { container } = render(<TerminalText text={text} />)
      expect(container.textContent).toBe(shownText(text))
    })
})
