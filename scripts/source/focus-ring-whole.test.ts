import { describe, expect, it } from "bun:test"
import path from "node:path"
import { trackedText } from "./tracked-text.ts"

const REPO = path.resolve(import.meta.dirname, "../..")

const FAINT = [
  /(?<![\w-])(?:ring|outline|border)-(?:sidebar-)?ring\/[\d[(]/,
  /(?<![\w-])ring-(?!offset-)[a-z][a-z-]*\/[\d[(]/,
  /(?:color-mix\(|\bfrom\s).*var\(--(?:color-)?(?:sidebar-)?ring\)/,
  /(?<![\w-])(?:ring|outline)-\[[^\]]*--(?:color-)?(?:sidebar-)?ring\b[^\]]*\]\//,
]

const FADES_THE_FOCUSED = /(?<![\w-])aria-disabled:opacity-/

const drawsFaint = (line: string): boolean =>
  FADES_THE_FOCUSED.test(line) || FAINT.some((pattern) => pattern.test(line))

describe("the focus ring", () => {
  it.each([
    "focus-visible:ring-2 focus-visible:ring-ring/50",
    "@apply border-border outline-ring/50;",
    "focus-visible:outline-ring/[0.5]",
    "focus-visible:ring-destructive/20 dark:focus-visible:ring-destructive/40",
    "outline-color: color-mix(in oklab, var(--ring) 50%, transparent);",
    "box-shadow: 0 0 0 2px oklch(from var(--color-ring) l c h / 0.5);",
    "ring-[var(--ring)]/50",
    'className="aria-disabled:opacity-50"',
    "aria-disabled:opacity-50 aria-disabled:focus-visible:opacity-100",
    "aria-disabled:opacity-[0.5]",
  ])("is seen faint in %p", (line) => {
    expect(drawsFaint(line)).toBe(true)
  })

  it.each([
    "focus-visible:ring-2 focus-visible:ring-ring",
    "ring-offset-background focus:ring-ring hover:border-ring",
    "ring-1 ring-border",
    "aria-disabled:bg-primary/50 aria-disabled:border-transparent",
  ])("is seen whole in %p", (line) => {
    expect(drawsFaint(line)).toBe(false)
  })

  it("is drawn whole everywhere in the packages and the blocks", () => {
    const faint = trackedText(REPO)
      .filter(
        ([file]) =>
          /^(?:packages|blocks)\/.*\.(?:css|tsx?)$/.test(file) && !/\.test\.tsx?$/.test(file),
      )
      .flatMap(([file, text]) =>
        text
          .split("\n")
          .flatMap((line, at) => (drawsFaint(line) ? [`${file}:${at + 1}: ${line.trim()}`] : [])),
      )
    expect(
      faint,
      "A faded focus ring is under 3:1 against the page: draw it with `ring-ring`, at full strength, and fade an `aria-disabled` control's own colours, not its opacity.",
    ).toEqual([])
  })
})
