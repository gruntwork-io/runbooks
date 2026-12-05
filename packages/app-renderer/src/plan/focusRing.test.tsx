import { afterAll, afterEach, describe, expect, it } from "bun:test"
import type { PlanCounts, PlanResourceChange, PlanSummary, PlanUnit } from "@runbooks/core/protocol"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { contrast, resolveVar, themeOf } from "../test-utils/themeColors.ts"
import { installDom } from "../testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { ViewPlan } = await import("./viewPlan.tsx")
afterEach(cleanup)

const { MODES, TONES, varsOf } = themeOf(
  readFileSync(join(import.meta.dirname, "../../../ui/src/theme.css"), "utf8"),
)

// The ring a keyboard user sees on a bar segment and on a tab. It has to be
// told from what it touches by 3:1 (WCAG 1.4.11), in light and dark mode, on
// every panel tone, in a plain row and a selected one. jsdom can't apply
// :focus-visible, so these read the classes the elements carry and measure
// what they mean in the theme's colors, converted the way the browser does.
// Headless Chrome, screenshotting each focused element and reading the pixels
// across the ring, found 12.55:1 or more on the segments (112 focused, both
// themes, every tone, plain and selected rows) and 10.56:1 or more on the tabs
// (144) when this was written. The same browser found a tab's label 4px clear
// of its ring on both sides, and a segment's tooltip arrow 3.75px clear of its
// ring.

/** The least air, in px, between a focus ring and the label it surrounds. */
const CLEAR = 2
/**
 * How far a tooltip's arrow tip stands out from its trigger before any offset,
 * in px: its bounding box reached 1.07px past a ring that is 3px out.
 */
const ARROW_TIP = 2

const ZERO: PlanCounts = {
  add: 0,
  change: 0,
  destroy: 0,
  replace: 0,
  import: 0,
  forget: 0,
  move: 0,
}
const resource = (action: PlanResourceChange["action"], n: number): PlanResourceChange => ({
  address: `terraform_data.${action}_${n}`,
  action,
  attributes: [],
})
const unit = (name: string): PlanUnit => ({
  name,
  planned: true,
  counts: { ...ZERO, add: 2, change: 1, replace: 1, destroy: 1 },
  resources: [
    resource("create", 0),
    resource("create", 1),
    resource("update", 0),
    resource("replace", 0),
    resource("delete", 0),
  ],
  outputs: [],
})

/** Two units, `live/open` opened by the reader and `live/plain` left closed. */
async function renderTwoUnits() {
  const units = [unit("live/open"), unit("live/plain")]
  const plan: PlanSummary = {
    totals: { ...ZERO, add: 4, change: 2, replace: 2, destroy: 2 },
    units,
  }
  const user = userEvent.setup()
  render(<ViewPlan plan={{ summary: plan }} logHas={() => false} onShowInLogs={() => {}} />)
  await user.click(screen.getByRole("button", { name: /^live\/open: / }))
  return { user }
}

const segmentsOf = (name: string) =>
  screen.getAllByRole("button", { name: new RegExp(` in ${name.replace("/", "\\/")}$`) })
const tokens = (el: Element) => el.className.split(/\s+/).filter(Boolean)
const variant = (el: Element, pattern: RegExp) =>
  tokens(el)
    .map((token) => token.match(pattern))
    .find((match) => match !== null) ?? null

/** A Tailwind `px-*` class in px: `px-px` is 1, and the others are quarters of a rem step. */
function paddingOf(el: Element) {
  const pads = tokens(el).filter((token) => /^p[xlr]-/.test(token))
  expect(pads, "one px-* class and no pl-* or pr-*").toHaveLength(1)
  const value = /^px-(px|\d+(?:\.\d+)?)$/.exec(pads[0]!)?.[1]
  expect(value, pads[0]).toBeDefined()
  return value === "px" ? 1 : Number(value) * 4
}

