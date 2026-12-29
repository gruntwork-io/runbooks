import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { installDom } from "../testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { findMatches, FIND_IGNORE, findOpens } = await import("./matches.ts")
const { firstFrom, firstInChapter } = await import("./whereYouAre.ts")

// jsdom has no layout: this answers as Chromium does for what these pages hide.
const own = Object.getOwnPropertyDescriptor(Element.prototype, "checkVisibility")
beforeEach(() => {
  Element.prototype.checkVisibility = function (this: Element) {
    if (this.closest("[hidden]") !== null || this.closest("[data-covered]") !== null) return false
    const shut = this.closest("details:not([open])")
    return shut === null || shut === this || this.closest("summary") !== null
  }
})
afterEach(() => {
  if (own === undefined) Reflect.deleteProperty(Element.prototype, "checkVisibility")
  else Object.defineProperty(Element.prototype, "checkVisibility", own)
  document.body.innerHTML = ""
})

const chapter = (number: number, title: string, inner: string, shown = number === 0) =>
  `<div data-runbook-page="${number}" data-runbook-name="${title}" data-runbook-titled=""${shown ? "" : " hidden"}><section>${inner}</section></div>`

function mount(body: string, files = "<p>needle in a file</p>"): void {
  document.body.innerHTML = `
    <p>needle in the header</p>
    <div>
      <div class="runbook-column">
        <div><p>needle in a notice above the page</p></div>
        <main class="app-main">
          <article><p>needle in the trust notice</p><div class="runbook-body">${body}</div></article>
        </main>
      </div>
      <aside class="files-panel">${files}</aside>
    </div>`
  for (const details of document.querySelectorAll(".runbook-body details.own")) findOpens(details)
}

const found = (query = "needle") =>
  findMatches(document, query).map((match) =>
    match.title === null
      ? `${match.range.startContainer.textContent}`
      : `title ${match.chapter! + 1}`,
  )

describe("what Find searches", () => {
  it("is every chapter, hidden or not, and what is before, between and after them, then Files", () => {
    mount(
      "<p>needle before</p>" +
        chapter(0, "One", "<p>needle one</p>") +
        "<p>needle between</p>" +
        chapter(1, "Two", "<p>needle two</p>") +
        "<p>needle after</p>",
    )
    expect(found()).toEqual([
      "needle before",
      "needle one",
      "needle between",
      "needle two",
      "needle after",
      "needle in a file",
    ])
    expect(findMatches(document, "needle").map((match) => match.chapter)).toEqual([
      null,
      0,
      null,
      1,
      null,
      null,
    ])
  })

  it("counts a chapter's title once, at the chapter's start, and not one a condition hides", () => {
    mount(
      chapter(0, "needle and needle", "<p>needle one</p>") +
        chapter(1, "Needle two", "<p>words</p>") +
        `<div data-runbook-page="2" data-runbook-name="Needle hidden" data-runbook-titled="" hidden><section hidden></section></div>` +
        `<div data-runbook-page="3" data-runbook-name="Chapter needle" hidden><section></section></div>`,
      "",
    )
    expect(found()).toEqual(["title 1", "needle one", "title 2"])
  })

  it("leaves out text only a screen reader gets, and what Find is told to", () => {
    mount(
      `<p>needle</p><span class="sr-only">needle for a reader</span>` +
        `<div ${Object.keys(FIND_IGNORE)[0]}><p>needle in the bar</p></div>`,
      "",
    )
    expect(found()).toEqual(["needle"])
  })

  it("looks into a closed <details> of the runbook's own text, and no other", () => {
    mount(
      `<details class="own"><summary>s</summary><p>needle in the runbook's</p>needle direct</details>` +
        `<details><summary>needle summary</summary><p>needle in the app's</p>needle</details>` +
        chapter(0, "One", "") +
        chapter(1, "Two", `<details class="own"><summary>s</summary><p>needle far</p></details>`),
      "",
    )
    expect(found()).toEqual([
      "needle in the runbook's",
      "needle direct",
      "needle summary",
      "needle far",
    ])
    expect(document.querySelector("details[open]")).toBeNull()
  })

  it("leaves closed in a hidden chapter what stays closed in the one shown, and opens nothing to see", () => {
    mount(
      chapter(0, "One", "") +
        chapter(
          1,
          "Two",
          `<div hidden><p>needle in closed outputs</p></div>` +
            `<p style="display: none">needle of a folded step</p>` +
            `<div style="visibility: hidden"><p>needle unseen</p></div>` +
            `<details><summary>s</summary><p>needle in the app's details</p></details>` +
            `<p>needle</p>`,
        ),
      "",
    )
    const before = document.body.innerHTML
    expect(found()).toEqual(["needle"])
    expect(document.body.innerHTML).toBe(before)
  })

  it("searches the runbook under Files, and Files only while it is on screen", () => {
    mount("<p>needle</p>")
    document.querySelector(".app-main")!.setAttribute("data-covered", "")
    document.querySelector<HTMLElement>(".app-main")!.style.display = "none"
    expect(found()).toEqual(["needle", "needle in a file"])
    document.querySelector(".files-panel")!.setAttribute("hidden", "")
    expect(found()).toEqual(["needle"])
  })
})

