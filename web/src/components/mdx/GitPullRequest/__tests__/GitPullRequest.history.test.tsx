import { describe, it, expect, vi, beforeEach } from "vitest"
import { useEffect, type ReactNode } from "react"
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react"
import { RunbookProgressProbe, TestWrapper } from "@/test/test-utils"
import { ApiProvider } from "@/contexts/ApiContext"
import { makeTestApi, type TestApi } from "@/test/test-api"
import { IpcSessionHistoryProvider } from "@/contexts/IpcSessionHistoryContext"
import { useRunbookContext } from "@/contexts/useRunbook"
import type { RunbookContextType } from "@/contexts/RunbookContext"
import { BoilerplateVariableType } from "@/types/boilerplateVariable"
import type { SavedBlockState } from "../../../../../../src/domain/session/history"

// The real block and useGitPullRequest under the real session history
// provider. The mock boundary is the preload API: the fake emits the git:*
// events main sends before resolving the create invoke, and
// session:record-event is where the block's history leaves the renderer.

vi.mock("@/contexts/useGitWorkTree", () => ({
  useGitWorkTree: () => ({
    activeWorkTree: {
      id: "wt",
      localPath: "/work/infra",
      gitInfo: {
        repoUrl: "https://github.com/acme/infra.git",
        repoOwner: "acme",
        repoName: "infra",
        ref: "main",
      },
    },
    workTrees: [],
    registerWorkTree: vi.fn(),
    unregisterWorkTree: vi.fn(),
  }),
}))

vi.mock("@/hooks/useGitFileChanges", () => ({
  useGitFileChanges: () => ({ changes: [], isLoading: false, error: null, refetch: vi.fn() }),
}))

// The form and result panels are not under test: keep the fields the block
// owns, and the actions.
vi.mock("../components/PRForm", () => ({
  PRForm: (props: {
    prTitle: string
    setPRTitle: (v: string) => void
    prDescription: string
    setPRDescription: (v: string) => void
    branchName: string
    setBranchName: (v: string) => void
    commitMessage: string
    setCommitMessage: (v: string) => void
    selectedLabels: string[]
    setSelectedLabels: (labels: string[]) => void
    onSubmit: () => void
    disabled: boolean
  }) => (
    <div>
      <input
        aria-label="Title"
        value={props.prTitle}
        onChange={(e) => props.setPRTitle(e.target.value)}
      />
      <input
        aria-label="Description"
        value={props.prDescription}
        onChange={(e) => props.setPRDescription(e.target.value)}
      />
      <input
        aria-label="Branch"
        value={props.branchName}
        onChange={(e) => props.setBranchName(e.target.value)}
      />
      <input
        aria-label="Commit message"
        value={props.commitMessage}
        onChange={(e) => props.setCommitMessage(e.target.value)}
      />
      <div data-testid="labels">{props.selectedLabels.join(",")}</div>
      <button type="button" onClick={() => props.setSelectedLabels(["bug"])}>
        Label bug
      </button>
      <button type="button" onClick={props.onSubmit} disabled={props.disabled}>
        Submit
      </button>
    </div>
  ),
}))
vi.mock("../components/PRResult", () => ({
  PRResultDisplay: ({
    result,
    onCreateAnother,
  }: {
    result: { prUrl: string; alreadyOpen?: boolean }
    onCreateAnother: () => void
  }) => (
    <div>
      <div>
        {result.alreadyOpen ? "Updated" : "Opened"} {result.prUrl}
      </div>
      <button type="button" onClick={onCreateAnother}>
        Create another
      </button>
    </div>
  ),
}))

import GitPullRequest from "../GitPullRequest"

const PR_URL = "https://github.com/acme/infra/pull/42"
const RESULT = { prUrl: PR_URL, prNumber: 42, branchName: "runbook/1" }
const OUTPUTS = { PR_ID: "42", PR_URL }
const CREATED = { status: "created", result: RESULT, outputs: OUTPUTS }

let testApi: TestApi

/** The payload of each `kind` event sent to the main process, oldest first. */
const recorded = (kind: string) =>
  testApi
    .callsTo("session:record-event")
    .filter((event) => event.kind === kind)
    .map((event) => {
      expect(event.blockId).toBe("pr")
      return event.payload
    })

let runbook: RunbookContextType | undefined
function Capture() {
  const value = useRunbookContext()
  useEffect(() => {
    runbook = value
  })
  return null
}

/** Registers the Inputs block "cfg" with `env`, as <Inputs> does once it is submitted. */
function RegisterEnv({ env }: { env: string | undefined }) {
  const { registerInputs } = useRunbookContext()
  useEffect(() => {
    if (env === undefined) return
    registerInputs(
      "cfg",
      { env },
      {
        variables: [{ name: "env", description: "", type: BoilerplateVariableType.String }],
      },
    )
  }, [env, registerInputs])
  return null
}