/** What a focus-visible ring is made of, from an element's classes. */
function ringOf(el: Element) {
  const color = variant(el, /^focus-visible:outline-(?!\d|offset-|hidden$|none$)([a-z][\w-]*)$/)
  const width = variant(el, /^focus-visible:outline-(\d+)$/)
  const offset = variant(el, /^focus-visible:(-?)outline-offset-(\d+)$/)
  const halo = variant(el, /^focus-visible:shadow-\[0_0_0_(\d+)px_(var\(.+\))\]$/)
  const z = variant(el, /^focus-visible:z-(\d+)$/)
  return {
    color: color ? `var(--color-${color[1]})` : null,
    width: width ? Number(width[1]) : null,
    // Positive is outward from the border box, as CSS's outline-offset is.
    offset: offset ? (offset[1] ? -1 : 1) * Number(offset[2]) : null,
    haloSpread: halo ? Number(halo[1]) : null,
    haloColor: halo ? halo[2]! : null,
    positioned: tokens(el).includes("focus-visible:relative"),
    z: z ? Number(z[1]) : 0,
  }
}

const EVERY_MODE_AND_TONE = Object.entries(MODES).flatMap(([mode, modeVars]) =>
  Object.entries(TONES).map(([tone, toneVars]) => ({
    label: `${mode} mode on the ${tone} panel`,
    vars: varsOf(modeVars, toneVars),
  })),
)

describe("a focused bar segment's ring", () => {
  it("is an outline in the theme's foreground, 2px wide, with a gap inside it", async () => {
    await renderTwoUnits()
    for (const segment of [...segmentsOf("live/open"), ...segmentsOf("live/plain")]) {
      const ring = ringOf(segment)
      expect(ring.color, segment.ariaLabel ?? "").toBe("var(--color-foreground)")
      expect(ring.width).toBe(2)
      // At least 1px out from the segment, so it never touches the segment's own fill.
      expect(ring.offset).toBeGreaterThanOrEqual(1)
    }
  })

  it("has a halo of the row's own surface that reaches past the ring on both sides of it", async () => {
    await renderTwoUnits()
    // The toolbar's segments are 1px apart, so a ring on its own would touch the
    // next segment's fill. The halo covers it, and reaches past the ring by 1px.
    const GAP = 1
    for (const segment of [...segmentsOf("live/open"), ...segmentsOf("live/plain")]) {
      const { width, offset, haloSpread } = ringOf(segment)
      expect(haloSpread, segment.ariaLabel ?? "").not.toBeNull()
      expect(offset! + width! + GAP).toBeLessThanOrEqual(haloSpread!)
    }
  })

  it("is raised, so a later segment or row doesn't paint over its halo", async () => {
    await renderTwoUnits()
    for (const segment of [...segmentsOf("live/open"), ...segmentsOf("live/plain")]) {
      const ring = ringOf(segment)
      expect(ring.positioned, segment.ariaLabel ?? "").toBe(true)
      expect(ring.z).toBeGreaterThan(0)
    }
  })

  for (const { label, vars } of EVERY_MODE_AND_TONE) {
    it(`is 3:1 or more against its halo, which is the plain row's surface, in ${label}`, async () => {
      await renderTwoUnits()
      for (const segment of segmentsOf("live/plain")) {
        const { color, haloColor } = ringOf(segment)
        const halo = resolveVar(haloColor!, vars)
        // The halo is the row's own surface, or it would show as a patch.
        expect(halo, `${segment.ariaLabel} halo`).toBe(resolveVar("var(--color-panel)", vars))
        expect(
          contrast(resolveVar(color!, vars), halo),
          segment.ariaLabel ?? "",
        ).toBeGreaterThanOrEqual(3)
      }
    })

    it(`is 3:1 or more against its halo, which is the selected row's surface, in ${label}`, async () => {
      await renderTwoUnits()
      for (const segment of segmentsOf("live/open")) {
        const { color, haloColor } = ringOf(segment)
        const halo = resolveVar(haloColor!, vars)
        expect(halo, `${segment.ariaLabel} halo`).toBe(
          resolveVar("var(--color-panel-selected)", vars),
        )
        expect(
          contrast(resolveVar(color!, vars), halo),
          segment.ariaLabel ?? "",
        ).toBeGreaterThanOrEqual(3)
      }
    })
  }

  it("has the halo of the surface its row is on: selected for the open unit's, not for the others'", async () => {
    await renderTwoUnits()
    const plain = new Set(segmentsOf("live/plain").map((s) => ringOf(s).haloColor))
    const open = new Set(segmentsOf("live/open").map((s) => ringOf(s).haloColor))
    expect(plain.size).toBe(1)
    expect(open.size).toBe(1)
    expect([...plain][0]).not.toBe([...open][0])
  })
})

