import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { Effect, Schema } from "effect"
import { useEffect } from "react"
import { FieldView } from "@runbooks/core/protocol"
import { installDom } from "./testDom.ts"
import { secondClickArrives } from "./test-utils/secondClick.ts"

const uninstall = installDom()
afterAll(uninstall)
const { cleanup, fireEvent, render, screen } = await import("@testing-library/react")
const { userEvent } = await import("@testing-library/user-event")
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
    session="00000000-0000-7000-8000-000000000001"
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
    session="00000000-0000-7000-8000-000000000001"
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
  const sectionBlock = () => screen.getByTestId("form-section")

  it("draws what the view gives after the section, outside its fold, while the section is folded and while it is open", () => {
    render(
      <FieldSlots>
        <SectionSlot section="Commit" node={<p>files to commit</p>} />
        {sectioned(COMMIT_FIELDS)}
      </FieldSlots>,
    )
    const node = () => screen.getByText("files to commit")
    const placedAfterSection = () => {
      expect(node().closest('[data-testid="form-section"]')).toBeNull()
      expect(node().closest("[data-section-slot]")?.previousElementSibling).toBe(sectionBlock())
    }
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

const listField = (name: string, value: ReadonlyArray<string>) =>
  Schema.decodeUnknownSync(FieldView)({
    name,
    type: "list",
    description: { type: "root", children: [] },
    required: false,
    sensitive: false,
    validations: [],
    reviewed: false,
    linkedDefault: false,
    unresolved: [],
    value: { _tag: "Shown", value },
  })

describe("a view's slot options for a list field in its block's form", () => {
  const sent: Array<Readonly<Record<string, unknown>>> = []
  const drawnWith = (
    slot: {
      readonly options?: ReadonlyArray<string>
      readonly placeholder?: string
      readonly node?: React.ReactNode
    },
    chosen: ReadonlyArray<string> = [],
  ) => (
    <FieldSlots>
      <FieldSlot field="labels" {...slot} />
      <FormView
        shownErrors={{ _tag: "All" }}
        onLeave={() => {}}
        fields={[textField("Title"), listField("labels", chosen)]}
        sections={[]}
        sequence={undefined}
        enter={(values) =>
          Effect.suspend(() => {
            sent.push(values)
            return Effect.never
          })
        }
        pick={() => Effect.succeed({ _tag: "Cancelled" })}
        preview={() =>
          Effect.succeed({ _tag: "Failed", said: "Couldn't preview: No engine answers." })
        }
        runbook="/work/runbook.mdx"
        session="00000000-0000-7000-8000-000000000001"
        onPage={new Set()}
      />
    </FieldSlots>
  )
  const entries = () =>
    [...screen.getByTestId("field-labels").querySelectorAll("li")].map((li) => li.textContent)

  it("draws a list the view gave no names for as the box to type in, with the view's words in its empty box while it gives some", () => {
    const { rerender } = render(drawnWith({}))
    expect(screen.getByPlaceholderText("Type an entry and press Enter...")).not.toBeNull()
    rerender(drawnWith({ placeholder: "Loading labels..." }))
    expect(screen.getByPlaceholderText("Loading labels...")).not.toBeNull()
    fireEvent.change(screen.getByPlaceholderText("Loading labels..."), { target: { value: "ops" } })
    fireEvent.click(screen.getByRole("button", { name: "Add" }))
    expect(entries()).toEqual(["ops"])
  })

  it("draws the names the view gave as a choice in place of the box, with the view's words on the picker, and chooses from them", async () => {
    const user = userEvent.setup()
    sent.length = 0
    render(drawnWith({ options: ["bug", "docs"], placeholder: "Select labels..." }))
    expect(screen.queryByPlaceholderText("Type an entry and press Enter...")).toBeNull()
    const picker = screen.getByRole("combobox", { name: "Labels" })
    expect(picker.textContent).toBe("Select labels...")
    await user.click(picker)
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "bug",
      "docs",
    ])
    await user.click(screen.getByRole("option", { name: "docs" }))
    expect(sent).toEqual([{ labels: ["docs"] }])
    expect(picker.textContent).toBe("1 selected")
    expect(entries()).toEqual(["docs"])
  })

  it("says Select options... on the picker when the view gave names and no words", () => {
    render(drawnWith({ options: ["bug"] }))
    expect(screen.getByRole("combobox", { name: "Labels" }).textContent).toBe("Select options...")
  })

  it("keeps a chosen name the names don't hold, as a chip that says so and can be removed", () => {
    sent.length = 0
    render(drawnWith({ options: ["bug", "docs"] }, ["infra", "bug"]))
    expect(entries()).toEqual(["infra (not an option)", "bug"])
    fireEvent.click(screen.getByRole("button", { name: "Remove infra" }))
    expect(sent).toEqual([{ labels: ["bug"] }])
  })

  it("draws no label and no control for no names and nothing chosen, and still the view's node in the form", () => {
    render(drawnWith({ options: [], node: <p>No labels yet</p> }))
    expect(screen.queryByTestId("field-labels")).toBeNull()
    expect(screen.queryByText("Labels")).toBeNull()
    expect(screen.queryByRole("combobox")).toBeNull()
    expect(screen.queryByPlaceholderText("Type an entry and press Enter...")).toBeNull()
    expect(screen.getByText("No labels yet").closest("[data-field-slot]")).not.toBeNull()
    expect(screen.getByRole("textbox", { name: /Title/ })).not.toBeNull()
  })

  it("takes no row of the form's grid for the field it leaves out, until the view draws a node there", () => {
    render(drawnWith({ options: [] }))
    expect(document.querySelector("[data-field-slot='labels']")?.className).toBe(
      "form-section-slot",
    )
  })

  it("draws the field again with a name chosen, and as names come, so a prefilled label is never sent unseen", () => {
    render(drawnWith({ options: [] }, ["infra"]))
    expect(screen.getByRole("combobox", { name: "Labels" })).not.toBeNull()
    expect(entries()).toEqual(["infra (not an option)"])
    cleanup()
    const later = render(drawnWith({ options: [] }))
    expect(screen.queryByRole("combobox")).toBeNull()
    later.rerender(drawnWith({ options: ["bug"] }))
    expect(screen.getByRole("combobox", { name: "Labels" })).not.toBeNull()
  })

  it("stores the name as the repository gave it when one holding invisible characters is picked, never the marked text its item carries", async () => {
    const user = userEvent.setup()
    sent.length = 0
    const hostile = "a\u202Eb\u200Bc"
    render(drawnWith({ options: [hostile, "plain"] }))
    await user.click(screen.getByRole("combobox", { name: "Labels" }))
    // cmdk hands the item's attribute back on select: it is the marked text, and the form stores the given name.
    expect(document.querySelector("[cmdk-item]")?.getAttribute("data-value")).toBe(
      "a[U+202E]b[U+200B]c",
    )
    await user.click(screen.getAllByRole("option")[0] as HTMLElement)
    expect(sent).toEqual([{ labels: [hostile] }])
    await user.click(screen.getAllByRole("option")[1] as HTMLElement)
    expect(sent.at(-1)).toEqual({ labels: [hostile, "plain"] })
  })

  it("draws the names with the characters a reader doesn't see marked, in the options and the chips, and leaves none in the page", async () => {
    const user = userEvent.setup()
    const [rlo, zwsp] = [String.fromCodePoint(0x202e), String.fromCodePoint(0x200b)]
    const hostile = `a${rlo}b${zwsp}c`
    render(drawnWith({ options: [hostile, "plain"] }, [hostile]))
    await user.click(screen.getByRole("combobox", { name: "Labels" }))
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "✓aU+202EbU+200Bc",
      "plain",
    ])
    expect(entries()).toEqual(["aU+202EbU+200Bc"])
    expect(document.documentElement.outerHTML).not.toMatch(new RegExp(`[${rlo}${zwsp}]`, "u"))
  })
})

