import { beforeEach, describe, it, expect, vi } from "vitest"
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react"
import type { ComponentProps, ReactNode } from "react"
import { BoilerplateInputsForm } from "../BoilerplateInputsForm"
import type { BoilerplateConfig } from "@/types/boilerplateConfig"
import { BoilerplateValidationType, type BoilerplateVariable } from "@/types/boilerplateVariable"
import { ApiProvider } from "@/contexts/ApiContext"
import type { RunbookContextType } from "@/contexts/RunbookContext"
import { RunbookProgressProbe, RunbookStateStub } from "@/test/test-utils"
import { makeTestApi, type Params } from "@/test/test-api"
import { RunbookProgressProvider } from "@/contexts/RunbookProgressContext"
import { ComponentIdRegistryProvider, useComponentIdRegistry } from "@/contexts/ComponentIdRegistry"
import { ErrorReportingProvider } from "@/contexts/ErrorReportingContext"
import { useErrorReporting } from "@/contexts/useErrorReporting"
import type { ReportedError } from "@/contexts/ErrorReportingContext.types"
import { sensitiveOutput } from "@/lib/outputValues"
import userEvent from "@testing-library/user-event"
import { SessionHistoryContext, type SessionHistory } from "@/contexts/SessionHistoryContext.types"
import { InstructionModeContext } from "@/contexts/InstructionModeContext.types"

const config: BoilerplateConfig = {
  variables: [{ name: "region", type: "string", description: "", default: "us-east-1" }],
}

function renderForm(props: Partial<ComponentProps<typeof BoilerplateInputsForm>> = {}) {
  const onGenerate = vi.fn()
  const element = (overrides: Partial<ComponentProps<typeof BoilerplateInputsForm>> = {}) => (
    <BoilerplateInputsForm
      id="tpl"
      blockType="Template"
      boilerplateConfig={config}
      onGenerate={onGenerate}
      enableAutoRender={false}
      variant="standard"
      {...props}
      {...overrides}
    />
  )
  const utils = render(element())
  const block = () => utils.container.querySelector(".runbook-block") as HTMLElement
  return {
    ...utils,
    onGenerate,
    block,
    rerenderWith: (o: Partial<ComponentProps<typeof BoilerplateInputsForm>>) =>
      utils.rerender(element(o)),
  }
}

