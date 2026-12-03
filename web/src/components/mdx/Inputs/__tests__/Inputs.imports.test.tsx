import { describe, it, expect, vi } from "vitest"
import { act, render, screen } from "@testing-library/react"
import { useEffect } from "react"
import { TestWrapper } from "@/test/test-utils"
import { useRunbookContext } from "@/contexts/useRunbook"
import type { RunbookContextType } from "@/contexts/RunbookContext"
import { ApiProvider } from "@/contexts/ApiContext"
import { makeTestApi } from "@/test/test-api"
import Inputs from "../Inputs"

// The form asks for the domain, and shows the group's email, built from a name
// another form asks for, in a locked field.
vi.mock("@/hooks/useApiGetBoilerplateConfig", () => ({
  useApiGetBoilerplateConfig: () => ({
    data: {
      variables: [
        {
          name: "group_email",
          type: "string",
          description: "",
          default: "aws.{{ .name }}@{{ .domain }}",
          locked: true,
        },
        { name: "domain", type: "string", description: "", default: "example.com" },
      ],
      outputDependencies: [],
    },
    isLoading: false,
    error: null,
    refetch: vi.fn(),
    silentRefetch: vi.fn(),
  }),
}))

vi.mock("@/contexts/useLogs", () => ({
  useLogs: () => ({ registerLogs: vi.fn() }),
}))

let ctx: RunbookContextType
function CaptureContext() {
  const value = useRunbookContext()
  useEffect(() => {
    ctx = value
  })
  return null
}

describe("Inputs with inputsId", () => {
  it("shows what a linked default built from another form's value comes to", async () => {
    const testApi = makeTestApi({
      "boilerplate:resolve-inputs": (request) => {
        const { name, domain } = request.inputs
        return {
          inputs: {
            ...request.inputs,
            ...(typeof name === "string" && { group_email: `aws.${name}@${String(domain)}` }),
          },
        }
      },
      "native:set-theme": () => ({ ok: true }),
    })
    render(
      <ApiProvider api={testApi.api}>
        <TestWrapper>
          <CaptureContext />
          <Inputs id="group" path="boilerplate.yml" inputsId="account-name" />
        </TestWrapper>
      </ApiProvider>,
    )

    act(() => {
      ctx.registerInputs(
        "account-name",
        { name: "greenfield-stage" },
        { variables: [{ name: "name", type: "string", description: "" }] },
      )
    })
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 120)
      })
    })

    expect(screen.getByLabelText(/^Group Email/)).toHaveTextContent(
      "aws.greenfield-stage@example.com",
    )
    // A block that reads only this form gets the imported value too, so the
    // linked default resolves for it as it did on screen.
    expect(ctx.getTemplateContext("group").inputs).toMatchObject({
      name: "greenfield-stage",
      domain: "example.com",
    })
  })
})
