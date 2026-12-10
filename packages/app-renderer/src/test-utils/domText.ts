/**
 * What jest-dom's matchers read, for the window's tests, which bun:test
 * runs without them: an element's classes, its text with its runs of
 * whitespace collapsed, and its accessible name as Testing Library computes
 * it for a query by role and name.
 *
 * A test loads this after installDom (testDom.ts), as it loads Testing
 * Library: Testing Library's `screen` keeps the document it loaded with.
 */
import { getRoles, queryAllByRole } from "@testing-library/dom"

function found(element: Element | null | undefined): Element {
  if (element === null || element === undefined) throw new Error("no element")
  return element
}

export const classesOf = (element: Element | null | undefined): string[] => [
  ...found(element).classList,
]

export const textOf = (element: Element | null | undefined): string =>
  (found(element).textContent ?? "").replace(/\s+/g, " ").trim()

export function nameOf(subject: Element | null | undefined): string {
  const element = found(subject)
  const root = element.ownerDocument.body
  const role = Object.entries(getRoles(root)).find(([, elements]) =>
    elements.some((el) => el === element),
  )?.[0]
  if (role === undefined) throw new Error(`${element.tagName} has no role, so no accessible name`)
  let name = ""
  queryAllByRole(root, role, {
    hidden: true,
    name: (computed, el) => {
      if (el === element) name = computed
      return el === element
    },
  })
  return name
}
