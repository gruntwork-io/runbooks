import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { installDom } from "@runbooks/ui/test-dom"
import type { AdmonitionProps } from "./shape.ts"

// What Admonition's view draws from its props, and, in a page (test-dom.ts)
// with the timers its fade runs on made fake, what it draws as a confirmed
// note waits and fades. The view in the window is e2e/admonition.spec.ts's.
// The view loads once a page is installed, as the markdown it draws does.
const uninstall = installDom()
afterAll(uninstall)
const { AdmonitionView } = await import("./View.tsx")
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react")
afterEach(cleanup)

const NOTHING_HIDDEN: Parameters<typeof AdmonitionView>[0]["hidden"] = {
  has: () => false,
  hide: () => {},
  notKept: () => undefined,
}

type Markdown = Parameters<typeof AdmonitionView>[0]["markdown"]

const drawn = (
  props: AdmonitionProps,
  children?: string,
  hidden = NOTHING_HIDDEN,
  markdown: Markdown = {},
) =>
  renderToStaticMarkup(
    <AdmonitionView props={props} markdown={markdown} hidden={hidden}>
      {children === undefined ? null : <p>{children}</p>}
    </AdmonitionView>,
  )

describe("Admonition's view", () => {
  it("draws each type as a note named for it, headed by its title or else by that name", () => {
    expect(drawn({ type: "note" })).toContain('role="note" aria-label="Note"')
    expect(drawn({ type: "info" })).toContain('aria-label="Info"')
    expect(drawn({ type: "warning" })).toContain('aria-label="Warning"')
    expect(drawn({ type: "danger" })).toContain('aria-label="Danger"')
    expect(drawn({ type: "warning" })).toContain('<div class="mb-2 font-bold">Warning</div>')
    expect(drawn({ type: "warning", title: "" })).toContain(
      '<div class="mb-2 font-bold">Warning</div>',
    )
    expect(drawn({ type: "warning", title: "Careful" })).toContain(
      '<div class="mb-2 font-bold">Careful</div>',
    )
  })

  it("draws its title and description as the window draws their markdown, and as text where it has none", () => {
    const formatted = { title: <strong>Careful</strong>, description: <em>It costs.</em> }
    const both = { type: "warning", title: "**Careful**", description: "_It costs._" } as const
    expect(drawn(both, undefined, NOTHING_HIDDEN, formatted)).toContain(
      '<div class="mb-2 font-bold"><strong>Careful</strong></div><div><em>It costs.</em></div>',
    )
    expect(drawn(both)).toContain(
      '<div class="mb-2 font-bold">**Careful**</div><div>_It costs._</div>',
    )
    expect(drawn({ type: "warning", title: "" }, undefined, NOTHING_HIDDEN, formatted)).toContain(
      '<div class="mb-2 font-bold">Warning</div>',
    )
  })

  it("colors each type's box its own way, in the theme's colors, with its own icon", () => {
    expect(drawn({ type: "note" })).toContain("border-border bg-muted")
    expect(drawn({ type: "info" })).toContain("border-info/40 bg-info-muted")
    expect(drawn({ type: "warning" })).toContain("border-warning/30 bg-warning-muted")
    expect(drawn({ type: "danger" })).toContain("border-destructive/30 bg-destructive-muted")
    const icon = (type: AdmonitionProps["type"]) =>
      /<svg [^>]*class="lucide (lucide-[a-z-]+)[^"]*"[^>]*aria-hidden="true"/.exec(
        drawn({ type }),
      )?.[1]
    expect([icon("note"), icon("info"), icon("warning"), icon("danger")]).toEqual([
      "lucide-circle-check-big",
      "lucide-info",
      "lucide-triangle-exclamation-point",
      "lucide-circle-exclamation-point",
    ])
  })

  it("shows its description in place of the markdown written inside it, and the markdown without one", () => {
    const both = drawn({ type: "info", description: "It costs money." }, "Read the pricing page.")
    expect(both).toContain("<div>It costs money.</div>")
    expect(both).not.toContain("pricing")
    const markdown =
      /<div class="mb-2 font-bold">Info<\/div><div class="[^"]*"><p>Read the pricing page.<\/p><\/div>/
    expect(drawn({ type: "info" }, "Read the pricing page.")).toMatch(markdown)
    expect(drawn({ type: "info", description: "" }, "Read the pricing page.")).toMatch(markdown)
  })

  it("offers a close button only when closable", () => {
    expect(drawn({ type: "note", closable: true })).toContain('aria-label="Close"')
    expect(drawn({ type: "note", closable: false })).not.toContain("Close")
    expect(drawn({ type: "note" })).not.toContain("<button")
  })

  it("offers its confirmation as a button, red for a warning or a danger", () => {
    const button = (type: AdmonitionProps["type"]) =>
      /<button type="button" class="([^"]*)">I understand<\/button>/.exec(
        drawn({ type, confirmationText: "I understand" }),
      )?.[1]
    expect(button("note")).toContain("bg-primary ")
    expect(button("info")).toContain("bg-info ")
    expect(button("warning")).toContain("bg-destructive ")
    expect(button("danger")).toContain("bg-destructive ")
    expect(button("note")).toContain("disabled:cursor-not-allowed disabled:opacity-50")
  })

  it("is drawn in full, ready to fade out over a second once confirmed", () => {
    const box = /<div role="note" aria-label="Note" class="([^"]*)">/.exec(
      drawn({ type: "note", confirmationText: "OK" }),
    )?.[1]
    expect(box).toContain("transition-opacity duration-1000")
    expect(box).not.toContain("opacity-0")
  })

  const forGood = {
    type: "info",
    confirmationText: "Got it",
    allowPermanentHide: true,
    storageKey: "welcome",
  } as const

  it("offers \"Don't show me this again\" under its confirmation when it hides for good, in the box's own colour", () => {
    expect(drawn(forGood)).toContain(
      '<label class="mt-3 flex cursor-pointer items-center gap-2"><input type="checkbox" class="cursor-pointer"/><span class="text-sm">Don&#x27;t show me this again</span></label>',
    )
    expect(drawn({ type: "info", confirmationText: "Got it" })).not.toContain("show me this again")
  })

  it("draws nothing once its storageKey is hidden in its runbook", () => {
    const hidden = (key: string) => ({
      ...NOTHING_HIDDEN,
      has: (asked: string) => asked === key,
    })
    expect(drawn(forGood, undefined, hidden("welcome"))).toBe("")
    expect(drawn(forGood, undefined, hidden("billing"))).toContain("Got it")
  })

  it("stays, and says it shows again next time, when its hide was not kept", () => {
    const why = "Disk full."
    const hidden = (key: string) => ({
      ...NOTHING_HIDDEN,
      notKept: (asked: string) => (asked === key ? why : undefined),
    })
    expect(drawn(forGood, undefined, hidden("welcome"))).toContain(
      '<p role="status" class="mt-3">Runbooks could not keep this note hidden, so it shows again next time. Disk full.</p>',
    )
    expect(drawn(forGood, undefined, hidden("billing"))).not.toContain("could not keep")
    expect(drawn({ ...forGood, description: "It costs." }, undefined, hidden("welcome"))).toContain(
      "<div>It costs.</div>",
    )
  })
})

