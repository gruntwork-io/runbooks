import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import {
  codePointName,
  INVISIBLE_CHARACTER,
  type PlanSummary,
  type PlanUnit,
} from "@runbooks/core/protocol"
import { installDom } from "../testDom.ts"

// A plan is text the runbook's scripts and the infrastructure wrote, so a
// person reads it as it is drawn: a character that draws as nothing, or that
// reorders the text around it, must be drawn as a mark that names it, in
// every place the plan's text goes, a label and a tooltip included.

const uninstall = installDom()
afterAll(uninstall)
const { cleanup, render, screen, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { ViewPlan } = await import("./viewPlan.tsx")
const { nameOf } = await import("../test-utils/domText.ts")
afterEach(cleanup)

/** The page's clipboard, which the window writes through (`@runbooks/ui/clipboard`). */
beforeEach(() => {
  let held = ""
  Object.defineProperty(navigator, "clipboard", {
    value: {
      writeText: (text: string) => {
        held = text
        return Promise.resolve()
      },
      readText: () => Promise.resolve(held),
    },
    configurable: true,
  })
})
afterEach(() => Reflect.deleteProperty(navigator, "clipboard"))

/** A right-to-left override, a zero-width space, NUL and a line break: each draws as nothing, or reorders. */
const HIDING = "\u202e\u200b\u0000\n"
/** Marks for them, as a label writes them. */
const HIDING_MARKED = "[U+202E][U+200B][U+0000][U+000A]"

/** `text` with the four characters in the middle of it. */
const hides = (text: string): string => `${text.slice(0, 3)}${HIDING}${text.slice(3)}`

/** A line break, a tab and a carriage return a line of text passes for a space with. */
const LINE_BREAKS = /[\t\n\r]/u
/** A character no reader can see, or a break in a text meant as one line. */
const HIDDEN = new RegExp(`${INVISIBLE_CHARACTER.source}|${LINE_BREAKS.source}`, "u")

/** `text` with each hidden character written as its code point, so a failure can be read. */
const readable = (text: string): string =>
  Array.from(text)
    .map((character) =>
      HIDDEN.test(character) ? `<${codePointName(character.codePointAt(0)!)}>` : character,
    )
    .join("")

/** Where under `root` a hidden character is drawn raw: in a text, or in an attribute such as a label. A box of lines keeps its breaks. */
function drawnRaw(root: Node): string[] {
  const found: string[] = []
  // 4 is NodeFilter.SHOW_TEXT.
  const walker = document.createTreeWalker(root, 4)
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = (node as Text).data
    const inBox = (node as Text).parentElement?.closest("pre") != null
    if ((inBox ? INVISIBLE_CHARACTER : HIDDEN).test(text)) found.push(`text ${readable(text)}`)
  }
  const elements =
    root instanceof Element
      ? [root, ...root.querySelectorAll("*")]
      : (root.parentElement?.querySelectorAll("*") ?? [])
  for (const element of elements) {
    for (const attribute of element.attributes) {
      if (HIDDEN.test(attribute.value)) {
        found.push(
          `${element.tagName.toLowerCase()} ${attribute.name}=${readable(attribute.value)}`,
        )
      }
    }
  }
  return found
}

const counts = (fields: Partial<PlanUnit["counts"]> = {}): PlanUnit["counts"] => ({
  add: 0,
  change: 0,
  destroy: 0,
  replace: 0,
  import: 0,
  forget: 0,
  move: 0,
  ...fields,
})

/** A unit that planned and changes nothing, with what is given. */
const unit = (name: string, fields: Partial<PlanUnit> = {}): PlanUnit => ({
  name,
  planned: true,
  counts: counts(),
  resources: [],
  outputs: [],
  ...fields,
})

/** A unit's path with the four characters in both its parent and its leaf. */
const path = (leaf: string): string => `${hides("live")}/${hides(leaf)}`

const CHANGED = path("app")
/** Its name as a label writes it. */
const CHANGED_MARKED = CHANGED.replaceAll(HIDING, HIDING_MARKED)
const FAILED = path("failed")

