import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { PlanResourceChange, PlanUnit } from "@runbooks/core/protocol"
import { fixturePlan, recordedSummaries } from "../test-utils/recordedPlans.ts"
import { installDom } from "../testDom.ts"
import { Breakable, PlanCode } from "./planCode.tsx"
import { wrapParts } from "./planView.ts"

// jsdom has no layout, so these check what the browser is given to wrap with:
// a <wbr> where a long word may break, a nowrap span around a short
// hyphenated word, and a code column that scrolls rather than cut a word.

const uninstall = installDom()
afterAll(uninstall)
const { cleanup, render, screen } = await import("@testing-library/react")
const { classesOf } = await import("../test-utils/domText.ts")
afterEach(cleanup)

// The real plans of testdata/test-fixtures/terragrunt-plans, summarized by
// the real summarizer, as recorded (test-utils/recordedPlans.ts).
const summarizePlanDir = recordedSummaries(
  JSON.parse(
    readFileSync(
      join(import.meta.dirname, "../../../../testdata/test-fixtures/plan-view/summaries.json"),
      "utf8",
    ),
  ),
)

/** A plan's unit, as the summarizer gives it: a plan file at the top of a folder is the unit of its name. */
function summarizePlan(name: string, plan: unknown): PlanUnit {
  const unit = summarizePlanDir([{ relativePath: `${name}.json`, content: { json: plan } }])
    ?.units[0]
  if (unit === undefined) throw new Error(`no unit ${name}`)
  return unit
}

function resource(subscription: string, address: string): PlanResourceChange {
  const plan = fixturePlan(`subscriptions/${subscription}/tfplan.json`)
  const found = summarizePlan(subscription, plan).resources.find((r) => r.address === address)
  if (!found) throw new Error(`no ${address} in ${subscription}`)
  return found
}

/** The text between an element's <wbr>s. */
function wbrParts(element: Element): string[] {
  const parts: string[] = []
  let current = ""
  const walk = (node: Node) => {
    for (const child of node.childNodes) {
      if (child.nodeName === "WBR") {
        parts.push(current)
        current = ""
      } else if (child.nodeType === Node.TEXT_NODE) current += child.textContent ?? ""
      else walk(child)
    }
  }
  walk(element)
  parts.push(current)
  return parts
}

/** The token span whose text is exactly this. */
const tokenWithText = (container: HTMLElement, text: string): HTMLElement => {
  const found = [...container.querySelectorAll<HTMLElement>("[role=group] > div > span")].find(
    (span) => span.textContent === text,
  )
  if (!found) throw new Error(`no token ${text}`)
  return found
}

describe("Breakable", () => {
  it("puts a <wbr> between a long word's parts, and keeps its text", () => {
    const text = '"Microsoft.Authorization/roleAssignments/write"'
    const { container } = render(
      <div>
        <Breakable text={text} />
      </div>,
    )
    const root = container.firstElementChild!
    expect(root.textContent).toBe(text)
    expect(root.querySelectorAll("wbr")).toHaveLength(3)
    expect(wbrParts(root)).toEqual(wrapParts(text))
  })

  it("keeps a short word with a hyphen whole, which a browser would otherwise wrap at", () => {
    const { container } = render(
      <div>
        <Breakable text="will be updated in-place" />
      </div>,
    )
    const root = container.firstElementChild!
    expect(root.querySelectorAll("wbr")).toHaveLength(0)
    const nowrap = [...root.querySelectorAll("span.whitespace-nowrap")].map((s) => s.textContent)
    expect(nowrap).toEqual(["in-place"])
    expect(root.textContent).toBe("will be updated in-place")
  })

  it("keeps each hyphenated part of a long ID whole between its breaks", () => {
    const text = '"85c5a497-4771-a35f-76ea-ce902cf1350d"'
    const { container } = render(
      <div>
        <Breakable text={text} />
      </div>,
    )
    const root = container.firstElementChild!
    expect(root.textContent).toBe(text)
    expect(wbrParts(root)).toEqual(['"85c5a497-', "4771-", "a35f-", "76ea-", 'ce902cf1350d"'])
    // A nowrap span on each part with a hyphen in it, four of the five: the last has none.
    expect(root.querySelectorAll("span.whitespace-nowrap")).toHaveLength(4)
    // No hyphen is left bare outside a nowrap span, where the browser could
    // break after it on its own as well.
    for (const node of root.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) expect(node.textContent).not.toContain("-")
    }
  })

  it("renders nothing for no text", () => {
    const { container } = render(
      <div>
        <Breakable text="" />
      </div>,
    )
    expect(container.firstElementChild!.childNodes).toHaveLength(0)
  })
})

