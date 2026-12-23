import { afterAll, describe, expect, it } from "bun:test"
import { installDom } from "../testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { searchPage } = await import("./onPage.ts")

describe("going to a match while the page still scrolls", () => {
  it.each([
    ["has the match in the middle of the view a frame later", () => {}, 710],
    [
      "stays where it is a frame later when the match's text has gone from the page",
      () => document.querySelector("p")!.replaceChildren(),
      1010,
    ],
  ])("%s", async (_, meanwhile, later) => {
    document.body.innerHTML = `<main style="overflow-y: auto"><p>needle</p></main>`
    const scroller = document.querySelector("main")!
    let scrollTop = 0
    Object.defineProperties(scroller, {
      scrollTop: {
        get: () => scrollTop,
        set: (top: number) => {
          scrollTop = top
        },
      },
      scrollHeight: { value: 2000 },
      clientHeight: { value: 200 },
    })
    scroller.getBoundingClientRect = () => DOMRect.fromRect({ y: 100, height: 200 })
    const range = document.createRange()
    range.selectNodeContents(document.querySelector("p")!)
    range.getBoundingClientRect = () =>
      range.collapsed ? new DOMRect() : DOMRect.fromRect({ y: 900 - scrollTop, height: 20 })

    searchPage().go({ range, files: false, chapter: null, title: null })
    expect(scrollTop).toBe(710)
    scrollTop += 300
    meanwhile()
    await new Promise((resolve) => {
      requestAnimationFrame(resolve)
    })
    expect(scrollTop).toBe(later)
  })
})
