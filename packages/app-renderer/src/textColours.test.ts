import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"

const css = readFileSync(new URL("./app.css", import.meta.url), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
)

const RULES = Array.from(css.matchAll(/([^{};]+)\{([^{}]*)\}/g), ([, selectors, body]) => ({
  selectors: selectors!.split(/,\s*\n/).map((selector) => selector.replace(/\s+/g, " ").trim()),
  utilities: body!.split(/[\s;]+/),
}))

function utilitiesOf(selector: string): string[] {
  const found = RULES.filter((rule) => rule.selectors.includes(selector))
  if (found.length === 0) throw new Error(`app.css has no rule for ${selector}`)
  return found.flatMap((rule) => rule.utilities)
}

describe("green words outside the blocks", () => {
  it.each([
    ".progress-count[data-finished]",
    ".contents-tally[data-done]",
    ".contents-number > .contents-tick",
    '.contents-row > .contents-mark[data-mark="done"]',
    ".issues-copy[data-copied]",
    '.files-card-summary > [data-count="added"]',
    '.files-card-summary[data-change="Added"]',
    '.files-mark[data-change="Added"]',
    ".files-additions",
    '.files-diff-table tr[data-kind="addition"] > .files-diff-prefix',
    '.pending-tag[data-tone="template"]',
    '.pending-mark[data-change="created"]',
    ".sessions-badge-finished",
  ])("are in the darker green: %s", (selector) => {
    const utilities = utilitiesOf(selector)
    expect(utilities).toContain("text-success-muted-foreground")
    expect(utilities).not.toContain("text-success")
  })
})

describe("a red button with white on it", () => {
  it.each([".trust button", ".sessions-icon-delete"])(
    "keeps one red in both themes: %s",
    (selector) => {
      const utilities = utilitiesOf(selector)
      expect(utilities).toContain("bg-destructive-fill")
      expect(utilities).toContain("hover:bg-destructive-fill/90")
      expect(utilities).not.toContain("bg-destructive")
    },
  )
})

it("starts a form's highlighted choice, and no other, with a 2 px bar of the ring's colour", () => {
  expect(utilitiesOf('.form-choices-popover [cmdk-item][data-selected="true"]::before')).toEqual(
    expect.arrayContaining(["absolute", "inset-y-1", "left-0", "w-0.5", "bg-ring"]),
  )
})

it("draws the focus ring on a block's ID that is open, as the keyboard opens it", () => {
  expect(utilitiesOf('.block-id[data-open="true"]')).toEqual(
    expect.arrayContaining(["focus-visible:ring-2", "focus-visible:ring-ring"]),
  )
})