// Success is controlled by the parent: clicking Generate only requests a
// render, which may still fail.
describe("BoilerplateInputsForm success state", () => {
  it("stays neutral and keeps the Generate button until the parent reports success", () => {
    const { onGenerate, block, rerenderWith } = renderForm({ hasGeneratedSuccessfully: false })

    fireEvent.click(screen.getByRole("button", { name: "Generate" }))
    expect(onGenerate).toHaveBeenCalledWith({ region: "us-east-1" })
    expect(block().className).not.toContain("bg-success-muted")
    expect(screen.getByRole("button", { name: "Generate" })).toBeInTheDocument()
    expect(screen.queryByText("Up to date")).toBeNull()

    rerenderWith({ hasGeneratedSuccessfully: true })
    expect(block().className).toContain("bg-success-muted")
    expect(screen.getByText("Up to date")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Generate" })).toBeNull()
  })

  it("drops the success styling and reports the failure when a later render fails", () => {
    const { block } = renderForm({ hasGeneratedSuccessfully: true, hasRenderError: true })

    expect(block().className).not.toContain("bg-success-muted")
    expect(screen.queryByText("Up to date")).toBeNull()
    expect(screen.getByText(/Generation failed/)).toBeInTheDocument()
  })
})

// A form with its own Generate or Submit button is a step of the runbook. An
// embedded one is part of the block it's in, which counts for itself.
describe("BoilerplateInputsForm progress", () => {
  function ProgressPage({ children }: { children: ReactNode }) {
    return (
      <RunbookProgressProvider>
        {children}
        <RunbookProgressProbe />
      </RunbookProgressProvider>
    )
  }

  function form(props: Partial<ComponentProps<typeof BoilerplateInputsForm>> = {}) {
    return (
      <BoilerplateInputsForm
        id="tpl"
        blockType="Template"
        boilerplateConfig={config}
        onGenerate={vi.fn()}
        enableAutoRender={false}
        variant="standard"
        {...props}
      />
    )
  }

  it("is a step, done while it shows its success styling", () => {
    const { rerender } = render(form({ hasGeneratedSuccessfully: false }), {
      wrapper: ProgressPage,
    })
    expect(screen.getByTestId("runbook-progress")).toHaveTextContent("0/1")

    rerender(form({ hasGeneratedSuccessfully: true }))
    expect(screen.getByTestId("runbook-progress")).toHaveTextContent("1/1")

    rerender(form({ hasGeneratedSuccessfully: true, hasRenderError: true }))
    expect(screen.getByTestId("runbook-progress")).toHaveTextContent("0/1")
  })

  it.each([
    { name: "an embedded form", props: { variant: "embedded" as const } },
    { name: "a form without its own button", props: { showSubmitButton: false } },
  ])("isn't a step for $name", ({ props }) => {
    render(form({ hasGeneratedSuccessfully: true, ...props }), { wrapper: ProgressPage })
    expect(screen.getByTestId("runbook-progress")).toHaveTextContent("0/0")
  })
})

// A required tuple starts from the elements its controls display, and is only
// "required" while those still read as blank.
describe("BoilerplateInputsForm required tuples", () => {
  const tupleConfig = (schema: Record<string, string>): BoilerplateConfig => ({
    variables: [
      {
        name: "Pair",
        type: "list",
        description: "",
        schema,
        required: true,
        validations: [{ type: BoilerplateValidationType.Required }],
      },
    ],
  })

  it("generates an untouched tuple of bools with the false both selects show", () => {
    const { onGenerate } = renderForm({
      boilerplateConfig: tupleConfig({ "0": "bool", "1": "bool" }),
    })

    fireEvent.click(screen.getByRole("button", { name: "Generate" }))

    expect(screen.queryByText(/is required/)).toBeNull()
    expect(onGenerate).toHaveBeenCalledWith({ Pair: [false, false] })
  })

  it("reports a tuple whose string element is blank as required, next to a bool showing false", () => {
    const { onGenerate } = renderForm({
      boilerplateConfig: tupleConfig({ "0": "string", "1": "bool" }),
    })

    fireEvent.click(screen.getByRole("button", { name: "Generate" }))

    expect(screen.getAllByText(/is required/).length).toBeGreaterThan(0)
    expect(onGenerate).not.toHaveBeenCalled()
  })
})

describe("BoilerplateInputsForm length and regex rules", () => {
  const rulesConfig: BoilerplateConfig = {
    variables: [
      {
        name: "StorageAccount",
        type: "string",
        description: "",
        default: "",
        validations: [
          { type: BoilerplateValidationType.Length, args: [3, 24] },
          { type: BoilerplateValidationType.Regex, args: ["^[a-z0-9]+$"] },
        ],
      },
    ],
  }

  it("shows the rule a value breaks on the field, and doesn't generate until it's fixed", () => {
    const { onGenerate } = renderForm({ boilerplateConfig: rulesConfig })
    const field = screen.getByLabelText("Storage Account")

    fireEvent.change(field, { target: { value: "ab" } })
    fireEvent.blur(field)
    expect(screen.getByText("Must be 3 to 24 characters long")).toBeInTheDocument()

    fireEvent.change(field, { target: { value: "My-Account" } })
    expect(screen.queryByText("Must be 3 to 24 characters long")).toBeNull()
    expect(screen.getByText("Must match ^[a-z0-9]+$")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Generate" }))
    expect(onGenerate).not.toHaveBeenCalled()
    expect(screen.getByText(/There is/)).toHaveTextContent("There is 1 validation error above")

    fireEvent.change(field, { target: { value: "myaccount01" } })
    expect(screen.queryByText("Must match ^[a-z0-9]+$")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Generate" }))
    expect(onGenerate).toHaveBeenCalledWith({ StorageAccount: "myaccount01" })
  })

  it("shows a rule's own message in place of the default", () => {
    renderForm({
      boilerplateConfig: {
        variables: [
          {
            ...rulesConfig.variables[0]!,
            validations: [
              {
                type: BoilerplateValidationType.Regex,
                args: ["^[a-z0-9]+$"],
                message: "Lowercase letters and digits only",
              },
            ],
          },
        ],
      },
    })
    const field = screen.getByLabelText("Storage Account")
    fireEvent.change(field, { target: { value: "My-Account" } })
    fireEvent.blur(field)
    expect(screen.getByText("Lowercase letters and digits only")).toBeInTheDocument()
  })
})

// Defaults that reference other variables are shown as linked tokens, but the
// raw expressions are what the form sends: main resolves them when rendering,
// so an untouched form renders exactly as it did when they were shown as text.
describe("BoilerplateInputsForm template-valued defaults", () => {
  const linkedConfig: BoilerplateConfig = {
    variables: [
      { name: "Base", type: "string", description: "", default: "app" },
      { name: "BucketName", type: "string", description: "", default: "{{ .Base }}-state" },
      {
        name: "Repos",
        type: "list",
        description: "",
        default: ["github.com/acme/catalog", "{{ .Base }}/modules"],
      },
      { name: "Tags", type: "map", description: "", default: { "{{ .Base }}:Team": "DevOps" } },
    ],
  }

  it("sends the untouched expressions unchanged without ever showing {{ }} syntax", () => {
    const { container, onGenerate } = renderForm({ boilerplateConfig: linkedConfig })

    expect(container.textContent).not.toContain("{{")
    for (const input of Array.from(container.querySelectorAll("input, select"))) {
      expect((input as HTMLInputElement).value).not.toContain("{{")
    }
    // The field's label still points at it, and its chip shows the value of Base
    expect(screen.getByLabelText("Bucket Name")).toHaveTextContent("app-state")

    fireEvent.click(screen.getByRole("button", { name: "Generate" }))
    expect(onGenerate).toHaveBeenCalledWith({
      Base: "app",
      BucketName: "{{ .Base }}-state",
      Repos: ["github.com/acme/catalog", "{{ .Base }}/modules"],
      Tags: { "{{ .Base }}:Team": "DevOps" },
    })
  })

  it("sends an empty value once the link is cleared", () => {
    const { onGenerate } = renderForm({ boilerplateConfig: linkedConfig })

    fireEvent.click(screen.getByRole("button", { name: "Clear linked value" }))
    expect((screen.getByLabelText("Bucket Name") as HTMLInputElement).value).toBe("")

    fireEvent.click(screen.getByRole("button", { name: "Generate" }))
    expect(onGenerate).toHaveBeenCalledWith(expect.objectContaining({ BucketName: "" }))
  })
})

// The session's history: what a block saved, and what it records
let saved: Record<string, unknown> = {}
const record = vi.fn()
const history: SessionHistory = {
  saved: (blockId, kind) => saved[`${blockId}/${kind}`],
  savedOfKind: () => [],
  record,
  finish: () => {},
}

// Each chip of a linked value takes a value in its place, which the form sends
// in the expression's place, and can be reset. The values entered are kept in
// the session's history.
describe("BoilerplateInputsForm values entered in place of chips", () => {
  const linkedConfig: BoilerplateConfig = {
    variables: [
      { name: "Org", type: "string", description: "", default: "acme" },
      { name: "Repo", type: "string", description: "", default: "{{ .Org }}/{{ .Name }}" },
      { name: "Name", type: "string", description: "", default: "infra" },
      {
        name: "Repos",
        type: "list",
        description: "",
        default: ["github.com/{{ .Org }}/catalog", "github.com/{{ .Org }}/modules"],
      },
      {
        name: "Secret",
        type: "string",
        description: "",
        default: "{{ .Org }}-key",
        sensitive: true,
      },
    ],
  }

  function renderEntered() {
    const user = userEvent.setup()
    const onGenerate = vi.fn()
    const utils = render(
      <SessionHistoryContext.Provider value={history}>
        <BoilerplateInputsForm
          id="tpl"
          blockType="Template"
          boilerplateConfig={linkedConfig}
          onGenerate={onGenerate}
          enableAutoRender={false}
          variant="standard"
        />
      </SessionHistoryContext.Provider>,
    )
    const generated = () => {
      fireEvent.click(screen.getByRole("button", { name: "Generate" }))
      return onGenerate.mock.lastCall![0] as Record<string, unknown>
    }
    return { ...utils, user, generated }
  }

  const field = (name: string) => screen.getByTestId(`field-${name}`)
  const chip = (name: string, label: string) =>
    within(field(name)).getByRole("button", { name: new RegExp(`^${label}:`) })

  beforeEach(() => {
    saved = {}
    record.mockClear()
  })

  it("sends the value entered for a chip in its place, keeping the others linked", async () => {
    const { user, generated } = renderEntered()

    await user.click(chip("Repo", "Org"))
    await user.keyboard("globex{Enter}")

    expect(within(field("Repo")).getByLabelText("Value for Org")).toHaveValue("globex")
    expect(field("Repo")).toHaveTextContent("/infra")
    expect(generated()).toMatchObject({ Repo: "globex/{{ .Name }}" })
    expect(record).toHaveBeenLastCalledWith("tpl", "overrides", {
      fields: { Repo: { linked: "{{ .Org }}/{{ .Name }}", entered: { "inputs.Org": "globex" } } },
    })
  })

  it("goes back to the linked value when the chip is reset", async () => {
    const { user, generated } = renderEntered()
    await user.click(chip("Repo", "Org"))
    await user.keyboard("globex{Enter}")

    await user.click(within(field("Repo")).getByRole("button", { name: "Reset Org" }))

    expect(chip("Repo", "Org")).toHaveTextContent("acme")
    expect(generated()).toMatchObject({ Repo: "{{ .Org }}/{{ .Name }}" })
    expect(record).toHaveBeenLastCalledWith("tpl", "overrides", { fields: {} })
  })

  it("sends a value with nothing linked left as plain text", async () => {
    const { user, generated } = renderEntered()

    await user.click(chip("Repo", "Org"))
    await user.keyboard("globex{Enter}")
    await user.click(chip("Repo", "Name"))
    await user.keyboard("live{Enter}")

    expect(generated()).toMatchObject({ Repo: "globex/live" })
    // Still shown as chips, each of which can be reset
    expect(within(field("Repo")).getByRole("button", { name: "Reset Name" })).toBeInTheDocument()
  })

  it("enters a value in a list entry, and keeps it when another entry is removed", async () => {
    const { user, generated } = renderEntered()

    await user.click(within(field("Repos")).getAllByRole("button", { name: /^Org:/ })[1]!)
    await user.keyboard("globex{Enter}")
    expect(generated()).toMatchObject({
      Repos: ["github.com/globex/catalog", "github.com/globex/modules"],
    })

    await user.click(within(field("Repos")).getAllByTitle("Remove entry")[0]!)
    // An entered value shows in its field, not as text
    expect(within(field("Repos")).getByLabelText("Value for Org")).toHaveValue("globex")
    expect(generated()).toMatchObject({ Repos: ["github.com/globex/modules"] })
  })

  it("drops the values entered for a field once its link is cleared", async () => {
    const { user, generated } = renderEntered()
    await user.click(chip("Repo", "Org"))
    await user.keyboard("globex{Enter}")

    await user.click(within(field("Repo")).getByRole("button", { name: "Clear linked value" }))

    expect(generated()).toMatchObject({ Repo: "" })
    expect(record).toHaveBeenLastCalledWith("tpl", "overrides", { fields: {} })
  })

  it("takes a sensitive field's value as a whole, without showing it", async () => {
    const { user, generated, container } = renderEntered()

    await user.click(chip("Secret", "Based on Org"))
    await user.keyboard("hunter2{Enter}")

    expect(generated()).toMatchObject({ Secret: "hunter2" })
    expect(within(field("Secret")).getByLabelText("Value for Based on Org")).toHaveValue("")
    expect(container.innerHTML).not.toContain("hunter2")
  })

  it("starts from the values the session's history has entered", () => {
    saved["tpl/overrides"] = {
      fields: { Repo: { linked: "{{ .Org }}/{{ .Name }}", entered: { "inputs.Org": "globex" } } },
    }
    // The form's values come from the history too: the form starts from them
    render(
      <SessionHistoryContext.Provider value={history}>
        <BoilerplateInputsForm
          id="tpl"
          blockType="Template"
          boilerplateConfig={linkedConfig}
          initialData={{ Repo: "globex/{{ .Name }}" }}
          enableAutoRender={false}
          variant="standard"
        />
      </SessionHistoryContext.Provider>,
    )

    expect(within(field("Repo")).getByLabelText("Value for Org")).toHaveValue("globex")
    expect(within(field("Repo")).getByRole("button", { name: "Reset Org" })).toBeInTheDocument()
  })

  it("leaves the entered values behind when the field's value is no longer the one they make", () => {
    saved["tpl/overrides"] = {
      fields: { Repo: { linked: "{{ .Org }}/{{ .Name }}", entered: { "inputs.Org": "globex" } } },
    }
    renderEntered()

    expect(field("Repo")).toHaveTextContent("acme/infra")
    expect(within(field("Repo")).queryByRole("button", { name: "Reset Org" })).toBeNull()
  })

  it("puts a field's linked default back, without the values entered for its chips", async () => {
    const { user, generated } = renderEntered()
    await user.click(chip("Repo", "Org"))
    await user.keyboard("globex{Enter}")

    await user.click(screen.getByRole("button", { name: "Reset Repo to its default" }))

    expect(chip("Repo", "Org")).toHaveTextContent("acme")
    expect(generated()).toMatchObject({ Repo: "{{ .Org }}/{{ .Name }}" })
    expect(record).toHaveBeenLastCalledWith("tpl", "overrides", { fields: {} })
    expect(screen.queryByRole("button", { name: "Reset Repo to its default" })).toBeNull()
  })

  it("puts a linked default back as chips once the link was cleared for a value of the user's own", async () => {
    const { user, generated } = renderEntered()
    await user.click(within(field("Repo")).getByRole("button", { name: "Clear linked value" }))
    await user.keyboard("mine")

    await user.click(screen.getByRole("button", { name: "Reset Repo to its default" }))

    expect(chip("Repo", "Name")).toHaveTextContent("infra")
    expect(generated()).toMatchObject({ Repo: "{{ .Org }}/{{ .Name }}" })
  })
})

// Each field the user can change offers to put the runbook's value back once
// it no longer has it.
describe("BoilerplateInputsForm reset to default", () => {
  const plainConfig: BoilerplateConfig = {
    variables: [
      { name: "Region", type: "string", description: "", default: "us-east-1" },
      { name: "Count", type: "int", description: "", default: 3 },
      { name: "Enabled", type: "bool", description: "", default: true },
      { name: "Zones", type: "list", description: "", default: ["a"] },
      { name: "Note", type: "string", description: "" },
    ],
  }
  const resetButton = (label: string) =>
    screen.queryByRole("button", { name: `Reset ${label} to its default` })

  it("offers no reset while every field has its default", () => {
    renderForm({ boilerplateConfig: plainConfig })

    expect(screen.queryByRole("button", { name: /to its default$/ })).toBeNull()
  })

  it("puts back the default of each kind of field once it's changed", async () => {
    const user = userEvent.setup()
    const { onGenerate } = renderForm({ boilerplateConfig: plainConfig })

    await user.clear(screen.getByLabelText("Region"))
    await user.type(screen.getByLabelText("Region"), "eu-west-1")
    await user.clear(screen.getByLabelText("Count"))
    await user.type(screen.getByLabelText("Count"), "5")
    await user.click(screen.getByLabelText("Enabled"))
    await user.click(within(screen.getByTestId("field-Zones")).getByTitle("Remove entry"))
    // Emptied again, a field without a default has it
    await user.type(screen.getByLabelText("Note"), "x{Backspace}")
    expect(resetButton("Note")).toBeNull()
    await user.type(screen.getByLabelText("Note"), "hi")

    for (const label of ["Region", "Count", "Enabled", "Zones", "Note"]) {
      await user.click(resetButton(label)!)
      expect(resetButton(label)).toBeNull()
    }

    expect(screen.getByLabelText("Region")).toHaveValue("us-east-1")
    fireEvent.click(screen.getByRole("button", { name: "Generate" }))
    expect(onGenerate).toHaveBeenCalledWith({
      Region: "us-east-1",
      Count: 3,
      Enabled: true,
      Zones: ["a"],
      Note: undefined,
    })
  })

  it("offers it for a field that starts from another value, such as one a session saved", () => {
    renderForm({ boilerplateConfig: plainConfig, initialData: { Region: "eu-west-1" } })

    fireEvent.click(resetButton("Region")!)

    expect(screen.getByLabelText("Region")).toHaveValue("us-east-1")
  })

  it("puts back the defaults it is given rather than the config's", () => {
    renderForm({ boilerplateConfig: plainConfig, defaults: { Region: "ap-south-1" } })

    fireEvent.click(resetButton("Region")!)

    expect(screen.getByLabelText("Region")).toHaveValue("ap-south-1")
  })

  it("offers none for a field that can't be changed here", () => {
    renderForm({
      boilerplateConfig: {
        variables: [
          { name: "Region", type: "string", description: "", default: "us-east-1" },
          { name: "Provider", type: "string", description: "", default: "github", locked: true },
        ],
      },
      initialData: { Provider: "gitlab" },
      sharedVarNames: new Set(["Region"]),
      liveVarValues: { Region: "eu-west-1" },
    })

    expect(screen.getByLabelText(/^Region/)).toHaveValue("eu-west-1")
    expect(resetButton("Region")).toBeNull()
    expect(resetButton("Provider")).toBeNull()
  })
})

// A locked field (x-locked) takes its value from the runbook: the form shows it
// but nobody can change it. A hidden one (x-hidden) isn't shown at all.
describe("BoilerplateInputsForm locked and hidden fields", () => {
  const required = [{ type: BoilerplateValidationType.Required }]
  const curatedConfig: BoilerplateConfig = {
    variables: [
      { name: "Region", type: "string", description: "", default: "us-east-1" },
      {
        name: "Provider",
        type: "enum",
        description: "",
        options: ["github", "gitlab"],
        default: "github",
        locked: true,
      },
      { name: "Tags", type: "map", description: "", default: { Team: "DevOps" }, locked: true },
      {
        name: "RepoOwner",
        type: "string",
        description: "",
        default: "acme",
        locked: true,
        hidden: true,
      },
    ],
  }

  it("shows a locked field read-only, without asking for it", () => {
    renderForm({
      boilerplateConfig: {
        variables: [
          { ...curatedConfig.variables[1]!, required: true, validations: required },
          curatedConfig.variables[2]!,
        ],
      },
    })

    const provider = screen.getByTestId("field-Provider")
    expect(provider).toHaveTextContent("(locked)")
    expect(provider).not.toHaveTextContent("*")
    expect(provider.querySelector("select")).toBeDisabled()
    // A list or map says why it can't be changed in its header too
    expect(screen.getByTestId("field-Tags")).toHaveTextContent("1 entry(locked)")
    expect(screen.queryByPlaceholderText("Key")).toBeNull()
  })

  it("sends the runbook's values for locked and hidden fields", () => {
    const { onGenerate } = renderForm({ boilerplateConfig: curatedConfig })

    expect(screen.queryByTestId("field-RepoOwner")).toBeNull()
    expect(screen.queryByText("Repo Owner")).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Generate" }))
    expect(onGenerate).toHaveBeenCalledWith({
      Region: "us-east-1",
      Provider: "github",
      Tags: { Team: "DevOps" },
      RepoOwner: "acme",
    })
  })

  it("shows a hidden field, locked, when it has an error, so the form never fails on something unseen", () => {
    const { onGenerate } = renderForm({
      boilerplateConfig: {
        variables: [
          curatedConfig.variables[0]!,
          {
            name: "RepoOwner",
            type: "string",
            description: "",
            required: true,
            validations: required,
            locked: true,
            hidden: true,
          },
        ],
      },
    })
    expect(screen.queryByTestId("field-RepoOwner")).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Generate" }))

    expect(onGenerate).not.toHaveBeenCalled()
    const owner = screen.getByTestId("field-RepoOwner")
    expect(owner).toHaveTextContent("(locked)")
    expect(owner).toHaveTextContent("Repo Owner is required")
    expect(owner.querySelector("input")).toBeDisabled()
    expect(screen.getByText(/There is/)).toHaveTextContent("There is 1 validation error above")
  })

  it("shows a field the block imports as inherited, even when the template locks it", () => {
    renderForm({
      boilerplateConfig: curatedConfig,
      sharedVarNames: new Set(["Provider"]),
      liveVarValues: { Provider: "gitlab" },
    })

    expect(screen.getByTestId("field-Provider")).toHaveTextContent("(inherited)")
    expect(screen.getByTestId("field-Provider")).not.toHaveTextContent("(locked)")
  })
})

// x-sections can fold a section (collapsed: true): it starts closed, with its
// fields' values still in the form.
describe("BoilerplateInputsForm collapsed sections", () => {
  const sectionedConfig = (owner: Partial<BoilerplateVariable> = {}): BoilerplateConfig => ({
    variables: [
      { name: "Name", type: "string", description: "", default: "app" },
      { name: "Memory", type: "string", description: "", default: "128", sectionName: "Advanced" },
      {
        name: "Owner",
        type: "string",
        description: "",
        default: "ops",
        sectionName: "Advanced",
        ...owner,
      },
      {
        name: "Secret",
        type: "string",
        description: "",
        default: "x",
        sectionName: "Internal",
        locked: true,
        hidden: true,
      },
    ],
    sections: [
      { name: "", variables: ["Name"] },
      { name: "Advanced", variables: ["Memory", "Owner"], collapsed: true },
      { name: "Internal", variables: ["Secret"] },
    ],
  })
  const toggle = () => screen.getByRole("button", { name: "Advanced" })

  it("starts folded and opens and closes from its heading, keeping its values", () => {
    const { onGenerate } = renderForm({ boilerplateConfig: sectionedConfig() })

    expect(toggle()).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByTestId("field-Memory")).toBeNull()

    fireEvent.click(toggle())
    expect(toggle()).toHaveAttribute("aria-expanded", "true")
    fireEvent.change(screen.getByLabelText("Memory"), { target: { value: "256" } })

    fireEvent.click(toggle())
    expect(screen.queryByTestId("field-Memory")).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Generate" }))
    expect(onGenerate).toHaveBeenCalledWith({
      Name: "app",
      Memory: "256",
      Owner: "ops",
      Secret: "x",
    })
  })

  it("opens to show an error in it, and stays open once it's fixed", () => {
    renderForm({
      boilerplateConfig: sectionedConfig({
        default: undefined,
        required: true,
        validations: [{ type: BoilerplateValidationType.Required }],
      }),
    })

    fireEvent.click(screen.getByRole("button", { name: "Generate" }))
    expect(toggle()).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByTestId("field-Owner")).toHaveTextContent("Owner is required")

    fireEvent.change(screen.getByLabelText(/^Owner/), { target: { value: "platform" } })
    expect(screen.queryByText("Owner is required")).toBeNull()
    expect(toggle()).toHaveAttribute("aria-expanded", "true")
  })

  it("leaves out a section whose fields are all hidden", () => {
    renderForm({ boilerplateConfig: sectionedConfig() })

    expect(screen.queryByText("Internal")).toBeNull()
  })
})

// The form asks main what each linked value comes to (boilerplate:resolve-inputs)
// and shows that in place of the tokens. Main resolves the way a render does;
// this stand-in substitutes `{{ .Name }}` and `{{ .outputs.block.name }}`, and
// leaves a value whose reference is missing as it was, as main does.
describe("BoilerplateInputsForm resolved linked values", () => {
  function fakeResolve({
    inputs,
    outputs = {},
  }: Params<"boilerplate:resolve-inputs">): Record<string, unknown> {
    const resolveString = (text: string): string => {
      let missing = false
      const out = text.replace(/\{\{\s*\.([\w.]+)\s*\}\}/g, (_m, path: string) => {
        const [first, block, name] = path.split(".")
        const found =
          first === "outputs" ? outputs[block!]?.[name!] : (inputs[first!] as string | undefined)
        if (typeof found !== "string" || found.includes("{{")) missing = true
        return String(found)
      })
      return missing ? text : out
    }
    const resolveValue = (value: unknown): unknown => {
      if (typeof value === "string") return resolveString(value)
      if (Array.isArray(value)) return value.map(resolveValue)
      if (value && typeof value === "object") {
        return Object.fromEntries(
          Object.entries(value).map(([k, v]) => [resolveString(k), resolveValue(v)]),
        )
      }
      return value
    }
    return Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, resolveValue(v)]))
  }

  function renderWithResolver(
    boilerplateConfig: BoilerplateConfig,
    {
      blockOutputs = {},
      blockInputs = {},
      importedValues = {},
    }: {
      blockOutputs?: RunbookContextType["blockOutputs"]
      blockInputs?: RunbookContextType["blockInputs"]
      importedValues?: Record<string, unknown>
    } = {},
  ) {
    const testApi = makeTestApi({
      "boilerplate:resolve-inputs": (request) => ({ inputs: fakeResolve(request) }),
    })
    const utils = render(
      <ApiProvider api={testApi.api}>
        <RunbookStateStub blockOutputs={blockOutputs} blockInputs={blockInputs}>
          <BoilerplateInputsForm
            id="tpl"
            blockType="Template"
            boilerplateConfig={boilerplateConfig}
            enableAutoRender={false}
            variant="standard"
            importedValues={importedValues}
          />
        </RunbookStateStub>
      </ApiProvider>,
    )
    const requests = () => testApi.callsTo("boilerplate:resolve-inputs")
    return { ...utils, invoke: testApi.invoke, requests }
  }

  const linkedConfig: BoilerplateConfig = {
    variables: [
      { name: "ProjectName", type: "string", description: "", default: "acme" },
      {
        name: "BucketName",
        type: "string",
        description: "",
        default: "{{ .ProjectName }}-state",
      },
      {
        name: "Repos",
        type: "list",
        description: "",
        default: ["github.com/acme/catalog", "github.com/{{ .ProjectName }}/modules"],
      },
      {
        name: "Tags",
        type: "map",
        description: "",
        default: { "{{ .ProjectName }}:Team": "DevOps" },
      },
    ],
  }

  it("shows what each linked value comes to", async () => {
    const { container } = renderWithResolver(linkedConfig)

    // The field's label names the box; its chips show the values they link to
    await waitFor(() =>
      expect(screen.getByLabelText("Bucket Name")).toHaveTextContent("acme-state"),
    )
    expect(screen.getByTestId("field-Repos")).toHaveTextContent("github.com/acme/modules")
    expect(screen.getByTestId("field-Tags")).toHaveTextContent("acme:Team")
    // Only the field's own label: no token names it
    expect(screen.getAllByText("Project Name")).toHaveLength(1)
    expect(container.textContent).not.toContain("{{")
  })

  it("follows a change to the value it is linked to", async () => {
    renderWithResolver(linkedConfig)
    await waitFor(() =>
      expect(screen.getByLabelText("Bucket Name")).toHaveTextContent("acme-state"),
    )

    fireEvent.change(screen.getByLabelText("Project Name"), { target: { value: "globex" } })

    expect(screen.getByLabelText("Bucket Name")).toHaveTextContent("globex-state")
    expect(screen.getByTestId("field-Repos")).toHaveTextContent("github.com/globex/modules")
  })

  it("never sends a sensitive value, so what is built from one keeps its tokens", async () => {
    const { requests } = renderWithResolver({
      variables: [
        { name: "DbHost", type: "string", description: "", default: "db.internal" },
        {
          name: "DbPassword",
          type: "string",
          description: "",
          default: "hunter2",
          sensitive: true,
        },
        {
          name: "DbUrl",
          type: "string",
          description: "",
          default: "postgres://app:{{ .DbPassword }}@{{ .DbHost }}",
        },
        {
          name: "Replica",
          type: "string",
          description: "",
          default: "{{ .DbHost }}",
        },
      ],
    })

    await waitFor(() => expect(screen.getByLabelText("Replica")).toHaveTextContent("db.internal"))
    expect(screen.getByLabelText("DB URL")).toHaveTextContent("postgres://app:DB Password")
    expect(screen.getByTestId("field-DbUrl").innerHTML).not.toContain("hunter2")
    for (const request of requests()) {
      expect(request.inputs).not.toHaveProperty("DbPassword")
      expect(JSON.stringify(request)).not.toContain("hunter2")
    }
  })

  it("resolves against block outputs, but never a sensitive one", async () => {
    const { requests } = renderWithResolver(
      {
        variables: [
          {
            name: "AccountId",
            type: "string",
            description: "",
            default: "{{ .outputs.make_account.account_id }}",
          },
          {
            name: "Token",
            type: "string",
            description: "",
            default: "{{ .outputs.make_account.token }}",
          },
        ],
      },
      {
        blockOutputs: {
          make_account: {
            values: { account_id: "123456789012", token: sensitiveOutput("s3cr3t") },
            timestamp: "",
          },
        },
      },
    )

    await waitFor(() =>
      expect(screen.getByLabelText("Account ID")).toHaveTextContent("123456789012"),
    )
    expect(screen.getByLabelText("Token")).toHaveTextContent("<redacted>")
    expect(screen.getByTestId("field-Token").innerHTML).not.toContain("s3cr3t")
    for (const request of requests()) {
      expect(request.outputs).toEqual({ make_account: { account_id: "123456789012" } })
    }
  })

  // A Template's defaults can use the values it imports through inputsId.
  const upstreamConfig: BoilerplateConfig = {
    variables: [
      { name: "OrgName", type: "string", description: "" },
      { name: "ApiToken", type: "string", description: "", sensitive: true },
    ],
  }

  it("resolves against imported values, with the form's own values winning", async () => {
    const { requests } = renderWithResolver(
      {
        variables: [
          { name: "RepoName", type: "string", description: "", default: "{{ .OrgName }}-infra" },
          { name: "Region", type: "string", description: "", default: "{{ .UpstreamRegion }}" },
          { name: "UpstreamRegion", type: "string", description: "", default: "us-east-1" },
        ],
      },
      { importedValues: { OrgName: "acme", UpstreamRegion: "eu-west-1" } },
    )

    await waitFor(() => expect(screen.getByLabelText("Repo Name")).toHaveTextContent("acme-infra"))
    expect(screen.getByLabelText("Region")).toHaveTextContent("us-east-1")
    expect(requests()[0]!.inputs).toMatchObject({ OrgName: "acme", UpstreamRegion: "us-east-1" })
  })

  it("never sends an imported value that its own block marks sensitive", async () => {
    const { requests } = renderWithResolver(
      {
        variables: [
          { name: "RepoName", type: "string", description: "", default: "{{ .OrgName }}-infra" },
          {
            name: "AuthHeader",
            type: "string",
            description: "",
            default: "Bearer {{ .ApiToken }}",
          },
        ],
      },
      {
        importedValues: { OrgName: "acme", ApiToken: "ghp_s3cr3t" },
        blockInputs: { upstream: { values: {}, config: upstreamConfig } },
      },
    )

    await waitFor(() => expect(screen.getByLabelText("Repo Name")).toHaveTextContent("acme-infra"))
    expect(screen.getByLabelText("Auth Header")).toHaveTextContent("Bearer API Token")
    expect(screen.getByTestId("field-AuthHeader").innerHTML).not.toContain("ghp_s3cr3t")
    for (const request of requests()) {
      expect(request.inputs).not.toHaveProperty("ApiToken")
    }
  })

  it("asks nothing when no value is linked", () => {
    const { invoke } = renderWithResolver(config)

    expect(invoke).not.toHaveBeenCalled()
  })
})

