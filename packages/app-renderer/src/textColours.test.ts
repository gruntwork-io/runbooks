import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { contrast, resolveVar, themeOf } from "./test-utils/themeColors.ts"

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

it("edges a new file's card in green and a changed one's in amber, and scrolls the tree and the cards, whose text can be selected", () => {
  expect(utilitiesOf(".files-card")).toContain("border-border")
  expect(utilitiesOf('.files-card[data-change="Added"]')).toContain("border-success")
  expect(utilitiesOf('.files-card[data-change="Modified"]')).toContain("border-warning")
  for (const selector of [
    ".files-panel",
    ".files-viewer",
    ".files-viewer-scroll",
    ".files-card",
    ".files-card > pre",
    ".files-card > pre > code",
    ".files-card > pre > code > .files-text",
  ])
    expect(utilitiesOf(selector)).not.toContain("select-none")
  for (const selector of [".files-tree-scroll", ".files-viewer-scroll"])
    expect(utilitiesOf(selector)).toEqual(expect.arrayContaining(["min-h-0", "overflow-y-auto"]))
})

it("draws the focus ring on a block's ID that is open, as the keyboard opens it", () => {
  expect(utilitiesOf('.block-id[data-open="true"]')).toEqual(
    expect.arrayContaining(["focus-visible:ring-2", "focus-visible:ring-ring"]),
  )
})

describe("a form while its step runs", () => {
  const gray = RULES.flatMap(({ selectors, utilities }) =>
    selectors
      .filter((selector) => selector.startsWith(".form[data-gray]"))
      .map((selector) => ({ selector, utilities })),
  )

  it.each([
    ".form[data-gray] .form-field :where(input, select, textarea)",
    ".form[data-gray] .form-markdown-preview",
    ".form[data-gray] .form-choices-picker",
    ".form[data-gray] .form-entry-box",
    ".form[data-gray] .form-entry-box .form-entry-list li",
    '.block-body > :has(~ .form[data-gray]) select[aria-disabled="true"]',
  ])("shows its value in a locked field's grays: %s", (selector) => {
    expect(utilitiesOf(selector)).toEqual(
      expect.arrayContaining(["bg-muted", "text-muted-foreground"]),
    )
  })

  it("grays the words of its tabs", () => {
    expect(utilitiesOf(".form[data-gray] .form-tabs > button")).toContain("text-muted-foreground")
  })

  it("fades nothing but the buttons that take a value away", () => {
    const faded = gray.filter(({ utilities }) =>
      utilities.some((utility) => utility.split(":").at(-1)!.startsWith("opacity-")),
    )
    expect(new Set(faded.map(({ selector }) => selector))).toEqual(
      new Set([".form[data-gray] .form-chips button", ".form[data-gray] .form-reset"]),
    )
  })

  it("moves nothing: no rule sets a size, a space or a border's width", () => {
    const SIZES =
      /^-?(?:[mp][trblxy]?-|(?:min-|max-)?[wh]-|size-|gap-|space-|leading-|font-|text-(?:xs|sm|base|lg|\d?xl)$|border(?:-[trblxy])?(?:-\d+)?$)/
    expect(gray.length).toBeGreaterThan(0)
    for (const { selector, utilities } of gray) {
      const words = utilities.filter((utility) => utility !== "")
      expect(words[0], `${selector} is written in utilities alone`).toBe("@apply")
      expect(
        words.filter((word) => SIZES.test(word.split(":").at(-1)!)),
        selector,
      ).toEqual([])
    }
  })

  const { MODES, TONES, varsOf } = themeOf(
    readFileSync(new URL("../../ui/src/theme.css", import.meta.url), "utf8"),
  )

  it.each(
    Object.entries(MODES).flatMap(([mode, modeVars]) =>
      Object.entries(TONES).flatMap(([tone, toneVars]) =>
        ["muted", "card", "info-muted", "success-muted", "warning-muted", "destructive-muted"].map(
          (surface) => [surface, mode, tone, varsOf(modeVars, toneVars)] as const,
        ),
      ),
    ),
  )(
    "keeps a gray value readable on --%s, in the %s theme on the %s panel",
    (surface, _mode, _tone, vars) => {
      const colour = (name: string) => resolveVar(`var(--${name})`, vars)
      expect(contrast(colour("muted-foreground"), colour(surface))).toBeGreaterThanOrEqual(4.5)
    },
  )
})
