import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { DocumentView } from "@runbooks/core/protocol"
import { installDom } from "./testDom.ts"

// The bar that says a runbook has issues, over a document as the engine
// sends it, in a jsdom page (testDom.ts) that holds the places the
// runbook's page shows them: a misconfigured frame's errors and the
// warnings' list.
const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { IssuesBar } = await import("./issues.tsx")
const { Markdown } = await import("./markdown.tsx")

afterEach(() => cleanup())
afterEach(() => Reflect.deleteProperty(navigator, "clipboard"))

const RUNBOOK = "/work/demo/runbook.mdx"
const SESSION = "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed"

const span = (line: number) => ({
  start: { line, column: 1 },
  end: { line, column: 20 },
})

const error = (line: number, message: string) => ({
  _tag: "ConfigError",
  code: "badProp",
  message,
  location: { file: RUNBOOK, span: span(line) },
})

/** A misconfigured block, `errors` its configuration errors. */
const misconfigured = (index: number, id: string, errors: ReadonlyArray<unknown>) => ({
  _tag: "Misconfigured",
  index,
  tag: "Example",
  block: "Example",
  class: "task",
  id,
  span: span(index + 3),
  errors,
})

const warning = {
  _tag: "ConfigWarning",
  code: "unknownProp",
  message: "<Example> has no `colour` prop, so it is ignored.",
  location: { file: RUNBOOK, span: span(2) },
}

const documentWith = (fields: Record<string, unknown>) =>
  Schema.decodeUnknownSync(DocumentView)({
    hash: `sha256:${"0".repeat(64)}`,
    tree: { type: "root", children: [] },
    blocks: [],
    warnings: [],
    ...fields,
  })

/** Each element the bar's details link scrolled to, in turn. */
let scrolled: Array<string> = []

/**
 * The bar over `fields`' document, beside the places the page shows its
 * issues: the warnings' list, then each misconfigured frame's errors.
 */
const bar = (fields: Record<string, unknown>) => {
  scrolled = []
  const shown = documentWith(fields)
  render(
    <>
      <IssuesBar document={shown} runbook={RUNBOOK} />
      {shown.warnings.length === 0 ? null : <ul className="warnings" id="warnings" />}
      {shown.blocks.map((block) => (
        <section key={block.index} className="block" id={`frame-${block.id}`}>
          <ul className="block-errors" />
        </section>
      ))}
    </>,
  )
  for (const element of window.document.querySelectorAll(".warnings, .block"))
    Reflect.set(element, "scrollIntoView", () => scrolled.push(element.id))
}

const TWO_ERRORS = [
  misconfigured(0, "first", [error(3, "<Example> needs the `command` prop.")]),
  misconfigured(1, "second", [error(4, "<Example> needs an `id`.")]),
]

describe("the issues bar", () => {
  it("shows nothing for a runbook with no issues", () => {
    bar({})
    expect(screen.queryByText(/This runbook has issues/)).toBeNull()
  })

  it("says how many errors and warnings the runbook has, as today's", () => {
    bar({ blocks: TWO_ERRORS, warnings: [warning] })
    const shown = screen.getByRole("status")
    expect(shown.textContent).toBe("This runbook has issues:2 errors1 warningCopyShow details")
    expect(screen.getByRole("button", { name: "Copy" })).toBeDefined()
  })

  it("counts one of each in the singular, and a warning alone", () => {
    bar({ warnings: [warning] })
    expect(screen.getByRole("status").textContent).toBe(
      "This runbook has issues:1 warningCopyShow details",
    )
  })

  it("goes to each issue in page order on Show details, then Next issue, back to the first after the last", async () => {
    const user = userEvent.setup()
    bar({ blocks: TWO_ERRORS, warnings: [warning] })
    await user.click(screen.getByRole("button", { name: "Show details" }))
    expect(scrolled).toEqual(["warnings"])
    expect(screen.getByRole("status").textContent).toContain("1 of 3")
    await user.click(screen.getByRole("button", { name: "Next issue" }))
    await user.click(screen.getByRole("button", { name: "Next issue" }))
    await user.click(screen.getByRole("button", { name: "Next issue" }))
    expect(scrolled).toEqual(["warnings", "frame-first", "frame-second", "warnings"])
    expect(screen.getByRole("status").textContent).toContain("1 of 3")
  })

  it("goes to each misconfigured block's frame as the window draws it, by its errors", async () => {
    const user = userEvent.setup()
    scrolled = []
    const shown = documentWith({
      tree: {
        type: "root",
        children: [
          { type: "block", index: 0, children: [] },
          { type: "block", index: 1, children: [] },
        ],
      },
      blocks: TWO_ERRORS,
    })
    render(
      <>
        <IssuesBar document={shown} runbook={RUNBOOK} />
        <Markdown document={shown} runbook={RUNBOOK} session={SESSION} />
      </>,
    )
    for (const element of window.document.querySelectorAll("section"))
      Reflect.set(element, "scrollIntoView", () => scrolled.push(element.id))
    await user.click(screen.getByRole("button", { name: "Show details" }))
    await user.click(screen.getByRole("button", { name: "Next issue" }))
    expect(scrolled).toEqual(["runbook-block-first", "runbook-block-second"])
  })

  it("copies each issue as the page shows it, an error with its block's tag", async () => {
    const user = userEvent.setup()
    const copied: Array<string> = []
    // jsdom has no clipboard.
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async (text: string) => void copied.push(text) },
      configurable: true,
    })
    bar({ blocks: TWO_ERRORS, warnings: [warning] })
    await user.click(screen.getByRole("button", { name: "Copy" }))
    await act(() => Bun.sleep(0))
    expect(copied).toEqual([
      [
        "[Example] Line 3: <Example> needs the `command` prop.",
        "[Example] Line 4: <Example> needs an `id`.",
        "Line 2: <Example> has no `colour` prop, so it is ignored.",
      ].join("\n"),
    ])
    expect(screen.getByRole("button", { name: "Copied!" })).toBeDefined()
  })

  it("copies the nearest name an issue found after its message", async () => {
    const user = userEvent.setup()
    const copied: Array<string> = []
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async (text: string) => void copied.push(text) },
      configurable: true,
    })
    bar({
      blocks: [
        misconfigured(0, "first", [
          {
            ...error(3, "`inputsId` names a block, and no block has that id."),
            suggestion: "config",
          },
        ]),
      ],
      warnings: [{ ...warning, suggestion: "color" }],
    })
    await user.click(screen.getByRole("button", { name: "Copy" }))
    await act(() => Bun.sleep(0))
    expect(copied).toEqual([
      [
        '[Example] Line 3: `inputsId` names a block, and no block has that id. Did you mean "config"?',
        'Line 2: <Example> has no `colour` prop, so it is ignored. Did you mean "color"?',
      ].join("\n"),
    ])
  })

  it("says why it copied nothing when the clipboard takes nothing, and copies on the next click", async () => {
    const user = userEvent.setup()
    let refuse = true
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: () =>
          refuse ? Promise.reject(new Error("Clipboard is busy.")) : Promise.resolve(),
      },
      configurable: true,
    })
    bar({ blocks: TWO_ERRORS, warnings: [warning] })
    await user.click(screen.getByRole("button", { name: "Copy" }))
    expect(await screen.findByText("Not copied: Clipboard is busy.")).toBeDefined()
    refuse = false
    await user.click(screen.getByRole("button", { name: "Copy" }))
    expect(await screen.findByRole("button", { name: "Copied!" })).toBeDefined()
    expect(screen.queryByText(/^Not copied/)).toBeNull()
  })
})