/**
 * A session whose history has `blockStates` for the block. `props` replaces
 * the block's props; with `withholdOutputs`, opening a request sends no
 * git:outputs, which a test then sends with `emit`.
 */
function renderBlock(
  blockStates: SavedBlockState[] = [],
  env?: string,
  { props = {}, withholdOutputs = false }: { props?: object; withholdOutputs?: boolean } = {},
) {
  testApi = makeTestApi({
    "git:pull-request": ({ requestId }) => {
      testApi.emit("git:pr-result", { ...RESULT, alreadyOpen: false, requestId })
      if (!withholdOutputs) testApi.emit("git:outputs", { outputs: OUTPUTS, requestId })
      testApi.emit("git:status", { status: "success", exitCode: 0, requestId })
      return { url: PR_URL, number: 42 }
    },
    "github:labels": () => ({ labels: [] }),
    "session:record-event": () => ({ ok: true }),
    "native:set-theme": () => ({ ok: true }),
  })

  const ui = (currentEnv: string | undefined): ReactNode => (
    <ApiProvider api={testApi.api}>
      <IpcSessionHistoryProvider sessionId="s1" blockStates={blockStates}>
        <TestWrapper>
          <Capture />
          <RegisterEnv env={currentEnv} />
          <GitPullRequest
            id="pr"
            provider="github"
            inputsId="cfg"
            prefilledPullRequestTitle="Deploy {{ .inputs.env }}"
            prefilledPullRequestDescription="Changes for {{ .inputs.env }}"
            prefilledBranchName="runbook/1"
            {...props}
          />
          <RunbookProgressProbe />
        </TestWrapper>
      </IpcSessionHistoryProvider>
    </ApiProvider>
  )
  const utils = render(ui(env))
  return { ...utils, setEnv: (next: string) => utils.rerender(ui(next)) }
}

/** A branch and commit message that follow the Inputs block, as the title does. */
const TEMPLATED_BRANCH_AND_COMMIT = {
  prefilledBranchName: "deploy/{{ .inputs.env }}",
  prefilledCommitMessage: "Deploy {{ .inputs.env }} changes",
}

const settle = () =>
  act(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, 50)
      }),
  )

