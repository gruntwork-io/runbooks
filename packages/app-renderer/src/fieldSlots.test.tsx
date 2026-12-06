import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { Effect, Schema } from "effect"
import { useEffect } from "react"
import { FieldView } from "@runbooks/core/protocol"
import { installDom } from "./testDom.ts"

// What a block's view draws in its own form: under a field of it, and in that
// field's empty box, through the slot the frame gives the view. The form is
// drawn in a jsdom page (testDom.ts).
const uninstall = installDom()
afterAll(uninstall)
const { cleanup, render, screen } = await import("@testing-library/react")
const { FieldSlot, FieldSlots } = await import("./fieldSlots.tsx")
const { FormView } = await import("./formView.tsx")
afterEach(cleanup)

const urlField = Schema.decodeUnknownSync(FieldView)({
  name: "gitUrl",
  type: "string",
  description: { type: "root", children: [] },
  required: true,
  sensitive: false,
  validations: [],
  reviewed: false,
  linkedDefault: false,
  unresolved: [],
  placeholder: "https://github.com/org/repo.git",
})
const otherField = Schema.decodeUnknownSync(FieldView)({
  name: "ref",
  type: "string",
  description: { type: "root", children: [] },
  required: false,
  sensitive: false,
  validations: [],
  reviewed: false,
  linkedDefault: false,
  unresolved: [],
})

const form = (
  <FormView
    shownErrors={{ _tag: "All" }}
    onLeave={() => {}}
    fields={[urlField, otherField]}
    sections={[]}
    sequence={undefined}
    enter={() => Effect.succeed(undefined)}
    pick={() => Effect.succeed({ _tag: "Cancelled" })}
    runbook="/work/runbook.mdx"
    session="s-1"
    onPage={new Set()}
  />
)

const placeholderOf = (label: string) =>
  screen.getByRole("textbox", { name: new RegExp(label) }).getAttribute("placeholder")

describe("a view's slot in its block's form", () => {
  it("draws what the view gives under the field it names, inside that field and no other, and keeps it the view's own", () => {
    render(
      <FieldSlots>
        <FieldSlot field="gitUrl" node={<button type="button">Browse repositories</button>} />
        {form}
      </FieldSlots>,
    )
    const under = screen.getByRole("button", { name: "Browse repositories" })
    expect(under.closest('[data-testid="field-gitUrl"]')).not.toBeNull()
    expect(under.closest('[data-testid="field-ref"]')).toBeNull()
  })

  it("draws the view's placeholder in the field's empty box while the view is drawn, and the field's own after", () => {
    const view = (placeholder: string | undefined) => (
      <FieldSlots>
        {placeholder === undefined ? null : <FieldSlot field="gitUrl" placeholder={placeholder} />}
        {form}
      </FieldSlots>
    )
    const { rerender } = render(view("https://gitlab.acme.dev/group/project.git"))
    expect(placeholderOf("Git URL")).toBe("https://gitlab.acme.dev/group/project.git")
    rerender(view(undefined))
    expect(placeholderOf("Git URL")).toBe("https://github.com/org/repo.git")
  })

  it("stops drawing the view's node when its field leaves the form, and draws it again where the field comes back", () => {
    const events: Array<string> = []
    const Probe = () => {
      useEffect(() => {
        events.push("drawn")
        return () => void events.push("gone")
      }, [])
      return <p>probe</p>
    }
    const view = (withForm: boolean) => (
      <FieldSlots>
        <FieldSlot field="gitUrl" node={<Probe />} />
        {withForm ? form : null}
      </FieldSlots>
    )
    const { rerender } = render(view(true))
    expect(events).toEqual(["drawn"])
    rerender(view(false))
    expect(events).toEqual(["drawn", "gone"])
    rerender(view(true))
    expect(events).toEqual(["drawn", "gone", "drawn"])
    expect(screen.getByText("probe").closest('[data-testid="field-gitUrl"]')).not.toBeNull()
  })

  it("draws nothing for a field the form doesn't have, nor without the frame's provider", () => {
    render(
      <FieldSlots>
        <FieldSlot field="nobody" node={<p>lost</p>} />
        {form}
      </FieldSlots>,
    )
    expect(screen.queryByText("lost")).toBeNull()
    cleanup()
    render(
      <>
        <FieldSlot field="gitUrl" node={<p>lost</p>} placeholder="x" />
        {form}
      </>,
    )
    expect(screen.queryByText("lost")).toBeNull()
    expect(placeholderOf("Git URL")).toBe("https://github.com/org/repo.git")
  })
})