describe("PlanCode", () => {
  it("lets a long string value wrap only at its separators", () => {
    const { container } = render(
      <PlanCode resource={resource("dev", "terraform_data.role_definition")} />,
    )
    const value = tokenWithText(container, '"Microsoft.Authorization/roleAssignments/write"')
    expect(wbrParts(value)).toEqual(['"Microsoft.', "Authorization/", "roleAssignments/", 'write"'])
  })

  it("keeps a short hyphenated value and the heading's in-place whole", () => {
    const { container } = render(
      <PlanCode resource={resource("dev", "terraform_data.role_definition")} />,
    )
    const nowrap = [...container.querySelectorAll("span.whitespace-nowrap")].map(
      (s) => s.textContent,
    )
    expect(nowrap).toContain('"pipelines-dev"')
    expect(nowrap).toContain("in-place")
  })

  it("wraps a long ID at its hyphens, not in the middle of a group", () => {
    const { container } = render(
      <PlanCode resource={resource("staging", "terraform_data.managed_identity")} />,
    )
    const id = tokenWithText(container, '"e275d528-422f-8900-f22a-cfa3ab5bf0a9"')
    expect(wbrParts(id)).toEqual(['"e275d528-', "422f-", "8900-", "f22a-", 'cfa3ab5bf0a9"'])
  })

  it("never breaks inside a key, a number, a sign or punctuation", () => {
    const { container } = render(
      <PlanCode
        resource={{
          address: "a.b",
          action: "update",
          attributes: [
            {
              path: "a_very_long_attribute_name_with_underscores",
              // 24 characters with a . and a -, as String() writes it back.
              before: "-1.2345678901234567e-308",
              after: '"x"',
            },
          ],
        }}
      />,
    )
    const key = tokenWithText(container, "a_very_long_attribute_name_with_underscores")
    expect(key.querySelectorAll("wbr")).toHaveLength(0)
    const number = tokenWithText(container, "-1.2345678901234567e-308")
    expect(number.querySelectorAll("wbr")).toHaveLength(0)
  })

  it("wraps a line only at its spaces and the breaks it was given, and scrolls a word that won't fit", () => {
    render(<PlanCode resource={resource("staging", "terraform_data.managed_identity")} />)
    const code = screen.getByRole("group", { name: "Change in OpenTofu plan notation" })
    expect(classesOf(code)).toContain("overflow-x-auto")
    const lines = [...code.children]
    expect(lines.length).toBeGreaterThan(0)
    for (const line of lines) {
      expect(classesOf(line)).toContain("whitespace-pre-wrap")
      expect(line.className).not.toMatch(/overflow-wrap|break-all|break-words/)
    }
  })

  it("keeps each line's text as the notation writes it", () => {
    const managed = resource("staging", "terraform_data.managed_identity")
    render(<PlanCode resource={managed} />)
    const code = screen.getByRole("group", { name: "Change in OpenTofu plan notation" })
    expect([...code.children].map((line) => line.textContent)).toContain(
      '      ~ id               = "e275d528-422f-8900-f22a-cfa3ab5bf0a9" -> (known after apply)',
    )
  })
})
