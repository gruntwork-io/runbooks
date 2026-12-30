import type { Kept } from "./drawn.ts"

/**
 * Runs in the page, so it names nothing outside itself. An init script: it leaves on `walkPage`
 * what finds, names and tells an element, for each look that runs there.
 */
export function keepPageWords() {
  const kept = (): Kept => Reflect.get(globalThis, "walkKept")
  const FRAME = "section.block-frame"
  const STEP = `${FRAME}:is([data-class=task], [data-class=form])`
  const isSeen = (element: Element | null | undefined) =>
    element?.checkVisibility({ visibilityProperty: true }) === true
  const all = (selector: string, within: ParentNode = document) =>
    [...within.querySelectorAll<HTMLElement>(selector)].filter(isSeen)
  const one = (selector: string, within: ParentNode = document) => all(selector, within)[0]
  const text = (element: Element | null | undefined) =>
    (element?.textContent ?? "").replace(/\s+/gu, " ").trim()
  const RUN = /^(Run( again)?|Finish)$/u
  const hiddenIn = (step: Element, part: Element | null) => isSeen(step) && !isSeen(part)
  const idOf = (step: Element) => step.id.replace("runbook-block-", "")
  const barBottom = (pane: Element) =>
    one(".page-bar")?.getBoundingClientRect().bottom ?? pane.getBoundingClientRect().top
  const nameOf = (element: Element): string => {
    const step = element.closest(FRAME)
    if (element === step) return `step ${idOf(step)}`
    const control =
      element instanceof HTMLInputElement ||
      element instanceof HTMLSelectElement ||
      element instanceof HTMLTextAreaElement
    const labelled = control ? element.labels?.[0] : undefined
    const name =
      element.getAttribute("aria-label") ??
      (text(labelled ?? element) || element.getAttribute("placeholder") || "an empty place")
    return step === null ? name : `${name} in step ${idOf(step)}`
  }

  const placeOf = (): { words: string; element?: Element; top: number } => {
    const pane = one(".app-main")
    if (pane === undefined || one(".runbook-body", pane) === undefined)
      return { words: "none", top: 0 }
    if (pane.scrollTop === 0) return { words: "the top", top: 0 }
    const topOf = (element: Element) => element.getBoundingClientRect().top
    const was = kept().was
    if (was !== undefined && isSeen(was.element) && Math.abs(topOf(was.element) - was.top) <= 1) {
      const name = was.element.matches(FRAME) ? nameOf(was.element) : text(was.element)
      return { words: `${name}, where it stood`, element: was.element, top: topOf(was.element) }
    }
    const bar = barBottom(pane)
    const step = document.activeElement
    if (step !== null && step.matches(FRAME)) {
      const box = step.getBoundingClientRect()
      const over = box.top - bar
      const under = pane.getBoundingClientRect().bottom - box.bottom
      const stands =
        over >= -1 && under >= -1
          ? // The page keeps 8 px more free above a step than below it.
            Math.abs(over - under - 8) <= 4
            ? "whole, in the middle"
            : Math.abs(over - under) < 80
              ? "whole, near the middle"
              : "whole under the bar"
          : box.height > pane.getBoundingClientRect().bottom - bar && over >= -1 && over <= 20
            ? "its top under the bar"
            : undefined
      if (stands !== undefined)
        return { words: `${nameOf(step)}, ${stands}`, element: step, top: box.top }
    }
    const heading = all(".runbook-body :is(h1, h2, h3)", pane).find((each) => {
      const gap = Math.round(topOf(each) - bar)
      return gap >= 0 && gap <= 16
    })
    if (heading !== undefined)
      return { words: `${text(heading)}, under the bar`, element: heading, top: topOf(heading) }
    const atEnd = pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 1
    return { words: atEnd ? "the end" : "between", top: 0 }
  }

  const focusOf = () => {
    const active = document.activeElement
    if (active === null || active === document.body) return "nothing"
    const status = active.closest<HTMLElement>(FRAME)?.dataset["status"]
    if (RUN.test(text(active)) && status === "Done") return "nothing"
    const pane = active.closest(".app-main")
    if (pane === null) return nameOf(active)
    const box = active.getBoundingClientRect()
    const out = box.bottom <= barBottom(pane) || box.top >= pane.getBoundingClientRect().bottom
    return `${nameOf(active)}${out ? ", out of view" : ""}`
  }

  const noticeOf = (notice: HTMLElement) => [
    notice.closest(".app-main") === null ? "above the page" : "in the page",
    text(one(".session-notice-title", notice)),
    ...all(".session-notice-text > p:not(.session-notice-title)", notice).map(text),
    ...all("li", notice).map(text),
    `buttons: ${all("button", notice).map(nameOf).join(", ")}`,
  ]

  const popups = () => all("[role=dialog], [role=alertdialog], [role=menu]")

  const openOf = (popup: Element) => {
    const labels = popup.getAttribute("aria-labelledby")?.split(" ") ?? []
    const label =
      popup.getAttribute("aria-label") ??
      labels.map((id) => text(document.getElementById(id))).join(" ")
    return `${popup.getAttribute("role")} ${label}`
  }

  const sideways = () =>
    [...document.querySelectorAll<HTMLElement>("*")]
      .filter(
        (each) =>
          each.scrollWidth > each.clientWidth &&
          // The window scrolls though its overflow says "visible".
          (each === document.documentElement ||
            (each.closest("pre") === null &&
              /auto|scroll/u.test(getComputedStyle(each).overflowX))),
      )
      .map((each) => {
        const name = each === document.documentElement ? "the window" : `.${each.className}`
        return `${name} scrolls sideways`
      })

  const outOfReach = () => {
    const top = popups().at(-1)
    if (top === undefined) return []
    return all("button, input, select, textarea, [role^=menuitem]", top).flatMap((each) => {
      const { left, right, top: from, bottom, width, height } = each.getBoundingClientRect()
      const inWindow = left >= 0 && from >= 0 && right <= innerWidth && bottom <= innerHeight
      const hit = document.elementFromPoint(left + width / 2, from + height / 2)
      return inWindow && each.contains(hit) ? [] : [`${nameOf(each)} is out of reach`]
    })
  }

  const buttonsOf = (step: Element) =>
    [...step.querySelectorAll("button")].flatMap((each) => {
      const does = /^(Run|Finish|Submit|Undo Submit)( again)?$/u.exec(text(each))?.[1]
      if (does === undefined || hiddenIn(step, each)) return []
      const barred = each.closest(':disabled, [aria-disabled="true"], [inert]') !== null
      return [`${does} ${barred ? "off" : "on"}`]
    })

  const stepLine = (step: HTMLElement) => {
    const { look, status } = step.dataset
    const over = status === "Done" || status === "Failed"
    const ended = over && look !== "running"
    const said = step.querySelector(".block-status")
    const word = hiddenIn(step, said) ? "" : text(said)
    const fields = step.querySelectorAll<HTMLInputElement>('[data-testid^="field-"] input')
    return [
      [idOf(step), ended ? word : over ? "Running" : status].filter(Boolean).join(" "),
      ...[...fields].map((field) => {
        const value = field.type === "password" && field.value !== "" ? "filled" : field.value
        return `${text(field.labels?.[0])} ${value}`
      }),
      ...buttonsOf(step),
    ].join(", ")
  }

  const steps = () => [...document.querySelectorAll<HTMLElement>(STEP)]

  const words = {
    isSeen,
    all,
    one,
    text,
    idOf,
    barBottom,
    nameOf,
    placeOf,
    focusOf,
    notices: () => all("[data-notice]").flatMap(noticeOf),
    open: () => popups().map(openOf),
    steps,
    stepLine,
    waits: () =>
      steps().flatMap((step) =>
        [...step.querySelectorAll(".block-blockers")]
          .filter((strip) => !hiddenIn(step, strip))
          .map(
            (strip) => `${idOf(step)}: ${[...strip.querySelectorAll("p, li")].map(text).join(" ")}`,
          ),
      ),
    heard: () => kept().heard.slice(kept().from),
    misfits: () => [...sideways(), ...outOfReach()],
    /** What moves while the page comes to rest, though a record holds none of it. */
    moving: (top: number) => ({
      top,
      scrolled: [one(".app-main"), ...all(".session-notice-text")].map((each) => each?.scrollTop),
      boxes: popups().map((each) => {
        const { x, y, width, height } = each.getBoundingClientRect()
        return [x, y, width, height]
      }),
      live: [...document.querySelectorAll("[role=status], [aria-live=polite]")].map(text),
    }),
    /** Reads until what `drawn` gives has stood still. */
    atRest: async <Read>(
      rest: { readonly still: number; readonly within: number },
      read: () => Read,
      drawn: (now: Read) => unknown,
    ): Promise<Read> => {
      let last = read()
      for (let frames = 0, still = 0; still < rest.still; frames++) {
        if (frames === rest.within) throw new Error("The page still moves.")
        await new Promise(requestAnimationFrame)
        const now = read()
        still = JSON.stringify(drawn(now)) === JSON.stringify(drawn(last)) ? still + 1 : 0
        last = now
      }
      return last
    },
    /** After a look, for the next step: the place it named, and what it heard. */
    keep: (element: Element | undefined, top: number, place: string) => {
      const was = kept()
      was.at = element && { element, top }
      was.read = was.heard.length
      // A look is taken again, and a step that jumped may have come back by then.
      if (!place.endsWith(", where it stood")) was.was = undefined
    },
  }
  Object.assign(globalThis, { walkPage: words })
  return words
}

export type WalkPage = ReturnType<typeof keepPageWords>
