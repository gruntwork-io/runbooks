import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { DocumentView, type ShownView } from "@runbooks/core/protocol"
import { makeLiveStore } from "./live.ts"
import { fakeFollowing } from "./test-utils/fakeFollowing.ts"
import { installDom } from "./testDom.ts"

const uninstall = installDom()
afterAll(uninstall)
const { act, cleanup, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
const { FollowingContext } = await import("./following.ts")
const { BlockLink, frameId } = await import("./blockLink.tsx")
const { heardName, sameStep, stepNamesIn } = await import("./stepName.ts")
afterEach(cleanup)

const block = (index: number, id: string, more: Record<string, unknown> = {}) => ({
  _tag: "Configured",
  props: {},
  index,
  tag: "Step",
  block: "Step",
  class: "task",
  id,
  step: true,
  effects: [],
  span: { start: { line: 1, column: 1 }, end: { line: 2, column: 1 } },
  ...more,
})

const form = (index: number, id: string, more: Record<string, unknown> = {}) =>
  block(index, id, { tag: "Ask", block: "Ask", class: "form", ...more })

const documentOf = (...blocks: ReadonlyArray<ReturnType<typeof block>>) =>
  Schema.decodeUnknownSync(DocumentView)({
    hash: `sha256:${"0".repeat(64)}`,
    tree: {
      type: "root",
      children: blocks.map(({ index }) => ({ type: "block", index, children: [] })),
    },
    blocks,
    warnings: [],
  })

const titled = (title: string) => documentOf(block(0, "check", { title }))

function linkTo(document: DocumentView, onPage: ReadonlySet<string>) {
  const live = makeLiveStore()
  const show = (shown: ReadonlyMap<number, ShownView>) =>
    live.set({ blocks: new Map(), document, shown })
  show(new Map())
  const drawn = render(
    <FollowingContext value={fakeFollowing({ live })}>
      <BlockLink block="check" onPage={onPage} />
    </FollowingContext>,
  )
  return { ...drawn, show }
}

const ON_PAGE: ReadonlySet<string> = new Set(["check"])

describe("a step's name", () => {
  it("is its title as filled in, else as written, else its id as written", () => {
    const document = documentOf(
      block(0, "filled", { title: "Check {{ .inputs.env }}" }),
      block(1, "written", { title: "Deploy" }),
      block(2, "blank_title", { idAsWritten: "blank-title", title: " " }),
    )
    const name = stepNamesIn({
      document,
      shown: new Map([[0, { index: 0, title: "Check prod" }]]),
    })
    expect(["filled", "written", "blank_title", "gone"].map(name)).toEqual([
      "Check prod",
      "Deploy",
      "blank-title",
      "gone",
    ])
  })

  it("is the step's for a form written in it, and its own for a form apart", () => {
    const document = documentOf(
      block(0, "create", { title: "Create the account" }),
      form(1, "nested", { nestedIn: 0, step: false, title: "Region" }),
      form(2, "apart", { title: "Region" }),
    )
    const name = stepNamesIn({ document })
    expect([name("nested"), name("apart")]).toEqual(["Create the account", "Region"])
    expect(sameStep(document.blocks, "nested", "create")).toBe(true)
    expect(sameStep(document.blocks, "apart", "create")).toBe(false)
    expect(sameStep(document.blocks, "gone", "gone")).toBe(false)
  })

  it("marks an invisible character, and is cut at 80 where it is heard", () => {
    expect(heardName("Check\u200bprod")).toBe("Check[U+200B]prod")
    const heard = heardName("a".repeat(300))
    expect(heard).toBe(`${"a".repeat(79)}…`)
  })
})

describe("a link to a step", () => {
  it("goes on to a new title, in the same element, which keeps the focus", () => {
    const { show } = linkTo(titled("Check the tools"), ON_PAGE)
    const link = screen.getByRole("link", { name: "Check the tools" })
    link.focus()
    act(() => show(new Map([[0, { index: 0, title: "Check the tools of prod" }]])))
    expect(screen.getByRole("link", { name: "Check the tools of prod" })).toBe(link)
    expect(globalThis.document.activeElement).toBe(link)
  })

  it("takes the focus to its step", async () => {
    const frame = globalThis.document.createElement("section")
    frame.id = frameId("check")
    globalThis.document.body.append(frame)
    try {
      linkTo(titled("Verify"), ON_PAGE)
      await userEvent.setup().click(screen.getByRole("link", { name: "Verify" }))
      expect(globalThis.document.activeElement).toBe(frame)
    } finally {
      frame.remove()
    }
  })

  it("is text, with no link and no Tab stop, for a step that isn't on the page", async () => {
    const { container } = linkTo(titled("Verify"), new Set())
    expect(screen.queryByRole("link")).toBeNull()
    expect([container.firstElementChild?.tagName, container.textContent]).toEqual([
      "SPAN",
      "Verify",
    ])
    await userEvent.setup().tab()
    expect(globalThis.document.activeElement).toBe(globalThis.document.body)
  })

  it("shows an invisible character of the name as a mark", () => {
    const { container } = linkTo(titled("Check\u200bprod"), ON_PAGE)
    expect(container.querySelector("a mark")?.getAttribute("data-code-point")).toBe("8203")
  })
})
