import { afterAll, afterEach, describe, expect, it } from "bun:test"
import type { WindowCommands } from "../palette/windowCommands.ts"
import { installDom } from "../testDom.ts"
import type { RowProps } from "./contentsRows.tsx"
import type { ContentsRow } from "./rows.ts"

const uninstall = installDom()
afterAll(uninstall)
const { cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { WindowCommandsContext } = await import("../palette/windowCommands.ts")
const { ContentsRows } = await import("./contentsRows.tsx")
afterEach(cleanup)

const chapter = {
  kind: "chapter",
  key: "chapter-0",
  page: 0,
  noun: "part",
  name: "Plan",
  done: 0,
  total: 2,
  failed: 0,
  cantRun: 0,
  current: false,
} as const

const stepRow = {
  kind: "step",
  key: "step-2",
  index: 2,
  name: "Build",
  sign: "notDone",
  why: undefined,
  next: false,
  outside: false,
  heading: undefined,
} as const

const section = {
  kind: "section",
  key: "runbook-section-0",
  section: { id: "runbook-section-0", level: 3, text: "Notes" },
  deep: true,
  outside: false,
} as const

function PlainRow({ onChoose, textValue, ...props }: RowProps) {
  return <button type="button" onClick={onChoose} data-typed={textValue} {...props} />
}

function draw(rows: ReadonlyArray<ContentsRow>, here?: string) {
  const asked: Array<unknown> = []
  const commands = {
    published: {
      get: () => ({
        files: { revealRunbook: () => asked.push("runbook") },
        navigation: {
          pages: { goTo: (page: number) => asked.push(["chapter", page]) },
          showHidden: (target: unknown) => asked.push(["show", target]),
        },
      }),
    },
  } as unknown as WindowCommands
  render(
    <WindowCommandsContext value={commands}>
      <ContentsRows rows={rows} here={here} row={PlainRow} />
    </WindowCommandsContext>,
  )
  return { rows: screen.getAllByRole("button"), asked }
}

const named = (rows: ReadonlyArray<HTMLElement>) =>
  rows.map((row) => row.getAttribute("aria-label"))

describe("the contents list's rows, with no menu around them", () => {
  it("name a chapter with its place and count, and a step with how it stands", () => {
    const { rows } = draw([
      chapter,
      { ...chapter, key: "1", page: 1, total: 1, failed: 1, cantRun: 1 },
      { ...chapter, key: "2", page: 2, total: 0 },
      section,
      { ...stepRow, sign: "failed", next: true },
      { ...stepRow, key: "4", sign: "warnings" },
      { ...stepRow, key: "5", sign: "cantRun" },
      { ...stepRow, key: "6", sign: "cancelled" },
      { ...stepRow, key: "7", sign: "running" },
      { ...stepRow, key: "8", sign: "done" },
    ])
    expect(named(rows)).toEqual([
      "Part 1: Plan, 0 of 2 steps done",
      "Part 2: Plan, 0 of 1 step done, 1 failed, 1 can't run",
      "Part 3: Plan",
      "Notes",
      "Build, failed, next step",
      "Build, done, with warnings",
      "Build, can't run",
      "Build, cancelled",
      "Build, running",
      "Build, done",
    ])
    expect(rows.map((row) => row.textContent)).toEqual([
      "1Plan0/2",
      "2Plan0/1",
      "3Plan",
      "Notes",
      "BuildNext",
      "Build",
      "Build",
      "Build",
      "Build",
      "Build",
    ])
    expect(rows.map((row) => row.dataset["typed"])).toEqual([
      "Plan",
      "Plan",
      "Plan",
      "Notes",
      ...Array.from({ length: 6 }, () => "Build"),
    ])
  })

  it("puts a tick in place of the number of a chapter whose steps are all done", () => {
    const { rows } = draw([{ ...chapter, done: 2 }])
    expect(rows[0]?.textContent).toBe("Plan2/2")
    expect(rows[0]?.querySelector("svg.contents-tick")).not.toBeNull()
  })

  it("say which row the reader is at, and which chapter is on screen", () => {
    const { rows } = draw([{ ...chapter, current: true }, section, stepRow], "step-2")
    expect(
      rows.map((row) => [row.getAttribute("aria-current"), row.getAttribute("data-here")]),
    ).toEqual([
      ["page", "chapter"],
      [null, null],
      ["location", ""],
    ])
    cleanup()
    const [first] = draw([{ ...chapter, current: true }], "chapter-0").rows
    expect(first?.getAttribute("aria-current")).toBe("location")
  })

  it("say why a step waits as its description, and show it with a cut title in a tooltip", () => {
    const { rows } = draw([
      { ...stepRow, sign: "waiting", why: "Waits for Plan" },
      { ...stepRow, key: "3" },
    ])
    const [waiting, open] = rows
    expect(waiting?.getAttribute("aria-description")).toBe("Waits for Plan")
    expect(open?.hasAttribute("aria-description")).toBe(false)
    fireEvent.pointerEnter(waiting!)
    fireEvent.pointerEnter(open!)
    expect([waiting?.title, open?.title]).toEqual(["Waits for Plan", ""])
    for (const row of rows)
      Object.defineProperties(row.querySelector(".contents-title"), {
        scrollHeight: { value: 54 },
        clientHeight: { value: 36 },
      })
    fireEvent.pointerEnter(waiting!)
    fireEvent.pointerEnter(open!)
    expect([waiting?.title, open?.title]).toEqual(["Build\nWaits for Plan", "Build"])
  })

  it("mark an author's invisible characters in the row, its name and its tooltip", () => {
    const { rows } = draw([
      { ...stepRow, name: "Bu\u202Eild", sign: "waiting", why: "Waits for a\u200Bb" },
      { ...section, section: { ...section.section, text: "No\u202Etes" } },
    ])
    expect(named(rows)).toEqual(["Bu[U+202E]ild, waiting", "No[U+202E]tes"])
    expect(rows[0]?.textContent).toBe("BuU+202Eild")
    expect(rows[0]?.getAttribute("aria-description")).toBe("Waits for a[U+200B]b")
    fireEvent.pointerEnter(rows[0]!)
    expect(rows[0]?.title).toBe("Waits for a[U+200B]b")
  })

  it("go to a chapter, bringing the runbook back first", () => {
    const { rows, asked } = draw([{ ...chapter, page: 2 }])
    fireEvent.click(rows[0]!)
    expect(asked).toEqual(["runbook", ["chapter", 2]])
  })

  it("go to a step and to a heading", () => {
    const { rows, asked } = draw([stepRow, section])
    fireEvent.click(rows[0]!)
    expect(asked).toEqual(["runbook", ["show", 2]])
    asked.length = 0
    fireEvent.click(rows[1]!)
    expect(asked).toEqual(["runbook", ["show", "runbook-section-0"]])
  })
})
