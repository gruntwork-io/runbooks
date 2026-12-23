import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { DocumentView } from "@runbooks/core/protocol"
import { installClipboard, installDom } from "./testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen, within } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { IssuesBar } = await import("./issues.tsx")
const { RunbookMarkdown: Markdown } = await import("./runbookMarkdown.tsx")

afterEach(() => cleanup())

const RUNBOOK = "/work/demo/runbook.mdx"
const SESSION = "1b9d6bcd-bbfd-7b2d-9b5d-ab8dfbbd4bed"

const span = (line: number) => ({
  start: { line, column: 1 },
  end: { line, column: 20 },
})

const error = (
  line: number,
  message: string,
  block?: { readonly tag: string; readonly id: string },
) => ({
  _tag: "ConfigError",
  code: "badProp",
  message,
  location: { file: RUNBOOK, span: span(line), ...(block === undefined ? {} : { block }) },
})

const misconfigured = (index: number, id: string, errors: ReadonlyArray<unknown>) => ({
  _tag: "Misconfigured",
  index,
  tag: "Example",
  block: "Example",
  class: "task",
  id,
  span: span(index + 3),
  step: true,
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

const bar = (fields: Record<string, unknown>) =>
  render(<IssuesBar document={documentWith(fields)} runbook={RUNBOOK} />)

const inBlock = (id: string) => ({ tag: "Example", id })

const TWO_ERRORS = [
  misconfigured(0, "first", [error(3, "<Example> needs the `command` prop.", inBlock("first"))]),
  misconfigured(1, "second", [error(4, "<Example> needs an `id`.", inBlock("second"))]),
]

const scrolledOnClick = async (blocks: ReadonlyArray<ReturnType<typeof misconfigured>>) => {
  const user = userEvent.setup()
  const shown = documentWith({
    tree: {
      type: "root",
      children: blocks.map((block) => ({ type: "block", index: block.index, children: [] })),
    },
    blocks,
  })
  render(
    <>
      <IssuesBar document={shown} runbook={RUNBOOK} />
      <Markdown document={shown} runbook={RUNBOOK} session={SESSION} />
    </>,
  )
  const scrolled: Array<string> = []
  for (const element of window.document.querySelectorAll("section"))
    Reflect.set(element, "scrollIntoView", () => scrolled.push(element.id))
  return { user, scrolled }
}

describe("the issues bar", () => {
  it("shows nothing for a runbook with no issues", () => {
    bar({})
    expect(screen.queryByText(/This runbook has issues/)).toBeNull()
  })

  it("says how many errors and warnings the runbook has, and announces only that", () => {
    bar({ blocks: TWO_ERRORS, warnings: [warning] })
    expect(screen.getByRole("status").textContent).toBe("This runbook has issues:2 errors1 warning")
    expect(screen.getByRole("button", { name: "Copy" })).toBeDefined()
  })

  it("counts one in the singular, and a warning alone", () => {
    bar({ warnings: [warning] })
    expect(screen.getByRole("status").textContent).toBe("This runbook has issues:1 warning")
  })

  it("lists each message once with its line, errors under Errors and warnings under Warnings", () => {
    bar({ blocks: TWO_ERRORS, warnings: [warning] })
    const errors = within(screen.getByRole("list", { name: "Errors" })).getAllByRole("listitem")
    expect(errors.map((item) => item.textContent)).toEqual([
      "<Example> needs the `command` prop.line 3",
      "<Example> needs an `id`.line 4",
    ])
    const warnings = within(screen.getByRole("list", { name: "Warnings" })).getAllByRole("listitem")
    expect(warnings.map((item) => item.textContent)).toEqual([
      "<Example> has no `colour` prop, so it is ignored.line 2",
    ])
  })

  it("lists errors that say the same thing as one message with how many and all their lines", () => {
    bar({
      blocks: [
        misconfigured(0, "a", [error(3, "Same.", inBlock("a")), error(9, "Same.", inBlock("a"))]),
        misconfigured(1, "b", [error(6, "Same.", inBlock("b"))]),
      ],
    })
    expect(screen.getByRole("status").textContent).toBe("This runbook has issues:3 errors")
    const [group, ...rest] = within(screen.getByRole("list", { name: "Errors" })).getAllByRole(
      "listitem",
    )
    expect(rest).toEqual([])
    expect(group?.textContent).toBe("Same.×3line 3line 6line 9")
  })

  it("names another file's place with the file, and a place in it only once per line", () => {
    bar({
      warnings: [
        {
          ...warning,
          location: { file: "/work/demo/vars/dev.yml", span: span(5) },
        },
        {
          ...warning,
          location: { file: "/work/demo/vars/dev.yml", span: span(5) },
        },
        { ...warning, location: { file: RUNBOOK, span: span(2) } },
      ],
    })
    const [group] = within(screen.getByRole("list", { name: "Warnings" })).getAllByRole("listitem")
    expect(group?.textContent).toBe(
      "<Example> has no `colour` prop, so it is ignored.×2line 2vars/dev.yml:5",
    )
  })

  it("shows the first 5 places of a message and says how many more there are", () => {
    const places = Array.from({ length: 7 }, (_, i) => error(10 + i, "Same.", inBlock(`b${i}`)))
    bar({ blocks: places.map((one, i) => misconfigured(i, `b${i}`, [one])) })
    const [group] = within(screen.getByRole("list", { name: "Errors" })).getAllByRole("listitem")
    expect(
      [...(group?.querySelectorAll(".issues-line") ?? [])].map((line) => line.textContent),
    ).toEqual(["line 10", "line 11", "line 12", "line 13", "line 14"])
    expect(group?.querySelector(".issues-more")?.textContent).toBe("and 2 more")
  })

  it("shows all of 5 places with no more to say", () => {
    const places = Array.from({ length: 5 }, (_, i) => error(10 + i, "Same.", inBlock(`b${i}`)))
    bar({ blocks: places.map((one, i) => misconfigured(i, `b${i}`, [one])) })
    expect(screen.getAllByRole("button", { name: /^line / })).toHaveLength(5)
    expect(screen.queryByText(/and \d+ more/)).toBeNull()
  })

  it("goes to the frame of a block whose id is written with a hyphen, from its line", async () => {
    const { user, scrolled } = await scrolledOnClick([
      misconfigured(0, "self_grants", [error(3, "Bad.", inBlock("self-grants"))]),
    ])
    await user.click(screen.getByRole("button", { name: "line 3" }))
    expect(scrolled).toEqual(["runbook-block-self_grants"])
  })

  it("goes to each misconfigured block's frame from the line of its error", async () => {
    const { user, scrolled } = await scrolledOnClick(TWO_ERRORS as never)
    await user.click(screen.getByRole("button", { name: "line 4" }))
    await user.click(screen.getByRole("button", { name: "line 3" }))
    expect(scrolled).toEqual(["runbook-block-second", "runbook-block-first"])
  })

  it.each([
    ["cut short", "a-very-long-id-that-was-cut-short\u2026"],
    ["marked", "[U+202E]x"],
    ["with a space", "has space"],
  ])("gives a line no button when its block's id is %s", (_, id) => {
    bar({ blocks: [misconfigured(0, "real", [error(3, "Bad.", inBlock(id))])] })
    expect(screen.queryByRole("button", { name: "line 3" })).toBeNull()
    expect(screen.getByText("line 3")).toBeDefined()
  })

  it("gives a warning's line no button, since it names no block", () => {
    bar({ warnings: [warning] })
    expect(screen.queryByRole("button", { name: "line 2" })).toBeNull()
    expect(screen.getByText("line 2")).toBeDefined()
  })

  it("hides the lists and the copy button until the runbook changes, keeping the counts", async () => {
    const user = userEvent.setup()
    const first = documentWith({ blocks: TWO_ERRORS, warnings: [warning] })
    const { rerender } = render(<IssuesBar document={first} runbook={RUNBOOK} />)
    const toggle = screen.getByRole("button", { name: "Hide until the runbook changes" })
    expect(toggle.getAttribute("title")).toBe("Hide until the runbook changes")
    expect(toggle.getAttribute("aria-expanded")).toBe("true")
    await user.click(toggle)
    expect(screen.queryByRole("list", { name: "Errors" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull()
    expect(screen.getByRole("status").textContent).toBe("2 errors1 warning")
    const hidden = screen.getByRole("button", { name: "Show errors and warnings" })
    expect(hidden.getAttribute("aria-expanded")).toBe("false")

    rerender(<IssuesBar document={first} runbook={RUNBOOK} />)
    expect(screen.queryByRole("list", { name: "Errors" })).toBeNull()

    const changed = documentWith({
      hash: `sha256:${"1".repeat(64)}`,
      blocks: TWO_ERRORS,
      warnings: [warning],
    })
    rerender(<IssuesBar document={changed} runbook={RUNBOOK} />)
    expect(screen.getByRole("list", { name: "Errors" })).toBeDefined()
    expect(screen.getByRole("button", { name: "Copy" })).toBeDefined()
  })

  it("shows the lists again when the toggle is clicked a second time", async () => {
    const user = userEvent.setup()
    bar({ blocks: TWO_ERRORS })
    await user.click(screen.getByRole("button", { name: "Hide until the runbook changes" }))
    await user.click(screen.getByRole("button", { name: "Show errors and warnings" }))
    expect(screen.getByRole("list", { name: "Errors" })).toBeDefined()
  })

  it("copies each message once, with its count and where, an error and a warning alike", async () => {
    const user = userEvent.setup()
    const copied = installClipboard()
    bar({
      blocks: [
        misconfigured(0, "first", [
          error(3, "<Example> needs the `command` prop.", inBlock("first")),
          error(8, "<Example> needs the `command` prop.", inBlock("first")),
        ]),
        misconfigured(1, "second", [error(4, "<Example> needs an `id`.", inBlock("second"))]),
      ],
      warnings: [
        warning,
        { ...warning, location: { file: "/work/demo/vars/dev.yml", span: span(5) } },
      ],
    })
    await user.click(screen.getByRole("button", { name: "Copy" }))
    await act(() => Bun.sleep(0))
    expect(copied).toEqual([
      [
        "<Example> needs the `command` prop. (\u00d72): lines 3, 8",
        "<Example> needs an `id`.: line 4",
        "<Example> has no `colour` prop, so it is ignored. (\u00d72): line 2, vars/dev.yml line 5",
      ].join("\n"),
    ])
    expect(screen.getByRole("button", { name: "Copied!" })).toBeDefined()
  })

  it("copies the nearest name an issue found after its message", async () => {
    const user = userEvent.setup()
    const copied = installClipboard()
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
        '`inputsId` names a block, and no block has that id. Did you mean "config"?: line 3',
        '<Example> has no `colour` prop, so it is ignored. Did you mean "color"?: line 2',
      ].join("\n"),
    ])
  })

  it("says why it copied nothing when the clipboard takes nothing, and copies on the next click", async () => {
    const user = userEvent.setup()
    let refuse = true
    installClipboard(() =>
      refuse ? Promise.reject(new Error("Clipboard is busy.")) : Promise.resolve(),
    )
    bar({ blocks: TWO_ERRORS, warnings: [warning] })
    await user.click(screen.getByRole("button", { name: "Copy" }))
    expect(await screen.findByText("Not copied: Clipboard is busy.")).toBeDefined()
    refuse = false
    await user.click(screen.getByRole("button", { name: "Copy" }))
    expect(await screen.findByRole("button", { name: "Copied!" })).toBeDefined()
    expect(screen.queryByText(/^Not copied/)).toBeNull()
  })
})