/** A plan whose every text holds the four characters. */
function hostile(): PlanSummary {
  return {
    units: [
      unit(CHANGED, {
        counts: counts({ add: 1, change: 1, destroy: 1 }),
        resources: [
          {
            address: `aws_old.gone[${JSON.stringify(HIDING)}]`,
            action: "delete",
            actionReason: "delete_because_each_key",
            attributes: [],
          },
          {
            address: `module.${hides("net")}.aws_thing.${hides("web")}["${hides("key")}"]`,
            action: "update",
            previousAddress: hides("old.address"),
            attributes: [
              {
                path: hides("tags.Name"),
                before: JSON.stringify(hides("old")),
                after: JSON.stringify(hides("new")),
              },
              // A value that isn't JSON, as one cut short isn't.
              { path: hides("raw"), before: hides("raw old"), after: hides("raw new") },
            ],
          },
          { address: hides("aws_thing.fresh"), action: "create", attributes: [] },
        ],
        outputs: [
          { name: hides("output_name"), action: "create" },
          // A hyphenated word is kept whole by a nowrap span.
          { name: `output-${HIDING}name`, action: "create" },
        ],
      }),
      unit(FAILED, {
        planned: false,
        result: "failed",
        reason: hides("run error"),
        cause: `first line\n${hides("second line")}`,
      }),
      unit(path("early"), {
        planned: false,
        result: "early exit",
        cause: FAILED,
        reason: hides("ancestor error"),
      }),
      unit(path("orphan"), {
        planned: false,
        result: "early exit",
        cause: path("elsewhere"),
      }),
      unit(path("excluded"), {
        planned: false,
        result: "excluded",
        reason: hides("exclude block"),
      }),
      unit(path("unread"), { planned: false, error: hides("could not be read") }),
      unit(path("ignored"), {
        result: "succeeded",
        reason: "error ignored",
        cause: hides("ignore block"),
      }),
      unit(path("quiet")),
    ],
    totals: counts({ add: 1, change: 1, destroy: 1 }),
  }
}

function renderHostile() {
  const user = userEvent.setup()
  render(<ViewPlan plan={{ summary: hostile() }} logHas={() => true} onShowInLogs={() => {}} />)
  return user
}

/** The unit rows, in the order they are drawn, once the folded units are shown. */
const rows = (): HTMLElement[] => [
  ...document.querySelectorAll<HTMLElement>("button[aria-expanded][aria-label]"),
]

describe("a plan whose text hides characters", () => {
  it("draws the overview with none of them raw, and names each in a row's label", async () => {
    const user = renderHostile()
    await user.click(screen.getByRole("button", { name: /^1 unit has no changes/ }))
    expect(drawnRaw(document.body)).toEqual([])
    expect(nameOf(rows()[0]!)).toStartWith(`${CHANGED_MARKED}: `)
  })

  it("draws each unit's detail, on every tab, with none of them raw", async () => {
    const user = renderHostile()
    await user.click(screen.getByRole("button", { name: /^1 unit has no changes/ }))
    const count = rows().length
    expect(count).toBe(8)
    for (let index = 0; index < count; index++) {
      await user.click(rows()[index]!)
      const open = rows()[index]!
      const detail = document.getElementById(open.getAttribute("aria-controls") ?? "")
      expect(detail).not.toBeNull()
      const tabs = within(detail!).queryAllByRole("tab")
      expect([index, drawnRaw(document.body)]).toEqual([index, []])
      for (const tab of tabs) {
        await user.click(tab)
        expect([index, tab.textContent, drawnRaw(document.body)]).toEqual([
          index,
          tab.textContent,
          [],
        ])
      }
    }
  })

  it("draws a mark for each of them where the unit's text is", async () => {
    const user = renderHostile()
    await user.click(rows()[0]!)
    const detail = document.getElementById(rows()[0]!.getAttribute("aria-controls") ?? "")!
    const names = (root: Element) =>
      [...root.querySelectorAll("mark.next-run-invisible")].map((mark) => mark.textContent)
    // The unit's own name, which the crumb draws too.
    const four = ["U+202E", "U+200B", "U+0000", "U+000A"]
    expect(names(rows()[0]!)).toEqual([...four, ...four])
    await user.click(within(detail).getByRole("tab", { name: "1 to change" }))
    expect(names(detail)).toContain("U+202E")
    expect(names(detail).filter((name) => name === "U+200B").length).toBeGreaterThan(5)
  })

  it("marks them in the tooltips of a unit's bar and of its copy buttons, and copies the text as it is", async () => {
    const user = renderHostile()
    await user.click(rows()[0]!)
    const detail = document.getElementById(rows()[0]!.getAttribute("aria-controls") ?? "")!
    const copy = within(detail).getByRole("button", { name: `Copy unit path ${CHANGED_MARKED}` })
    await user.click(copy)
    expect(await navigator.clipboard.readText()).toBe(CHANGED)
    expect(await screen.findByRole("tooltip")).not.toBeNull()
    expect(drawnRaw(document.body)).toEqual([])
    await user.unhover(copy)
    const segment = screen.getAllByRole("button", { name: /^1 to destroy in / })[0]!
    await user.hover(segment)
    await screen.findAllByRole("tooltip")
    expect(drawnRaw(document.body)).toEqual([])
  })
})