const partField = (state: unknown) =>
  Schema.decodeUnknownSync(FieldView)({
    name: "bucket",
    type: "string",
    description: { type: "root", children: [] },
    required: false,
    sensitive: false,
    validations: [],
    reviewed: false,
    linkedDefault: true,
    unresolved: [],
    default: "{{ .outputs.mint.name }}",
    value: { _tag: "Shown", value: "{{ .outputs.mint.name }}" },
    parts: [
      {
        value: [
          {
            _tag: "Part",
            key: "outputs.mint.name",
            label: "mint.name",
            written: "{{ .outputs.mint.name }}",
            sensitive: false,
            state,
          },
        ],
      },
    ],
  })

const drawnPart = (state: unknown) => (
  <FormView
    shownErrors={{ _tag: "All" }}
    onLeave={() => {}}
    fields={[partField(state)]}
    sections={[]}
    sequence={undefined}
    enter={() => Effect.succeed(undefined)}
    pick={() => Effect.succeed({ _tag: "Cancelled" })}
    preview={() => Effect.succeed({ _tag: "Failed", said: "" })}
    runbook="/work/runbook.mdx"
    session="00000000-0000-7000-8000-000000000001"
    onPage={new Set()}
  />
)

describe("a part of a linked value that a person typed over", () => {
  it("opens no entry box on the second click of a double click on its Reset", async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      drawnPart({ _tag: "Entered", value: { _tag: "Shown", value: "web" } }),
    )
    await user.click(screen.getByRole("button", { name: "Reset mint.name" }))
    rerender(drawnPart({ _tag: "Waiting", block: "mint", key: "name" }))
    const enter = screen.getByRole("button", { name: "Enter a value in place of mint.name" })
    expect(secondClickArrives(enter)).toBe(false)
  })
})