describe("where Find counts from", () => {
  const RUNBOOK =
    "<p>needle intro</p>" +
    chapter(0, "Needle one", "<p>needle one</p>", false) +
    chapter(1, "Needle two", "<p>needle two</p><p>needle below</p>", true) +
    chapter(2, "Needle three", "<p>needle three</p>", false)

  const at = (anchor: string | undefined, more: Partial<Parameters<typeof firstFrom>[1]> = {}) => {
    const matches = findMatches(document, "needle")
    const text = anchor === undefined ? undefined : document.createRange()
    if (text !== undefined)
      text.setStart(
        [...document.querySelectorAll("p")].find((p) => p.textContent === anchor)!.firstChild!,
        0,
      )
    const index = firstFrom(matches, {
      chapter: 1,
      covered: false,
      anchor: text,
      titlePassed: false,
      line: undefined,
      scrollTop: 0,
      ...more,
    })
    const match = matches[index]!
    return match.title === null
      ? match.range.startContainer.textContent
      : `title ${match.chapter! + 1}`
  }

  it("is the first match not above the text at the top, never one of an earlier chapter", () => {
    mount(RUNBOOK)
    expect(at("needle two")).toBe("title 2")
    expect(at("needle two", { titlePassed: true })).toBe("needle two")
    expect(at("needle below", { titlePassed: true })).toBe("needle below")
    expect(at("needle intro")).toBe("needle intro")
    // At the top of the page, above the chapter shown, the chapters before it are behind.
    expect(at("needle intro", { chapter: 2 })).toBe("needle intro")
    mount(
      "<p>above</p>" +
        chapter(0, "One", "<p>needle one</p>", false) +
        chapter(1, "Two", "<p>needle two</p>", true),
    )
    expect(at("above")).toBe("needle two")
  })

  it("has the chapter's title until its start is above the view", () => {
    mount(RUNBOOK)
    const matches = findMatches(document, "needle two")
    const from = (titlePassed: boolean) =>
      matches[
        firstFrom(matches, {
          chapter: 1,
          covered: false,
          anchor: undefined,
          titlePassed,
          line: undefined,
          scrollTop: 0,
        })
      ]!.title !== null
    expect(from(false)).toBe(true)
    expect(from(true)).toBe(false)
  })

  it("is the first of all when nothing is left, and Files' first while Files covers the runbook", () => {
    mount(RUNBOOK, "<p>other</p>")
    expect(at("other", { titlePassed: true })).toBe("needle intro")
    mount(RUNBOOK)
    expect(at(undefined, { covered: true })).toBe("needle in a file")
  })

  it("starts at the chapter's own title when the person goes to a chapter", () => {
    mount(RUNBOOK)
    const matches = findMatches(document, "needle")
    expect(matches[firstInChapter(matches)]!.title?.dataset["runbookName"]).toBe("Needle two")
    expect(firstInChapter([])).toBe(-1)
  })
})
