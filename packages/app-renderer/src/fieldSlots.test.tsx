import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { Effect, Schema } from "effect"
import { useEffect } from "react"
import { FieldView } from "@runbooks/core/protocol"
import { installDom } from "./testDom.ts"

// What a block's view draws in its own form: under a field of it, and in that
// field's empty box, through the slot the frame gives the view. The form is
// drawn in a jsdom page (testDom.ts).
const uninstall = installDom()
afterAll(uninstall)
const { cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { FieldSlot, FieldSlots, SectionSlot, useOptions } = await import("./fieldSlots.tsx")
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
    preview={() => Effect.succeed({ _tag: "Failed", said: "Couldn't preview: No engine answers." })}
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

/** Shows the options a view's slot set for `field`: "none" for no entry, else the list as JSON. */
const OptionsProbe = ({ field }: { readonly field: string }) => {
  const options = useOptions(field)
  return (
    <p data-testid={`options-${field}`}>
      {options === undefined ? "none" : JSON.stringify(options)}
    </p>
  )
}
const optionsOf = (field: string) => screen.getByTestId(`options-${field}`).textContent

describe("a view's slot options for a field", () => {
  const view = (options: ReadonlyArray<string> | undefined) => (
    <FieldSlots>
      {options === undefined ? null : <FieldSlot field="labels" options={options} />}
      <OptionsProbe field="labels" />
      <OptionsProbe field="other" />
    </FieldSlots>
  )

  it("holds the list the view gave for the field it names while the slot is drawn, and none for any other field, or after", () => {
    const { rerender } = render(view(undefined))
    expect(optionsOf("labels")).toBe("none")
    rerender(view(["bug", "docs"]))
    expect(optionsOf("labels")).toBe('["bug","docs"]')
    expect(optionsOf("other")).toBe("none")
    rerender(view(undefined))
    expect(optionsOf("labels")).toBe("none")
  })

  it("keeps an empty list as an empty list, which is not none", () => {
    render(view([]))
    expect(optionsOf("labels")).toBe("[]")
  })

  it("keeps the list when the view draws again with a new list of the same names, and takes the new one when it changes", () => {
    const { rerender } = render(view(["bug"]))
    rerender(view(["bug"]))
    expect(optionsOf("labels")).toBe('["bug"]')
    rerender(view(["bug", "docs"]))
    expect(optionsOf("labels")).toBe('["bug","docs"]')
  })

  it("keeps the names as given: a name given twice stays twice, a name holding a control character stays, and the order is the view's", () => {
    // Out of alphabetical order, with two of its names given twice, and one holding a bell (U+0007).
    const given = [
      "zeta",
      "bug",
      "zeta",
      `needs${String.fromCodePoint(0x07)}review`,
      "docs",
      "alpha",
      "bug",
    ]
    render(view(given))
    expect(optionsOf("labels")).toBe(JSON.stringify(given))
  })

  it("holds none without the frame's provider", () => {
    render(
      <>
        <FieldSlot field="labels" options={["bug"]} />
        <OptionsProbe field="labels" />
      </>,
    )
    expect(optionsOf("labels")).toBe("none")
  })
})

const textField = (name: string, rest: Record<string, unknown> = {}) =>
  Schema.decodeUnknownSync(FieldView)({
    name,
    type: "string",
    description: { type: "root", children: [] },
    required: false,
    sensitive: false,
    validations: [],
    reviewed: false,
    linkedDefault: false,
    unresolved: [],
    ...rest,
  })

/** A form with a folded section, as a pull request's: a field in none, then two in "Commit". */
const sectioned = (fields: ReadonlyArray<FieldView>) => (
  <FormView
    shownErrors={{ _tag: "All" }}
    onLeave={() => {}}
    fields={fields}
    sections={[{ name: "Commit", collapsed: true }]}
    sequence={undefined}
    enter={() => Effect.succeed(undefined)}
    pick={() => Effect.succeed({ _tag: "Cancelled" })}
    preview={() => Effect.succeed({ _tag: "Failed", said: "Couldn't preview: No engine answers." })}
    runbook="/work/runbook.mdx"
    session="s-1"
    onPage={new Set()}
  />
)
const COMMIT_FIELDS = [
  textField("Title"),
  textField("Branch", { section: "Commit" }),
  textField("Message", { section: "Commit" }),
]
const toggle = () => screen.getByRole("button", { name: "Commit" })

describe("a view's slot after a section of its block's form", () => {
  /** The section's own block, which holds its heading and, while it is open, its fields. */
  const sectionBlock = () => document.querySelector(".form-section")

  it("draws what the view gives after the section, outside its fold, while the section is folded and while it is open", () => {
    render(
      <FieldSlots>
        <SectionSlot section="Commit" node={<p>files to commit</p>} />
        {sectioned(COMMIT_FIELDS)}
      </FieldSlots>,
    )
    const node = () => screen.getByText("files to commit")
    const placedAfterSection = () => {
      expect(node().closest(".form-section")).toBeNull()
      expect(node().closest("[data-section-slot]")?.previousElementSibling).toBe(sectionBlock())
    }
    // Folded: the section draws none of its fields, and the view's node shows.
    expect(screen.queryByRole("textbox", { name: /Branch/ })).toBeNull()
    placedAfterSection()
    fireEvent.click(toggle())
    expect(screen.getByRole("textbox", { name: /Branch/ })).not.toBeNull()
    placedAfterSection()
    fireEvent.click(toggle())
    expect(screen.queryByRole("textbox", { name: /Branch/ })).toBeNull()
    placedAfterSection()
  })

  it("keeps a section's slot and a field's of the same name apart", () => {
    render(
      <FieldSlots>
        <SectionSlot section="Commit" node={<p>after the section</p>} />
        <FieldSlot field="Commit" node={<p>under the field</p>} />
        {sectioned([textField("Commit"), textField("Branch", { section: "Commit" })])}
      </FieldSlots>,
    )
    expect(
      screen.getByText("under the field").closest('[data-testid="field-Commit"]'),
    ).not.toBeNull()
    expect(screen.getByText("after the section").closest('[data-testid="field-Commit"]')).toBeNull()
    expect(screen.getByText("after the section").closest("[data-section-slot]")).not.toBeNull()
    expect(screen.getByText("under the field").closest("[data-section-slot]")).toBeNull()
  })

  it("stops drawing the view's node when its section leaves the form, and draws it again where the section comes back", () => {
    const view = (withSection: boolean) => (
      <FieldSlots>
        <SectionSlot section="Commit" node={<p>files to commit</p>} />
        {sectioned(withSection ? COMMIT_FIELDS : [textField("Title")])}
      </FieldSlots>
    )
    const { rerender } = render(view(true))
    expect(screen.queryByText("files to commit")).not.toBeNull()
    rerender(view(false))
    expect(screen.queryByText("files to commit")).toBeNull()
    rerender(view(true))
    expect(screen.queryByText("files to commit")).not.toBeNull()
  })

  it("takes no room in the form's grid until the view draws in it: its mount is `display: contents`", () => {
    render(<FieldSlots>{sectioned(COMMIT_FIELDS)}</FieldSlots>)
    expect(document.querySelector("[data-section-slot]")?.className).toBe("form-section-slot")
    const rule = /\.form-section-slot \{\s*@apply ([^;]+);/.exec(
      readFileSync(new URL("./app.css", import.meta.url), "utf8"),
    )?.[1]
    expect(rule).toBe("contents")
  })

  it("draws nothing for a section the form doesn't have, for a block with no form, nor without the frame's provider", () => {
    render(
      <FieldSlots>
        <SectionSlot section="Nobody" node={<p>lost</p>} />
        {sectioned(COMMIT_FIELDS)}
      </FieldSlots>,
    )
    expect(screen.queryByText("lost")).toBeNull()
    cleanup()
    // A block with no form has no mounts at all.
    render(
      <FieldSlots>
        <SectionSlot section="Commit" node={<p>lost</p>} />
      </FieldSlots>,
    )
    expect(screen.queryByText("lost")).toBeNull()
    cleanup()
    render(
      <>
        <SectionSlot section="Commit" node={<p>lost</p>} />
        {sectioned(COMMIT_FIELDS)}
      </>,
    )
    expect(screen.queryByText("lost")).toBeNull()
  })
})
