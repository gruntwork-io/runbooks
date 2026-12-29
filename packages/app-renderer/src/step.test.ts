import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { installDom } from "./testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { landOnHeading, landOnStep, landOnTrust } = await import("./step.ts")
const { onJumped } = await import("./jumps.ts")

afterEach(() => {
  document.body.replaceChildren()
  Reflect.deleteProperty(window.HTMLElement.prototype, "animate")
})

const log: string[] = []

function published() {
  log.length = 0
  return {
    files: {
      shown: true,
      press: () => undefined,
      badge: undefined,
      revealRunbook: () => void log.push("runbook back"),
    },
    navigation: {
      sections: () => [],
      jump: () => undefined,
      pages: undefined,
      showHidden: (...asked: ReadonlyArray<unknown>) => {
        log.push(`chapter ${asked.join(" ")}`)
        return true
      },
    },
    logs: undefined,
    trust: undefined,
    nextStep: undefined,
    sessionFolder: undefined,
    contents: undefined,
  }
}

function watched(html: string) {
  document.body.innerHTML = html
  window.HTMLElement.prototype.animate = function (this: HTMLElement, frames) {
    const [first] = frames as ReadonlyArray<Keyframe>
    log.push(`flash ${String(first?.["outline"])} ${String(first?.["outlineOffset"])}`)
    return {} as Animation
  }
  for (const element of document.querySelectorAll("section"))
    element.scrollIntoView = () => void log.push("scrolled")
}

const STEP = `<details><summary>More</summary><details><section data-block-index="4">
  <button>Run</button></section></details></details>`

describe("landing on a step", () => {
  it("gives the runbook back, shows the chapter, opens what folds the step, then moves, flashes and says where", () => {
    watched(STEP)
    const step = document.querySelector("section")!
    let shutAsScrolled: number | undefined
    step.scrollIntoView = () => {
      shutAsScrolled = document.querySelectorAll("details:not([open])").length
      log.push("scrolled")
    }
    const jumped: Element[] = []
    const stop = onJumped((landed) => {
      jumped.push(landed)
      log.push("said")
    })
    landOnStep(published(), 4, "info")
    stop()
    expect(log).toEqual([
      "runbook back",
      "chapter 4 center false",
      "scrolled",
      "flash 3px solid var(--color-info) -3px",
      "said",
    ])
    expect([...document.querySelectorAll("details")].map((each) => each.open)).toEqual([true, true])
    expect(shutAsScrolled).toBe(0)
    expect(document.activeElement).toBe(step)
    expect(jumped).toHaveLength(1)
    expect(jumped[0]).toBe(step)
  })

  it("lends the step the focus only while it has it", () => {
    watched(`${STEP}<button id="after">After</button>`)
    const step = document.querySelector("section")!
    landOnStep(published(), 4, "destructive")
    expect(step.getAttribute("tabindex")).toBe("-1")
    document.getElementById("after")!.focus()
    expect(step.hasAttribute("tabindex")).toBe(false)
  })

  it("lands on the trust notice in amber, and tells no jump", () => {
    watched(`<article class="runbook"><section class="trust">Trust it?</section></article>`)
    let jumps = 0
    const stop = onJumped(() => jumps++)
    landOnTrust(published())
    stop()
    expect(log).toEqual(["runbook back", "scrolled", "flash 3px solid var(--color-warning) -3px"])
    expect(document.activeElement).toBe(document.querySelector("section"))
    expect(jumps).toBe(0)
  })

  it("does nothing more for a step or a notice the page doesn't hold", () => {
    watched("")
    landOnStep(published(), 9, "info")
    landOnTrust(published())
    expect(document.activeElement).toBe(document.body)
  })
})