describe("a focused bar segment's tooltip", () => {
  for (const unitName of ["live/open", "live/plain"]) {
    it(`stands off the ${unitName === "live/open" ? "selected" : "plain"} row's segment far enough for its arrow to clear the ring`, async () => {
      await renderTwoUnits()
      const segment = segmentsOf(unitName)[0]!
      act(() => segment.focus())
      await screen.findByRole("tooltip")
      const wrapper = document.querySelector<HTMLElement>("[data-radix-popper-content-wrapper]")!
      expect(wrapper.querySelector("[data-side]")?.getAttribute("data-side")).toBe("top")
      // jsdom has no layout, so every box is empty and the transform is the offset alone, upward.
      const lift = /translate\(-?[\d.]+px, (-?[\d.]+)px\)/.exec(wrapper.style.transform)?.[1]
      expect(lift, wrapper.style.transform).toBeDefined()
      const offset = -Number(lift)
      const { width, offset: ringOffset } = ringOf(segment)
      // The arrow's tip against the ring's outer edge: positive is air.
      expect(offset + ARROW_TIP - (ringOffset! + width!)).toBeGreaterThanOrEqual(1)
    })
  }
})

describe("a focused tab's ring", () => {
  async function tabsOfOpenUnit() {
    await renderTwoUnits()
    const section = screen.getByRole("region", { name: "live/open" })
    return { section, tabs: within(section).getAllByRole("tab") }
  }

  it("is an outline in the theme's foreground, 2px wide, drawn inside the tab", async () => {
    const { tabs } = await tabsOfOpenUnit()
    expect(tabs.length).toBeGreaterThan(1)
    for (const tab of tabs) {
      const ring = ringOf(tab)
      expect(ring.color, tab.textContent ?? "").toBe("var(--color-foreground)")
      expect(ring.width).toBe(2)
      // Inside the border box by its own width, where the tablist's scrolling can't cut it off.
      expect(ring.offset).toBe(-2)
    }
  })

  it("is kept clear of the label by the tab's own padding", async () => {
    const { tabs } = await tabsOfOpenUnit()
    for (const tab of tabs) {
      // The ring fills the 2px just inside the box, and the label starts at the padding.
      expect(paddingOf(tab) - ringOf(tab).width!, tab.textContent ?? "").toBeGreaterThanOrEqual(
        CLEAR,
      )
    }
  })

  it("sits on the panel's surface", async () => {
    const { section } = await tabsOfOpenUnit()
    expect(tokens(section)).toContain("bg-panel")
  })

  for (const { label, vars } of EVERY_MODE_AND_TONE) {
    it(`is 3:1 or more against the panel in ${label}`, async () => {
      const { tabs } = await tabsOfOpenUnit()
      for (const tab of tabs) {
        const { color } = ringOf(tab)
        expect(
          contrast(resolveVar(color!, vars), resolveVar("var(--color-panel)", vars)),
          tab.textContent ?? "",
        ).toBeGreaterThanOrEqual(3)
      }
    })
  }
})
