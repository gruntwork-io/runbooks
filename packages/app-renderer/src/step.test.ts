import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { installDom } from "./testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { landOnStep, landOnTrust } = await import("./step.ts")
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
    expect([document.activeElement, jumped]).toEqual([step, [step]])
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
    expect([document.activeElement, jumps]).toEqual([document.querySelector("section"), 0])
  })

  it("does nothing more for a step or a notice the page doesn't hold", () => {
    watched("")
    landOnStep(published(), 9, "info")
    landOnTrust(published())
    expect(document.activeElement).toBe(document.body)
  })
})
