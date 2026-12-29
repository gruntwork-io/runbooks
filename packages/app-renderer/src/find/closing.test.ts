import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { installDom } from "../testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { focusOnClosing } = await import("./focusMatch.ts")
const { findMatches } = await import("./matches.ts")

// jsdom has no layout: this answers as Chromium does for `hidden`.
const own = Object.getOwnPropertyDescriptor(Element.prototype, "checkVisibility")
beforeEach(() => {
  Element.prototype.checkVisibility = function (this: Element) {
    return this.closest("[hidden]") === null
  }
})
afterEach(() => {
  if (own === undefined) Reflect.deleteProperty(Element.prototype, "checkVisibility")
  else Object.defineProperty(Element.prototype, "checkVisibility", own)
  document.body.innerHTML = ""
})

const chapter = (number: number, hidden: boolean) =>
  `<div data-runbook-page="${number}" data-runbook-name="Needle ${number}" data-runbook-titled="" tabindex="-1" ${hidden ? "hidden" : ""} id="chapter-${number}"><section><p id="text-${number}">needle ${number}</p></section></div>`

function mount(shown: 0 | 1 = 1) {
  document.body.innerHTML = `<div class="runbook-column"><main class="app-main"><article>
    <div class="page-start" tabindex="-1"></div>
    <div class="runbook-body">${chapter(0, shown !== 0)}${chapter(1, shown !== 1)}<button id="before">Run</button></div>
  </article></main></div>`
  const matches = findMatches(document, "needle")
  const title = (number: number) =>
    matches.find((match) => match.title?.id === `chapter-${number}`)!
  const text = (number: number) =>
    matches.find((match) => match.title === null && match.chapter === number)!
  return { title, text, before: document.querySelector<HTMLElement>("#before")! }
}

const focused = () => {
  const active = document.activeElement!
  return active.id === "" ? active.className : active.id
}

describe("where closing Find puts the keyboard", () => {
  it("goes to a match on screen, gone to or not", () => {
    for (const arrived of [true, false]) {
      const { text, before } = mount()
      expect(focusOnClosing(text(1), arrived, before)).toBe(true)
      expect(focused()).toBe("text-1")
    }
  })

  it("goes to the start of the chapter for its title", () => {
    const { title, before } = mount()
    focusOnClosing(title(1), false, before)
    expect(focused()).toBe("chapter-1")
    const first = mount(0)
    focusOnClosing(first.title(0), true, first.before)
    expect(focused()).toBe("page-start")
  })

  it("goes back where it was for a match it never went to that is out of view", () => {
    for (const match of ["text", "title"] as const) {
      const page = mount()
      focusOnClosing(page[match](0), false, page.before)
      expect(focused()).toBe("before")
    }
  })

  it("leaves a match scrolled out of view, unless Find had gone to it", () => {
    for (const [arrived, at] of [
      [false, "before"],
      [true, "text-1"],
    ] as const) {
      const { text, before } = mount()
      const match = text(1)
      match.range.getBoundingClientRect = () => DOMRect.fromRect({ y: 5000, width: 40, height: 16 })
      focusOnClosing(match, arrived, before)
      expect(focused()).toBe(at)
    }
  })

  it("goes back with no match", () => {
    const { before } = mount()
    focusOnClosing(undefined, false, before)
    expect(focused()).toBe("before")
  })

  it("goes back to a field or a button that clips what is in it, and leaves the field's caret", () => {
    mount()
    document.querySelector("#chapter-1 section")!.innerHTML = `
      <input id="region" value="staging" style="overflow-y: clip">
      <button id="copy" style="overflow-y: clip">Copy code</button>`
    const field = document.querySelector("input")!
    field.setSelectionRange(7, 7)
    for (const back of [field, document.querySelector("button")!]) {
      Object.defineProperty(back, "clientTop", { value: 1 })
      back.getBoundingClientRect = () => DOMRect.fromRect({ y: 100, width: 80, height: 24 })
      focusOnClosing(undefined, false, back)
      expect(focused()).toBe(back.id)
    }
    expect([field.selectionStart, field.selectionEnd]).toEqual([7, 7])
  })

  it("goes to the chapter shown when the place before is not on screen", () => {
    const { text, before } = mount()
    before.closest<HTMLElement>(".runbook-body")!.append(before)
    before.hidden = true
    focusOnClosing(undefined, false, before)
    expect(focused()).toBe("chapter-1")
    before.remove()
    focusOnClosing(text(0), false, before)
    expect(focused()).toBe("chapter-1")
  })

  it("goes to the page when the place before is not on screen and there are no chapters", () => {
    document.body.innerHTML = `<div class="runbook-body"><p>words</p></div><button hidden>Run</button>`
    focusOnClosing(undefined, false, document.querySelector("button"))
    expect(focused()).toBe("runbook-body")
  })

  it("takes no focus when nothing had it", () => {
    mount()
    expect(focusOnClosing(undefined, false, null)).toBe(false)
    expect(document.activeElement).toBe(document.body)
  })
})
