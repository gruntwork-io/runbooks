import { describe, expect, it } from "bun:test"
import type { ContentsRow } from "../contents/rows.ts"
import { placesOf } from "./runbookRows.ts"

const chapter = (page: number, name: string, noun = "chapter"): ContentsRow => ({
  kind: "chapter",
  key: `chapter-${page}`,
  page,
  noun,
  name,
  done: 0,
  total: 0,
  failed: 0,
  cantRun: 0,
  current: page === 0,
})

const section = (at: number, text: string, outside = false): ContentsRow => {
  const id = `runbook-section-${at}`
  return {
    kind: "section",
    key: id,
    section: { id, level: 2, text },
    deep: false,
    outside,
  }
}

const step = (index: number, name: string, outside = false): ContentsRow => ({
  kind: "step",
  key: `step-${index}`,
  index,
  name,
  sign: "notDone",
  why: undefined,
  next: false,
  outside,
  heading: undefined,
})

const told = (rows: ReadonlyArray<ContentsRow>) =>
  placesOf(rows).map(({ label, where }) => (where === undefined ? label : `${label} | ${where}`))

describe("the runbook's rows in the palette", () => {
  it("name the chapter each is in, and a chapter its number by its own noun", () => {
    const rows = [
      section(0, "Before", true),
      chapter(0, "Set up", "part"),
      section(1, "Tools"),
      step(0, "Install"),
      step(1, "Later", true),
    ]
    expect(told(rows)).toEqual([
      "Before",
      "Set up | Part 1",
      "Tools | Set up",
      "Install | Set up",
      "Later",
    ])
    expect(placesOf(rows).map(({ keywords }) => keywords)).toEqual([[], ["Part 1"], [], [], []])
  })

  it("number a title's second and later rows in one chapter, whatever their kind", () => {
    const rows = [
      section(0, "Verify", true),
      chapter(0, "One"),
      section(1, "Verify"),
      step(0, "Verify"),
      step(1, "Verify"),
      chapter(1, "Two"),
      step(2, "Verify"),
      step(3, "Verify", true),
    ]
    expect(told(rows)).toEqual([
      "Verify",
      "One | Chapter 1",
      "Verify | One",
      "Verify (2) | One",
      "Verify (3) | One",
      "Two | Chapter 2",
      "Verify | Two",
      "Verify (2)",
    ])
    expect(new Set(placesOf(rows).map(({ title }) => title))).toEqual(
      new Set(["Verify", "One", "Two"]),
    )
  })

  it("mark what a reader doesn't see in a title, and tell apart titles that read alike once marked", () => {
    const rows = [
      section(0, "Set\u200B", true),
      section(1, "Set[U+200B]", true),
      section(2, "Set\u200C", true),
    ]
    expect(told(rows)).toEqual(["Set[U+200B]", "Set[U+200B] (2)", "Set[U+200C]"])
  })
})