describe("landing on a heading", () => {
  const section = { id: "h", level: 2, text: "Here", page: 3 }
  const paged = () => {
    const given = published()
    const pages = {
      noun: "part",
      names: ["One", "Two"],
      current: 0,
      shown: 0,
      indices: [0, 3],
      goTo: (page: number) => void log.push(`start of ${page}`),
    }
    return { ...given, navigation: { ...given.navigation, pages } }
  }
  const scrolls = () => {
    const heading = document.getElementById("h")!
    heading.scrollIntoView = (options) =>
      void log.push(`scrolled to ${(options as ScrollIntoViewOptions).block}`)
    return heading
  }
  const told = (run: () => void) => {
    const jumped: Element[] = []
    const stop = onJumped((landed) => jumped.push(landed))
    run()
    stop()
    return jumped
  }

  it("opens what folds it, puts it at the top with the focus and a flash, and says where", () => {
    watched(
      `<section data-block-index="1"><details><details><h2 id="h">Here</h2></details></details></section>`,
    )
    const heading = scrolls()
    const jumped = told(() => landOnHeading(published(), { ...section, steps: [1] }))
    expect(log).toEqual([
      "runbook back",
      "chapter h start false",
      "scrolled to start",
      "flash 3px solid var(--color-info) -3px",
    ])
    expect([...document.querySelectorAll("details")].map((each) => each.open)).toEqual([true, true])
    expect(document.activeElement).toBe(heading)
    expect(jumped).toHaveLength(1)
    expect(jumped[0]).toBe(heading)
  })

  it.each([
    ["gone from the page", ""],
    ["on the page but not drawn", `<h2 id="h">Here</h2>`],
  ])("goes to its chapter's start for one that is %s", (_, html) => {
    watched(html)
    const heading = document.getElementById("h")
    if (heading !== null) heading.checkVisibility = () => false
    landOnHeading(paged(), section)
    expect(log).toEqual(["runbook back", "chapter h start false", "start of 1"])
    expect(document.activeElement).toBe(document.body)
  })

  const undrawn = (id: string) => `<h2 id="${id}">Here</h2>`
  const step = (index: number, inside = "") =>
    `<section data-block-index="${index}">${inside}</section>`
  it.each([
    ["inside a step that isn't done or can't run", step(1) + step(2), "2"],
    ["in a done step that is folded", step(1, step(2, undrawn("h"))), "2"],
    ["in a note that is closed, in a step that is drawn", step(1), "1"],
  ])("lands on the nearest step that is drawn for one %s", (_, html, index) => {
    watched(html)
    const heading = document.getElementById("h")
    if (heading !== null) heading.checkVisibility = () => false
    landOnHeading(paged(), { ...section, steps: [1, 2] })
    expect(document.activeElement?.getAttribute("data-block-index")).toBe(index)
    expect(log).not.toContain("start of 1")
  })

  it("lands a block that isn't on the page on the step around it, as for a heading", () => {
    watched(step(1))
    const given = paged()
    const navigation = { ...given.navigation, blockAt: () => ({ target: 7, page: 3, steps: [1] }) }
    landOnStep({ ...given, navigation }, 7, "info")
    expect(document.activeElement).toBe(document.querySelector("section"))
  })

  it("goes to the chapter's start where no step around is drawn either", () => {
    watched("")
    landOnHeading(paged(), { ...section, steps: [1, 2] })
    expect(log).toContain("start of 1")
  })

  it("flashes a small heading mostly outside its edge, which has no room below the letters", () => {
    watched(`<h3 id="h">Here</h3>`)
    scrolls()
    landOnHeading(published(), section)
    expect(log).toContain("flash 3px solid var(--color-info) -1px")
  })

  it("is at the top a frame later, though a scroll that is under way moved the page", async () => {
    watched(`<main style="overflow-y: auto"><div class="runbook-body"></div></main>`)
    const scroller = document.querySelector("main")!
    scroller.scrollTop = 200
    landOnHeading(published(), { id: "h", level: 2, text: "Here" })
    scroller.scrollTop = 90
    await new Promise((resolve) => {
      requestAnimationFrame(resolve)
    })
    expect(scroller.scrollTop).toBe(0)
  })

  it.each([
    ["the start of the chapters", `<div class="page-start" tabindex="-1"></div>`, ".page-start"],
    ["the runbook's text", "", ".runbook-body"],
  ])("goes to the top of the page outside the chapters, with %s focused", (_, start, focused) => {
    watched(`<main style="overflow-y: auto">${start}<div class="runbook-body"></div></main>`)
    const scroller = document.querySelector("main")!
    scroller.scrollTop = 200
    const jumped = told(() => landOnHeading(paged(), { id: "h", level: 2, text: "Here" }))
    const target = document.querySelector(focused)!
    expect(scroller.scrollTop).toBe(0)
    expect(document.activeElement).toBe(target)
    expect(jumped).toHaveLength(1)
    expect(jumped[0]).toBe(target)
  })
})
