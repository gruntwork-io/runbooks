import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { installDom } from "@runbooks/ui/test-dom"
import {
  privateTextOf,
  stopPageWatch,
  watchPage,
} from "../../.claude/skills/release/capture-checks.ts"

/**
 * The page's side of a recording's watch for private text
 * (.claude/skills/release/capture-checks.ts), in the kit's jsdom page. A
 * recording's frames show the page between the watch's reads, so each way
 * the watch reads is tested on a line shown only between two of them.
 */
const uninstall = installDom()
afterAll(uninstall)
// jsdom lays nothing out, so it has no innerText: the text shown, here, is the text in the page.
Object.defineProperty(HTMLElement.prototype, "innerText", {
  configurable: true,
  get(this: HTMLElement) {
    return this.textContent ?? ""
  },
})

// A made-up machine's, not this one's.
const patterns = privateTextOf({
  home: "/Users/grace",
  user: "grace",
  host: "grace-mbp.local",
}).map(({ pattern }) => ({ source: pattern.source, flags: pattern.flags }))

/** Lets the page run what it has queued: a MutationObserver's callback, and a timer's turn. */
const settle = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
/** Waits for the page's next animation frame. */
const nextFrame = () =>
  new Promise((resolve) => {
    requestAnimationFrame(resolve)
  })

const field = () => document.body.appendChild(document.createElement("input"))

afterEach(() => {
  stopPageWatch()
  document.body.replaceChildren()
})

describe("watchPage", () => {
  it("sees a line the page shows, then takes away before the watch stops", async () => {
    watchPage(patterns)
    const line = document.createElement("p")
    line.textContent = "cd /Users/grace/project"
    document.body.append(line)
    await settle()
    line.remove()
    expect(stopPageWatch()).toEqual(["cd /Users/grace/project"])
  })

  it("sees a value a script gives a field, and takes back, with no change to the page", async () => {
    const input = field()
    watchPage(patterns)
    input.value = "/Users/grace/notes"
    await nextFrame()
    await nextFrame()
    input.value = ""
    expect(stopPageWatch()).toEqual(["/Users/grace/notes"])
  })

  it("sees what is typed into a field at the keystroke", () => {
    const input = field()
    watchPage(patterns)
    input.value = "grace"
    input.dispatchEvent(new Event("input", { bubbles: true }))
    input.value = ""
    expect(stopPageWatch()).toEqual(["grace"])
  })

  it("sees nothing on a page that shows none of it", async () => {
    watchPage(patterns)
    document.body.append("author: Ada <ada@example.com>")
    await settle()
    expect(stopPageWatch()).toEqual([])
  })
})