// A linked default that uses an output of a block that isn't on the page can
// never be filled in: the form shows it as an error until someone replaces it.
describe("BoilerplateInputsForm linked default using a block that isn't on the page", () => {
  const accountConfig: BoilerplateConfig = {
    variables: [
      { name: "Region", type: "string", description: "", default: "us-east-1" },
      {
        name: "AccountAlias",
        type: "string",
        description: "",
        default: "acme-{{ .outputs.create_account.account_id }}",
      },
    ],
  }

  function PageBlock({ id }: { id: string }) {
    useComponentIdRegistry(id, "Command")
    return null
  }

  // Reads the page-level error report, as the summary banner does.
  let reported: ReportedError[] = []
  function ReportProbe() {
    reported = useErrorReporting().errors
    return null
  }

  function renderOnPage(blockIds: string[], boilerplateConfig = accountConfig) {
    const onGenerate = vi.fn()
    const form = (
      <BoilerplateInputsForm
        id="tpl"
        blockType="Template"
        boilerplateConfig={boilerplateConfig}
        onGenerate={onGenerate}
        enableAutoRender={false}
        variant="standard"
      />
    )
    const page = (withForm: boolean) => (
      <ErrorReportingProvider>
        <ComponentIdRegistryProvider>
          {blockIds.map((blockId) => (
            <PageBlock key={blockId} id={blockId} />
          ))}
          {withForm && form}
          <ReportProbe />
        </ComponentIdRegistryProvider>
      </ErrorReportingProvider>
    )
    const utils = render(page(true))
    const block = () => utils.container.querySelector(".runbook-block") as HTMLElement
    return { ...utils, onGenerate, block, removeForm: () => utils.rerender(page(false)) }
  }

  it("shows the error on the field and turns the block red, without the field being touched", async () => {
    const { block } = renderOnPage(["tpl", "other-block"])

    expect(
      await screen.findByText(
        'Uses an output of block "create_account", but no block on this page has that id, so it can\'t be filled in. Enter a value instead.',
      ),
    ).toBeInTheDocument()
    expect(block().className).toContain("bg-destructive-muted")
  })

  it("doesn't generate until the value is replaced", async () => {
    const { onGenerate, block } = renderOnPage(["tpl", "other-block"])
    await screen.findByText(/no block on this page has that id/)

    fireEvent.click(screen.getByRole("button", { name: "Generate" }))
    expect(onGenerate).not.toHaveBeenCalled()
    expect(screen.getByText(/There is/)).toHaveTextContent("There is 1 validation error above")

    fireEvent.click(screen.getByRole("button", { name: "Clear linked value" }))
    fireEvent.change(screen.getByLabelText("Account Alias"), { target: { value: "acme-prod" } })
    expect(screen.queryByText(/no block on this page has that id/)).toBeNull()
    expect(block().className).not.toContain("bg-destructive-muted")

    fireEvent.click(screen.getByRole("button", { name: "Generate" }))
    expect(onGenerate).toHaveBeenCalledWith({ Region: "us-east-1", AccountAlias: "acme-prod" })
  })

  it("generates once a value is entered in place of the output", async () => {
    const user = userEvent.setup()
    const { onGenerate, block } = renderOnPage(["tpl", "other-block"])
    await screen.findByText(/no block on this page has that id/)

    await user.click(screen.getByRole("button", { name: /^create_account\.account_id/ }))
    await user.keyboard("123456789012{Enter}")
    expect(screen.queryByText(/no block on this page has that id/)).toBeNull()
    expect(block().className).not.toContain("bg-destructive-muted")

    fireEvent.click(screen.getByRole("button", { name: "Generate" }))
    expect(onGenerate).toHaveBeenCalledWith({
      Region: "us-east-1",
      AccountAlias: "acme-123456789012",
    })
  })

  it("adds it to the page-level error report until the value is replaced", async () => {
    renderOnPage(["tpl", "other-block"])
    await screen.findByText(/no block on this page has that id/)

    expect(reported).toEqual([
      {
        componentId: "tpl:missing-output-blocks",
        componentType: "Template",
        severity: "error",
        message:
          'Account Alias uses an output of block "create_account", which isn\'t on this page.',
      },
    ])

    fireEvent.click(screen.getByRole("button", { name: "Clear linked value" }))
    expect(reported).toEqual([])
  })

  it("takes it out of the page-level error report when the block goes away", async () => {
    const { removeForm } = renderOnPage(["tpl", "other-block"])
    await screen.findByText(/no block on this page has that id/)
    expect(reported).toHaveLength(1)

    removeForm()
    expect(reported).toEqual([])
  })

  it("shows a hidden field that uses it, locked, without asking for another value", async () => {
    const { block } = renderOnPage(["tpl"], {
      variables: [
        {
          name: "Provider",
          type: "enum",
          description: "",
          options: ["github", "gitlab"],
          default: "{{ .outputs.git_auth.GIT_PROVIDER }}",
          locked: true,
          hidden: true,
        },
      ],
    })

    expect(
      await screen.findByText(
        'Uses an output of block "git_auth", but no block on this page has that id, so it can\'t be filled in.',
      ),
    ).toBeInTheDocument()
    expect(screen.getByTestId("field-Provider")).toHaveTextContent("(locked)")
    expect(block().className).toContain("bg-destructive-muted")
    expect(reported).toEqual([
      expect.objectContaining({
        message: 'Provider uses an output of block "git_auth", which isn\'t on this page.',
      }),
    ])
  })

  it("is only waiting, not an error, when the block is on the page", async () => {
    const { block, onGenerate } = renderOnPage(["tpl", "create-account"])

    expect(await screen.findByTitle(/Waiting for create-account to run/)).toBeInTheDocument()
    expect(screen.queryByText(/no block on this page/)).toBeNull()
    expect(reported).toEqual([])
    expect(block().className).not.toContain("bg-destructive-muted")
    fireEvent.click(screen.getByRole("button", { name: "Generate" }))
    expect(onGenerate).toHaveBeenCalled()
  })
})