describe("Admonition's view as a confirmed note fades", () => {
  const WELCOME = {
    type: "info",
    title: "Welcome!",
    confirmationText: "Got it",
    allowPermanentHide: true,
    storageKey: "welcome",
  } as const

  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  const wait = (ms: number) => act(() => void jest.advanceTimersByTime(ms))
  const note = () => screen.queryByRole("note")
  const faded = () => note()?.classList.contains("opacity-0")

  const confirmed = (hidden: Parameters<typeof AdmonitionView>[0]["hidden"], ticked = true) => {
    render(
      <AdmonitionView props={WELCOME} markdown={{}} hidden={hidden}>
        {null}
      </AdmonitionView>,
    )
    if (ticked) act(() => void fireEvent.click(screen.getByRole("checkbox")))
    act(() => void fireEvent.click(screen.getByRole("button", { name: "Got it" })))
  }

  it("waits a quarter of a second, fades for a second, and is then gone, its hide kept", () => {
    const asked: string[] = []
    confirmed({
      ...NOTHING_HIDDEN,
      hide: (key) => void asked.push(key),
      has: (key) => asked.includes(key),
    })
    expect(asked).toEqual(["welcome"])
    wait(249)
    expect(faded()).toBe(false)
    wait(1)
    expect(faded()).toBe(true)
    wait(999)
    expect(note()).not.toBeNull()
    wait(1)
    expect(note()).toBeNull()
  })

  it("fades a closed note at once, and it is gone a second later, the other staying and no hide asked for", () => {
    const asked: string[] = []
    const hidden = { ...NOTHING_HIDDEN, hide: (key: string) => void asked.push(key) }
    for (const title of ["Closed", "Left"])
      render(
        <AdmonitionView
          props={{ type: "warning", title, closable: true, storageKey: title }}
          markdown={{}}
          hidden={hidden}
        />,
      )
    act(() => void fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]!))
    const [closed, left] = screen.getAllByRole("note")
    expect(closed!.classList.contains("opacity-0")).toBe(true)
    wait(1000)
    expect(screen.queryByText("Closed")).toBeNull()
    expect(screen.getAllByRole("note")).toHaveLength(1)
    expect(left!.classList.contains("opacity-0")).toBe(false)
    expect(asked).toEqual([])
  })

  it("lets a note be confirmed with its box not ticked: the button turns off, the note goes, and no hide is asked for", () => {
    const asked: string[] = []
    const hidden = { ...NOTHING_HIDDEN, hide: (key: string) => void asked.push(key) }
    confirmed(hidden, false)
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Got it" }).disabled).toBe(true)
    wait(250)
    wait(1000)
    expect(note()).toBeNull()
    expect(asked).toEqual([])
  })

  it("stays drawn, not faded, long after it would have faded, when its hide was not kept", () => {
    const why = "Disk full."
    confirmed({ ...NOTHING_HIDDEN, notKept: (key) => (key === "welcome" ? why : undefined) })
    wait(250)
    expect(faded()).toBe(false)
    wait(10_000)
    expect(faded()).toBe(false)
    expect(note()?.textContent).toContain(`it shows again next time. ${why}`)
  })
})
