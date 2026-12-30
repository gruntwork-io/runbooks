import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { SchemaAST } from "effect"
import {
  codePointName,
  INVISIBLE_CHARACTER,
  PlanSummary,
  type PlanUnit,
} from "@runbooks/core/protocol"
import type { ReactNode } from "react"
import { PathCopyingContext } from "@runbooks/ui/copy-path"
import { marksIn } from "../test-utils/parts.ts"
import { installClipboard, installDom } from "../testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { ViewPlan } = await import("./viewPlan.tsx")
const { nameOf } = await import("../test-utils/domText.ts")
const { pathCopying } = await import("../system/pathCopying.ts")

const wrapper = ({ children }: { readonly children: ReactNode }) => (
  <PathCopyingContext value={pathCopying("linux")}>{children}</PathCopyingContext>
)
afterEach(cleanup)

beforeEach(() => void installClipboard())

const HIDING = "\u202e\u200b\u0000\n"
const HIDING_MARKED = "[U+202E][U+200B][U+0000][U+000A]"

const hides = (text: string): string => `${text.slice(0, 3)}${HIDING}${text.slice(3)}`

const LINE_BREAKS = /[\t\n\r]/u
const HIDDEN = new RegExp(`${INVISIBLE_CHARACTER.source}|${LINE_BREAKS.source}`, "u")

const readable = (text: string): string =>
  Array.from(text)
    .map((character) =>
      HIDDEN.test(character) ? `<${codePointName(character.codePointAt(0)!)}>` : character,
    )
    .join("")

function drawnRaw(root: Node): string[] {
  const found: string[] = []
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

const unit = (name: string, fields: Partial<PlanUnit> = {}): PlanUnit => ({
  name,
  planned: true,
  outcome: "noChanges",
  counts: counts(),
  resources: [],
  outputs: [],
  ...fields,
})

const path = (leaf: string): string => `${hides("live")}/${hides(leaf)}`

const CHANGED = path("app")
const CHANGED_MARKED = CHANGED.replaceAll(HIDING, HIDING_MARKED)
const FAILED = path("failed")

function hostile(): PlanSummary {
  return {
    units: [
      unit(CHANGED, {
        outcome: "planned",
        counts: counts({ add: 1, change: 1, destroy: 1 }),
        resources: [
          {
            address: `aws_old.gone[${JSON.stringify(HIDING)}]`,
            action: "delete",
            actionReason: hides("delete_because_each_key"),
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
              { path: hides("raw"), before: hides("raw old"), after: hides("raw new") },
            ],
          },
          { address: hides("aws_thing.fresh"), action: "create", attributes: [] },
        ],
        outputs: [
          { name: hides("output_name"), action: "create" },
          { name: `output-${HIDING}name`, action: "create" },
        ],
      }),
      unit(FAILED, {
        planned: false,
        outcome: "failed",
        result: "failed",
        reason: hides("run error"),
        cause: `first line\n${hides("second line")}`,
      }),
      unit(path("early"), {
        planned: false,
        outcome: "stoppedEarly",
        result: "early exit",
        cause: FAILED,
        reason: hides("ancestor error"),
      }),
      unit(path("orphan"), {
        planned: false,
        outcome: "stoppedEarly",
        result: "early exit",
        cause: path("elsewhere"),
      }),
      unit(path("excluded"), {
        planned: false,
        outcome: "excluded",
        result: "excluded",
        reason: hides("exclude block"),
      }),
      unit(path("unread"), {
        planned: false,
        outcome: "unreadable",
        error: hides("could not be read"),
      }),
      unit(path("ignored"), {
        outcome: "errorIgnored",
        result: "succeeded",
        reason: "error ignored",
        cause: hides("ignore block"),
      }),
      unit(path("quiet")),
    ],
    totals: counts({ add: 1, change: 1, destroy: 1 }),
  }
}

const textFields = (ast: SchemaAST.AST, at: string): ReadonlyArray<string> => {
  if (ast._tag === "String") return [at]
  if (ast._tag === "Objects")
    return ast.propertySignatures.flatMap((field) =>
      textFields(field.type, at === "" ? String(field.name) : `${at}.${String(field.name)}`),
    )
  if (ast._tag === "Arrays") return ast.rest.flatMap((item) => textFields(item, `${at}[]`))
  return []
}

const hostileFields = (value: unknown, at: string): ReadonlyArray<string> => {
  if (typeof value === "string") return HIDDEN.test(value) ? [at] : []
  if (Array.isArray(value)) return value.flatMap((item) => hostileFields(item, `${at}[]`))
  if (typeof value === "object" && value !== null)
    return Object.entries(value).flatMap(([key, item]) =>
      hostileFields(item, at === "" ? key : `${at}.${key}`),
    )
  return []
}

function renderHostile() {
  const user = userEvent.setup()
  render(<ViewPlan plan={{ summary: hostile() }} logHas={() => true} onShowInLogs={() => {}} />, {
    wrapper,
  })
  return user
}

const rows = (): HTMLElement[] => [
  ...document.querySelectorAll<HTMLElement>("button[aria-expanded][aria-label]"),
]

describe("a plan whose text hides characters", () => {
  it("holds a hostile string in each text field of a plan summary", () => {
    expect([...new Set(hostileFields(hostile(), ""))].sort()).toEqual(
      [...new Set(textFields(PlanSummary.ast, ""))].sort(),
    )
  })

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
    const names = (root: Element) => marksIn(root).map((mark) => mark.textContent)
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
    expect(await navigator.clipboard.readText()).toBe("")
    expect(await screen.findByText(/^Not copied: it holds U\+202E/u)).not.toBeNull()
    fireEvent.contextMenu(copy)
    await user.click(screen.getByRole("menuitem", { name: "Copy path" }))
    expect(await navigator.clipboard.readText()).toBe(CHANGED)
    await screen.findByText("Copied")
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
    expect(copy.getAttribute("title")).toContain(`As written: ${CHANGED_MARKED}`)
    expect(drawnRaw(document.body)).toEqual([])
    await user.unhover(copy)
    const segment = screen.getAllByRole("button", { name: /^1 to destroy in / })[0]!
    await user.hover(segment)
    await screen.findAllByRole("tooltip")
    expect(drawnRaw(document.body)).toEqual([])
    await user.unhover(segment)
    await waitFor(() => expect(screen.queryAllByRole("tooltip")).toEqual([]))
  })
})