// A dropdown's or multi-select's options can come from a block's output.
describe("BoilerplateInputsForm options from a block's output", () => {
  const optionsFrom = {
    expression: "{{ fromJson .outputs.list_regions.regions }}",
    blockId: "list_regions",
    outputName: "regions",
  }
  const regionsConfig: BoilerplateConfig = {
    variables: [
      {
        name: "Location",
        type: "enum",
        description: "",
        default: "eastus",
        optionsFrom,
      },
    ],
  }

  const regionOutputs = (regions: string): RunbookContextType["blockOutputs"] => ({
    list_regions: { values: { regions }, timestamp: "" },
  })

  function renderRegions(
    blockOutputs: RunbookContextType["blockOutputs"],
    boilerplateConfig: BoilerplateConfig = regionsConfig,
  ) {
    const onGenerate = vi.fn()
    const form = (outputs: RunbookContextType["blockOutputs"]) => (
      <RunbookStateStub blockOutputs={outputs}>
        <BoilerplateInputsForm
          id="tpl"
          blockType="Template"
          boilerplateConfig={boilerplateConfig}
          onGenerate={onGenerate}
          enableAutoRender={false}
          variant="standard"
        />
      </RunbookStateStub>
    )
    const utils = render(form(blockOutputs))
    return { ...utils, onGenerate, rerunWith: (o: typeof blockOutputs) => utils.rerender(form(o)) }
  }

  it("waits for the block, with a link to it, and can't generate until it runs", () => {
    const { onGenerate } = renderRegions({})

    const waiting = screen.getByTestId("options-waiting-Location")
    expect(waiting).toHaveTextContent(
      "Waiting for list_regions to run. The options come from its output.",
    )
    expect(within(waiting).getByRole("button", { name: "list_regions" })).toBeInTheDocument()
    expect(screen.queryByRole("combobox")).toBeNull()

    const generate = screen.getByRole("button", { name: "Generate" })
    expect(generate).toBeDisabled()
    fireEvent.click(generate)
    expect(onGenerate).not.toHaveBeenCalled()
  })

  it("shows the options once the block has run, and updates them when it runs again", () => {
    const { rerunWith, onGenerate } = renderRegions(
      regionOutputs('[{"value":"eastus","label":"East US"},{"value":"westus","label":"West US"}]'),
    )

    expect(screen.queryByTestId("options-waiting-Location")).toBeNull()
    const select = screen.getByRole("combobox") as HTMLSelectElement
    expect(select.value).toBe("eastus")
    expect(screen.getByRole("option", { name: "East US" })).toHaveValue("eastus")

    fireEvent.click(screen.getByRole("button", { name: "Generate" }))
    expect(onGenerate).toHaveBeenCalledWith({ Location: "eastus" })

    rerunWith(regionOutputs('["eastus","centralus"]'))
    expect(screen.getByRole("option", { name: "centralus" })).toBeInTheDocument()
    expect(screen.queryByRole("option", { name: "West US" })).toBeNull()
  })

  it("shows a default that isn't one of the options as an error, until a valid value is picked", () => {
    const { onGenerate } = renderRegions(regionOutputs('["westus","centralus"]'))

    expect(screen.getByText(`"eastus" isn't one of the options.`)).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Generate" }))
    expect(onGenerate).not.toHaveBeenCalled()

    fireEvent.change(screen.getByRole("combobox"), { target: { value: "westus" } })
    expect(screen.queryByText(`"eastus" isn't one of the options.`)).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Generate" }))
    expect(onGenerate).toHaveBeenCalledWith({ Location: "westus" })
  })

  it("shows an output that isn't a list of options as an error naming the block and output", () => {
    const { onGenerate } = renderRegions(regionOutputs('{"eastus": "East US"}'))

    expect(
      screen.getByText(
        'The options come from output "regions" of block "list_regions", which must be a JSON array of strings or { "value", "label" } objects, but it is an object without a string value.',
      ),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Generate" }))
    expect(onGenerate).not.toHaveBeenCalled()
  })

  it("doesn't show a sensitive output as options", () => {
    renderRegions({
      list_regions: { values: { regions: sensitiveOutput('["eastus"]') }, timestamp: "" },
    })
    expect(
      screen.getByText(/which is sensitive, so it can't be shown as options/),
    ).toBeInTheDocument()
    // Only the default, shown as a value that isn't one of the options
    for (const option of screen.getAllByRole("option")) expect(option).toBeDisabled()
  })

  it("checks a multi-select's picks against the options", () => {
    renderRegions(regionOutputs('["eastus","westus"]'), {
      variables: [
        {
          name: "AllowedLocations",
          type: "list",
          description: "",
          default: ["eastus", "northeurope"],
          optionsFrom,
        },
      ],
    })
    expect(screen.getByText(`"northeurope" isn't one of the options.`)).toBeInTheDocument()
    expect(screen.getByRole("combobox")).toHaveTextContent("2 selected")
  })

  it("says options from an earlier run's output are, until the block runs again", () => {
    const options = '["eastus","westus"]'
    const { rerunWith } = renderRegions({
      list_regions: { values: { regions: options }, timestamp: "", fromEarlierRun: true },
    })

    const hint = screen.getByTestId("earlier-run-Location")
    expect(hint).toHaveTextContent("From an earlier run of list_regions. Run it again to refresh.")
    expect(within(hint).getByRole("button", { name: "list_regions" })).toBeInTheDocument()
    // Only information: the options are there to pick from
    expect(screen.getByRole("option", { name: "westus" })).toBeInTheDocument()

    rerunWith(regionOutputs(options))
    expect(screen.queryByTestId("earlier-run-Location")).toBeNull()
  })

  it("says a default that uses an earlier run's output is from it", () => {
    renderRegions(
      {
        read_landing_zone: {
          values: { subscription: "sub-old" },
          timestamp: "",
          fromEarlierRun: true,
        },
        list_regions: { values: { regions: '["eastus"]' }, timestamp: "" },
      },
      {
        variables: [
          {
            name: "Subscription",
            type: "string",
            description: "",
            default: "{{ .outputs.read_landing_zone.subscription }}",
          },
          { name: "Location", type: "enum", description: "", default: "eastus", optionsFrom },
        ],
      },
    )

    expect(screen.getByTestId("earlier-run-Subscription")).toHaveTextContent(
      "From an earlier run of read_landing_zone. Run it again to refresh.",
    )
    // The options come from a run in this session
    expect(screen.queryByTestId("earlier-run-Location")).toBeNull()
  })
})

// Descriptions are markdown wherever a field shows, read-only fields included
describe("BoilerplateInputsForm field descriptions", () => {
  it("renders each field's description as markdown, for editable and locked fields", () => {
    renderForm({
      boilerplateConfig: {
        variables: [
          {
            name: "Layout",
            type: "string",
            description: "Pick **single** or see [the docs](https://example.com/docs).",
            default: "single",
          },
          {
            name: "Provider",
            type: "string",
            description: "Set by the runbook:\n- `github`",
            default: "github",
            locked: true,
          },
          { name: "Enabled", type: "bool", description: "Turn it *on*.", default: false },
        ],
      },
    })

    const layout = screen.getByTestId("field-Layout")
    expect(within(layout).getByText("single", { selector: "strong" })).toBeInTheDocument()
    expect(within(layout).getByRole("link", { name: "the docs" })).toHaveAttribute(
      "href",
      "https://example.com/docs",
    )
    const provider = screen.getByTestId("field-Provider")
    expect(provider).toHaveTextContent("(locked)")
    expect(within(provider).getByRole("listitem")).toHaveTextContent("github")
    expect(
      within(screen.getByTestId("field-Enabled")).getByText("on", { selector: "em" }),
    ).toBeInTheDocument()
  })
})

const INSTRUCTION_MODE_ON = { enabled: true, setEnabled: () => {} }

// x-show-when shows a field only while other fields have certain values. A
// hidden one isn't asked for: it isn't validated, and the form reports its
// default (or an empty value), never what was entered before it hid.
describe("BoilerplateInputsForm conditional fields", () => {
  const required = [{ type: BoilerplateValidationType.Required }]
  const layoutConfig: BoilerplateConfig = {
    variables: [
      {
        name: "SubscriptionLayout",
        type: "enum",
        description: "",
        options: ["single", "caf"],
        default: "single",
      },
      {
        name: "IdentitySubscriptionId",
        type: "string",
        description: "",
        required: true,
        validations: required,
        sectionName: "CAF",
        showWhen: { SubscriptionLayout: ["caf"] },
      },
      {
        name: "FirewallSku",
        type: "enum",
        description: "",
        options: ["Standard", "Premium"],
        default: "Standard",
        sectionName: "CAF",
        showWhen: { SubscriptionLayout: ["caf"] },
      },
    ],
    sections: [
      { name: "", variables: ["SubscriptionLayout"] },
      { name: "CAF", variables: ["IdentitySubscriptionId", "FirewallSku"] },
    ],
  }
  const layout = () => screen.getByLabelText("Subscription Layout")

  it("doesn't wait on the options of a hidden field", () => {
    const hiddenOptionsConfig: BoilerplateConfig = {
      variables: [
        {
          name: "SubscriptionLayout",
          type: "enum",
          description: "",
          options: ["single", "caf"],
          default: "single",
        },
        {
          name: "IdentitySubscriptionId",
          type: "enum",
          description: "",
          optionsFrom: {
            expression: "{{ fromJson .outputs.list_subscriptions.subscriptions }}",
            blockId: "list_subscriptions",
            outputName: "subscriptions",
          },
          showWhen: { SubscriptionLayout: ["caf"] },
        },
      ],
    }
    render(
      <RunbookStateStub blockOutputs={{}}>
        <BoilerplateInputsForm
          id="tpl"
          blockType="Template"
          boilerplateConfig={hiddenOptionsConfig}
          onGenerate={vi.fn()}
          enableAutoRender={false}
          variant="standard"
        />
      </RunbookStateStub>,
    )

    // Hidden: its block hasn't run, but the form can still generate
    expect(screen.getByRole("button", { name: "Generate" })).toBeEnabled()

    // Shown: now it waits for the block
    fireEvent.change(layout(), { target: { value: "caf" } })
    expect(screen.getByTestId("options-waiting-IdentitySubscriptionId")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Generate" })).toBeDisabled()
  })

  it("shows a field only while its condition holds, and updates as the other field changes", () => {
    renderForm({ boilerplateConfig: layoutConfig })

    expect(screen.queryByTestId("field-IdentitySubscriptionId")).toBeNull()
    // A section whose fields are all hidden doesn't appear
    expect(screen.queryByText("CAF")).toBeNull()

    fireEvent.change(layout(), { target: { value: "caf" } })
    expect(screen.getByTestId("field-IdentitySubscriptionId")).toBeInTheDocument()
    expect(screen.getByText("CAF")).toBeInTheDocument()

    fireEvent.change(layout(), { target: { value: "single" } })
    expect(screen.queryByTestId("field-IdentitySubscriptionId")).toBeNull()
  })

  it("doesn't validate a hidden field, so a required one doesn't block the form", () => {
    const { onGenerate } = renderForm({ boilerplateConfig: layoutConfig })

    fireEvent.click(screen.getByRole("button", { name: "Generate" }))
    expect(onGenerate).toHaveBeenCalledWith({
      SubscriptionLayout: "single",
      IdentitySubscriptionId: "",
      FirewallSku: "Standard",
    })

    // Shown, the same field is required
    onGenerate.mockClear()
    fireEvent.change(layout(), { target: { value: "caf" } })
    fireEvent.click(screen.getByRole("button", { name: "Generate" }))
    expect(onGenerate).not.toHaveBeenCalled()
    expect(screen.getByTestId("field-IdentitySubscriptionId")).toHaveTextContent(
      "Identity Subscription ID is required",
    )

    // Hiding it again drops its error
    fireEvent.change(layout(), { target: { value: "single" } })
    expect(screen.queryByText(/validation error/)).toBeNull()
  })

  it("reports a hidden field's default, not what was entered before it hid, and keeps the entry", () => {
    const { onGenerate } = renderForm({ boilerplateConfig: layoutConfig })

    fireEvent.change(layout(), { target: { value: "caf" } })
    fireEvent.change(screen.getByLabelText(/^Identity Subscription ID/), {
      target: { value: "sub-identity" },
    })
    fireEvent.change(screen.getByLabelText("Firewall Sku"), { target: { value: "Premium" } })

    fireEvent.change(layout(), { target: { value: "single" } })
    fireEvent.click(screen.getByRole("button", { name: "Generate" }))
    expect(onGenerate).toHaveBeenLastCalledWith({
      SubscriptionLayout: "single",
      IdentitySubscriptionId: "",
      FirewallSku: "Standard",
    })

    // Shown again, the fields have what was entered
    fireEvent.change(layout(), { target: { value: "caf" } })
    expect(screen.getByLabelText(/^Identity Subscription ID/)).toHaveValue("sub-identity")
    fireEvent.click(screen.getByRole("button", { name: "Generate" }))
    expect(onGenerate).toHaveBeenLastCalledWith({
      SubscriptionLayout: "caf",
      IdentitySubscriptionId: "sub-identity",
      FirewallSku: "Premium",
    })
  })

  it("reports the hidden field's value to auto-render too", async () => {
    const onAutoRender = vi.fn()
    renderForm({
      boilerplateConfig: layoutConfig,
      initialData: { SubscriptionLayout: "single", FirewallSku: "Premium" },
      enableAutoRender: true,
      onAutoRender,
    })

    await waitFor(() =>
      expect(onAutoRender).toHaveBeenLastCalledWith({
        SubscriptionLayout: "single",
        IdentitySubscriptionId: "",
        FirewallSku: "Standard",
      }),
    )
  })

  it("states the condition in instruction mode", () => {
    render(
      <InstructionModeContext.Provider value={INSTRUCTION_MODE_ON}>
        <BoilerplateInputsForm
          id="tpl"
          blockType="Template"
          boilerplateConfig={layoutConfig}
          initialData={{ SubscriptionLayout: "caf" }}
          enableAutoRender={false}
          showSubmitButton={false}
        />
      </InstructionModeContext.Provider>,
    )

    expect(screen.getByTestId("field-IdentitySubscriptionId")).toHaveTextContent(
      "Only when Subscription Layout is caf",
    )
    expect(screen.getByTestId("field-SubscriptionLayout")).not.toHaveTextContent("Only when")
  })

  it("doesn't state the condition outside instruction mode", () => {
    renderForm({ boilerplateConfig: layoutConfig, initialData: { SubscriptionLayout: "caf" } })

    expect(screen.getByTestId("field-IdentitySubscriptionId")).not.toHaveTextContent("Only when")
  })

  it("reports a condition on a variable the form doesn't have, or a value that isn't an option", async () => {
    let reported: ReportedError[] = []
    function ReportProbe() {
      reported = useErrorReporting().errors
      return null
    }
    render(
      <ErrorReportingProvider>
        <BoilerplateInputsForm
          id="tpl"
          blockType="Template"
          boilerplateConfig={{
            variables: [
              ...layoutConfig.variables.slice(0, 1),
              {
                name: "Identity",
                type: "string",
                description: "",
                showWhen: { SubscriptionLayout: ["custom"], Layout: ["caf"] },
              },
            ],
          }}
          enableAutoRender={false}
        />
        <ReportProbe />
      </ErrorReportingProvider>,
    )

    await waitFor(() => expect(reported).toHaveLength(1))
    expect(reported[0]).toMatchObject({ componentId: "tpl:show-when", severity: "error" })
    expect(reported[0]!.message).toContain(
      'Identity: x-show-when gives SubscriptionLayout the value "custom", which isn\'t one of its options (single, caf).',
    )
    expect(reported[0]!.message).toContain(
      "Identity: x-show-when names Layout, which isn't a variable here.",
    )
  })
})