describe("GitPullRequest in a session", () => {
  beforeEach(() => {
    runbook = undefined
  })

  it("starts on the request it opened, with its outputs, and records nothing", async () => {
    renderBlock([{ blockId: "pr", kind: "pull-request", payload: CREATED }])

    expect(await screen.findByText(`Opened ${PR_URL}`)).toBeInTheDocument()
    await waitFor(() => expect(runbook?.blockOutputs.pr?.values).toEqual(OUTPUTS))
    await settle()
    expect(recorded("pull-request")).toEqual([])
    expect(recorded("inputs")).toEqual([])
  })

  it("starts on a request that was already open from the branch, still marked as such", async () => {
    const adopted = { ...CREATED, result: { ...RESULT, alreadyOpen: true } }
    renderBlock([{ blockId: "pr", kind: "pull-request", payload: adopted }])

    expect(await screen.findByText(`Updated ${PR_URL}`)).toBeInTheDocument()
    await waitFor(() => expect(runbook?.blockOutputs.pr?.values).toEqual(OUTPUTS))
  })

  it("counts as a step of the runbook, done while it shows the request it opened", async () => {
    renderBlock([{ blockId: "pr", kind: "pull-request", payload: CREATED }])
    expect(await screen.findByText(`Opened ${PR_URL}`)).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId("runbook-progress")).toHaveTextContent("1/1"))

    fireEvent.click(screen.getByRole("button", { name: "Create another" }))

    expect(await screen.findByRole("button", { name: "Submit" })).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId("runbook-progress")).toHaveTextContent("0/1"))
  })

  it("records a request it opens", async () => {
    renderBlock([], "staging")
    const submit = await screen.findByRole("button", { name: "Submit" })
    await waitFor(() => expect(submit).toBeEnabled())

    fireEvent.click(submit)

    expect(await screen.findByText(`Opened ${PR_URL}`)).toBeInTheDocument()
    await waitFor(() => expect(recorded("pull-request")).toEqual([CREATED]))
  })

  it("records that a request was set aside, and a blank form, on Create another", async () => {
    renderBlock([{ blockId: "pr", kind: "pull-request", payload: CREATED }])

    fireEvent.click(await screen.findByRole("button", { name: "Create another" }))

    expect(await screen.findByRole("button", { name: "Submit" })).toBeInTheDocument()
    // The repository stays on that request's branch, so the event keeps it.
    expect(recorded("pull-request")).toEqual([
      { status: "none", prUrl: PR_URL, branchName: "runbook/1" },
    ])
    expect(recorded("inputs")).toEqual([{ values: {}, submitted: false }])
  })

  it("records only the fields the user edited", async () => {
    renderBlock()

    fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "Mine" } })
    fireEvent.click(screen.getByRole("button", { name: "Label bug" }))

    expect(recorded("inputs")).toEqual([
      { values: { title: "Mine" }, submitted: false },
      { values: { title: "Mine", labels: ["bug"] }, submitted: false },
    ])
  })

  it("restores the fields the user edited, and keeps them over template values that resolve later", async () => {
    const { setEnv } = renderBlock([
      {
        blockId: "pr",
        kind: "inputs",
        payload: { values: { title: "Mine", labels: ["bug"] }, submitted: false },
      },
    ])
    expect(await screen.findByLabelText("Title")).toHaveValue("Mine")
    expect(screen.getByTestId("labels")).toHaveTextContent("bug")

    setEnv("prod")

    // The description was never edited, so it follows the resolved template.
    await waitFor(() =>
      expect(screen.getByLabelText("Description")).toHaveValue("Changes for prod"),
    )
    expect(screen.getByLabelText("Title")).toHaveValue("Mine")
    expect(recorded("inputs")).toEqual([])
  })

  it("records the description, branch and commit message the user edited", async () => {
    renderBlock()

    fireEvent.change(await screen.findByLabelText("Description"), { target: { value: "Why" } })
    fireEvent.change(screen.getByLabelText("Branch"), { target: { value: "fix/x" } })
    fireEvent.change(screen.getByLabelText("Commit message"), { target: { value: "Fix x" } })

    expect(recorded("inputs").at(-1)).toEqual({
      values: { description: "Why", branchName: "fix/x", commitMessage: "Fix x" },
      submitted: false,
    })
  })

  it("restores the description, branch and commit message over template values that resolve later", async () => {
    const values = { description: "Why", branchName: "fix/x", commitMessage: "Fix x" }
    const { setEnv } = renderBlock(
      [{ blockId: "pr", kind: "inputs", payload: { values, submitted: false } }],
      undefined,
      { props: TEMPLATED_BRANCH_AND_COMMIT },
    )

    setEnv("prod")

    // The title was never edited, so it follows the resolved template.
    await waitFor(() => expect(screen.getByLabelText("Title")).toHaveValue("Deploy prod"))
    expect(screen.getByLabelText("Description")).toHaveValue("Why")
    expect(screen.getByLabelText("Branch")).toHaveValue("fix/x")
    expect(screen.getByLabelText("Commit message")).toHaveValue("Fix x")
    expect(recorded("inputs")).toEqual([])
  })

  it("lets the branch and commit message the user never edited follow their templates", async () => {
    const { setEnv } = renderBlock(
      [{ blockId: "pr", kind: "inputs", payload: { values: { title: "Mine" }, submitted: false } }],
      undefined,
      { props: TEMPLATED_BRANCH_AND_COMMIT },
    )

    setEnv("prod")

    await waitFor(() => expect(screen.getByLabelText("Branch")).toHaveValue("deploy/prod"))
    expect(screen.getByLabelText("Commit message")).toHaveValue("Deploy prod changes")
    expect(screen.getByLabelText("Title")).toHaveValue("Mine")
  })

  it("ignores saved fields that aren't text, and labels that aren't all text", async () => {
    renderBlock(
      [
        {
          blockId: "pr",
          kind: "inputs",
          payload: { values: { title: 42, labels: ["bug", 3] }, submitted: false },
        },
      ],
      "prod",
      { props: { prefilledPullRequestLabels: ["infra"] } },
    )

    await waitFor(() => expect(screen.getByLabelText("Title")).toHaveValue("Deploy prod"))
    expect(screen.getByTestId("labels")).toHaveTextContent(/^infra$/)
  })

  it("starts on a blank form when the history says the request was set aside", async () => {
    renderBlock([{ blockId: "pr", kind: "pull-request", payload: { status: "none" } }])

    expect(await screen.findByRole("button", { name: "Submit" })).toBeInTheDocument()
    expect(screen.queryByText(/^Opened /)).not.toBeInTheDocument()
    await settle()
    expect(runbook?.blockOutputs.pr?.values).toBeUndefined()
  })

  it("records a request it opens only once main has sent its outputs", async () => {
    renderBlock([], "staging", { withholdOutputs: true })
    const submit = await screen.findByRole("button", { name: "Submit" })
    await waitFor(() => expect(submit).toBeEnabled())

    fireEvent.click(submit)
    expect(await screen.findByText(`Opened ${PR_URL}`)).toBeInTheDocument()
    await settle()
    expect(recorded("pull-request")).toEqual([])

    const { requestId } = testApi.callsTo("git:pull-request")[0]!
    act(() => testApi.emit("git:outputs", { outputs: OUTPUTS, requestId }))

    await waitFor(() => expect(recorded("pull-request")).toEqual([CREATED]))
  })
})
