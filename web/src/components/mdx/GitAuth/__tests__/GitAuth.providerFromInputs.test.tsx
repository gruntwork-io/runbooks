import { describe, it, expect, vi, beforeEach } from "vitest"
import { useEffect } from "react"
import { render, screen, waitFor } from "@testing-library/react"
import { TestWrapper } from "@/test/test-utils"
import { ApiProvider } from "@/contexts/ApiContext"
import { makeTestApi, type Handlers, type TestApi } from "@/test/test-api"
import { useRunbookContext } from "@/contexts/useRunbook"
import { BoilerplateVariableType } from "@/types/boilerplateVariable"

vi.mock("@/contexts/useSession", () => ({
  useSession: () => ({ isReady: true }),
}))

import { GitAuth } from "../GitAuth"

const PROVIDER_FROM_INPUTS = "{{ .inputs.GitProvider }}"

const NOTHING_FOUND: Handlers = {
  "github:enumerate-hosts": () => ({
    hosts: [{ host: "github.com", sources: [], hasCredential: false }],
    defaultHost: "github.com",
  }),
  "gitlab:enumerate-hosts": () => ({ hosts: [], defaultHost: "gitlab.com" }),
  "github:env-credentials": () => ({ found: false }),
  "github:cli-credentials": () => ({ found: false }),
  "gitlab:env-credentials": () => ({ found: false }),
  "gitlab:cli-credentials": () => ({ found: false }),
  "vcs:cli-status": () => ({
    gh: { installed: true, version: "2.60.0", meetsFloor: true },
    glab: { installed: true, version: "1.80.0", meetsFloor: true },
  }),
}

const GITHUB_TOKEN_IN_ENV: Handlers = {
  "github:env-credentials": () => ({
    found: true,
    valid: true,
    user: { login: "octocat" },
    envVar: "GITHUB_TOKEN",
    host: "github.com",
  }),
}

let testApi: TestApi

beforeEach(() => {
  testApi = makeTestApi(NOTHING_FOUND)
})

function GitHostAnswer({ answer }: { answer: string | undefined }) {
  const { registerInputs } = useRunbookContext()
  useEffect(() => {
    registerInputs("git-host", answer === undefined ? {} : { GitProvider: answer }, {
      variables: [{ name: "GitProvider", description: "", type: BoilerplateVariableType.String }],
    })
  }, [answer, registerInputs])
  return null
}

function PublishedOutputs() {
  const { blockOutputs } = useRunbookContext()
  return (
    <div data-testid="published-outputs">{JSON.stringify(blockOutputs.git?.values ?? null)}</div>
  )
}

const publishedOutputs = () =>
  JSON.parse(screen.getByTestId("published-outputs").textContent || "null")

function runbook(answer: string | undefined, gitAuthProps: Record<string, unknown> = {}) {
  return (
    <TestWrapper>
      <ApiProvider api={testApi.api}>
        <GitHostAnswer answer={answer} />
        <GitAuth id="git" inputsId="git-host" provider={PROVIDER_FROM_INPUTS} {...gitAuthProps} />
        <PublishedOutputs />
      </ApiProvider>
    </TestWrapper>
  )
}

const signedInToGitHub = () => screen.findByText(/Authenticated to GitHub/i)
const gitLabTokenField = () => screen.findByPlaceholderText(/GitLab access token/i)

describe("GitAuth provider from an Inputs block", () => {
  it("does not wait for inputs when the provider is a literal", async () => {
    render(runbook(undefined, { provider: "gitlab", detectCredentials: false }))

    expect(await gitLabTokenField()).toBeInTheDocument()
    expect(screen.queryByText(/Waiting for input values/i)).toBeNull()
  })

  it("names the unanswered input it waits for", () => {
    render(runbook(undefined))

    expect(screen.getByText(/Waiting for input values/i)).toBeInTheDocument()
    expect(screen.getByText("Git Provider")).toBeInTheDocument()
  })

  it("does not show the raw expression while waiting", () => {
    render(runbook(undefined))

    expect(screen.queryByText(/\{\{/)).toBeNull()
  })

  it("does not detect credentials while waiting", () => {
    render(runbook(undefined))

    expect(testApi.calls).toEqual([])
  })

  it("publishes no outputs while waiting", () => {
    render(runbook(undefined))

    expect(publishedOutputs()).toBeNull()
  })

  it("signs in to GitLab when the answer is gitlab", async () => {
    render(runbook("gitlab", { detectCredentials: false }))

    expect(await gitLabTokenField()).toBeInTheDocument()
  })

  it("hides the provider picker for a resolved provider with hideProviderSelect", async () => {
    render(runbook("gitlab", { detectCredentials: false, hideProviderSelect: true }))

    await gitLabTokenField()
    expect(screen.queryByRole("tablist", { name: "Git provider" })).toBeNull()
  })

  it("reports an answer that is not a provider as a configuration error", () => {
    render(runbook("bitbucket"))

    expect(screen.getByText(/invalid 'provider' prop: "bitbucket"/)).toBeInTheDocument()
  })

  it("switches to the new provider when the answer changes", async () => {
    const { rerender } = render(runbook("github", { detectCredentials: false }))
    expect(screen.queryByPlaceholderText(/GitLab access token/i)).toBeNull()

    rerender(runbook("gitlab", { detectCredentials: false }))

    expect(await gitLabTokenField()).toBeInTheDocument()
  })

  it("withdraws the previous sign-in when the answer changes", async () => {
    testApi = makeTestApi({ ...NOTHING_FOUND, ...GITHUB_TOKEN_IN_ENV })
    const { rerender } = render(runbook("github"))
    await signedInToGitHub()

    rerender(runbook("gitlab"))

    await waitFor(() => expect(publishedOutputs()).toEqual({ GIT_PROVIDER: "gitlab" }))
  })

  it("withdraws the sign-in when the answer is cleared", async () => {
    testApi = makeTestApi({ ...NOTHING_FOUND, ...GITHUB_TOKEN_IN_ENV })
    const { rerender } = render(runbook("github"))
    await signedInToGitHub()

    rerender(runbook(""))

    await waitFor(() => expect(publishedOutputs()).toEqual({}))
  })

  it("withdraws the sign-in when the answer stops being a provider", async () => {
    testApi = makeTestApi({ ...NOTHING_FOUND, ...GITHUB_TOKEN_IN_ENV })
    const { rerender } = render(runbook("github"))
    await signedInToGitHub()

    rerender(runbook("bitbucket"))

    await waitFor(() => expect(publishedOutputs()).toEqual({}))
  })
})
