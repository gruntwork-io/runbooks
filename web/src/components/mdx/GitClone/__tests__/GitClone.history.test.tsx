import { describe, it, expect, vi, beforeEach } from "vitest"
import type { ReactNode } from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { RunbookProgressProbe, TestWrapper } from "@/test/test-utils"
import { makeTestApi, type Handler, type Result, type TestApi } from "@/test/test-api"
import { ApiProvider } from "@/contexts/ApiContext"
import { IpcSessionHistoryProvider } from "@/contexts/IpcSessionHistoryContext"
import { useRunbookContext } from "@/contexts/useRunbook"
import type { SavedBlockState } from "../../../../../../src/domain/session/history"
import { GitClone } from ".."

// A GitClone block under the real session history provider. The faked
// boundary is the preload API (git:*, and session:record-event, where an
// event leaves the renderer), given by the real ApiProvider, and the
// worktree context.
let testApi: TestApi

const SESSION: Result<"session:get"> = {
  workingDir: "/work",
  executionCount: 0,
  createdAt: "2024-01-01T00:00:00Z",
  lastActivity: "2024-01-01T00:00:00Z",
}

const registerWorkTree = vi.fn()
const unregisterWorkTree = vi.fn()
vi.mock("@/contexts/useGitWorkTree", () => ({
  useGitWorkTree: () => ({
    registerWorkTree,
    unregisterWorkTree,
    activeWorkTree: null,
    workTrees: [],
    setActiveWorkTree: vi.fn(),
    resetWorkTrees: vi.fn(),
    invalidateGitFileTree: vi.fn(),
    treeVersion: 0,
    activeWorkTreeId: null,
  }),
}))

const URL = "https://github.com/acme/infra.git"
const OUTPUTS = { clone_path: "/work/infra", repo_owner: "acme", repo_name: "infra" }

/** What git:clone answers for URL. */
const CLONED: Result<"git:clone"> = {
  status: "success",
  absolutePath: "/work/infra",
  relativePath: "infra",
  fileCount: 12,
  ref: "main",
  hasCommits: true,
  outputs: OUTPUTS,
}

const CHECKOUT_OUTPUTS = { clone_path: "/home/me/infra", repo_owner: "acme", repo_name: "infra" }

/** What git:local-repo answers for a checkout the user already has. */
const CHECKOUT: Result<"git:local-repo"> = {
  status: "success",
  absolutePath: "/home/me/infra",
  relativePath: "/home/me/infra",
  fileCount: 42,
  remoteUrl: URL,
  ref: "main",
  refType: "branch",
  commitSha: "abc123",
  hasCommits: true,
  outputs: CHECKOUT_OUTPUTS,
}

/** A `clone` event for a repository cloned from URL. */
const SAVED_CLONE = {
  status: "ready",
  source: "clone",
  form: { gitUrl: URL, ref: "", repoPath: "", localPath: "", repoDir: "" },
  result: {
    fileCount: 12,
    absolutePath: "/work/infra",
    relativePath: "infra",
    ref: "main",
    hasCommits: true,
  },
  localInfo: null,
  outputs: OUTPUTS,
}

/** Answer every channel the block calls; `localRepo` answers git:local-repo. */
function mockIpc(localRepo: Handler<"git:local-repo"> = () => CHECKOUT) {
  testApi = makeTestApi({
    "git:local-repo": localRepo,
    "git:clone": () => CLONED,
    "session:get": () => SESSION,
    "github:orgs": () => [],
    "session:record-event": () => ({ ok: true }),
    "native:set-theme": () => ({ ok: true }),
  })
}

/** The payload of each `clone` event sent to the main process, oldest first. */
const recorded = () =>
  testApi
    .callsTo("session:record-event")
    .filter((event) => event.kind === "clone")
    .map((event) => {
      expect(event).toMatchObject({ sessionId: "s1", blockId: "test-clone" })
      return event.payload
    })

/** The git:local-repo calls, by their parameters. */
const localRepoCalls = () => testApi.callsTo("git:local-repo")

/** Reads the outputs the block published. */
function OutputsProbe() {
  const { blockOutputs } = useRunbookContext()
  return (
    <div data-testid="published-outputs">
      {JSON.stringify(blockOutputs["test_clone"]?.values ?? {})}
    </div>
  )
}

const publishedOutputs = () =>
  JSON.parse(screen.getByTestId("published-outputs").textContent || "{}")

/** A session whose history says the GitClone block was left as `saved`. */
function Session({
  saved,
  others = [],
  children,
}: {
  saved?: unknown
  /** What the history says of other blocks */
  others?: SavedBlockState[]
  children: ReactNode
}) {
  const blockStates: SavedBlockState[] = [
    ...(saved === undefined
      ? []
      : [{ blockId: "test-clone", kind: "clone" as const, payload: saved }]),
    ...others,
  ]
  return (
    <ApiProvider api={testApi.api}>
      <IpcSessionHistoryProvider sessionId="s1" blockStates={blockStates}>
        <TestWrapper>
          {children}
          <OutputsProbe />
          <RunbookProgressProbe />
        </TestWrapper>
      </IpcSessionHistoryProvider>
    </ApiProvider>
  )
}

function renderGitClone(saved?: unknown, props: Record<string, unknown> = {}) {
  return render(
    <Session saved={saved}>
      <GitClone id="test-clone" {...props} />
    </Session>,
  )
}

/** Let the restore check's git:local-repo call settle. */
const settle = () =>
  act(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, 50)
      }),
  )

beforeEach(() => {
  registerWorkTree.mockReset()
  unregisterWorkTree.mockReset()
  mockIpc()
})

describe("GitClone in a session", () => {
  it("starts from the repository it had, published and in the workspace, and records nothing", async () => {
    renderGitClone(SAVED_CLONE)

    expect(screen.getByText("Clone complete")).toBeInTheDocument()
    await waitFor(() => expect(publishedOutputs()).toEqual(OUTPUTS))
    await waitFor(() =>
      expect(registerWorkTree).toHaveBeenCalledWith(
        expect.objectContaining({ id: "test-clone", localPath: "/work/infra", repoUrl: URL }),
      ),
    )
    // The check only inspects the directory: it registers nothing.
    await waitFor(() => expect(localRepoCalls()).toEqual([{ path: "/work/infra" }]))
    await settle()

    expect(screen.getByText("Clone complete")).toBeInTheDocument()
    expect(recorded()).toEqual([])
  })

  it("starts over, and says why, when the repository is no longer on disk", async () => {
    mockIpc(() => ({ status: "fail", error: "no such directory" }))

    renderGitClone(SAVED_CLONE)

    expect(await screen.findByText("This block's repository is gone")).toBeInTheDocument()
    expect(
      screen.getByText(/The repository at \/work\/infra is gone: no such directory/),
    ).toBeInTheDocument()
    expect(screen.queryByText("Clone complete")).not.toBeInTheDocument()
    expect(publishedOutputs()).toEqual({})
    expect(unregisterWorkTree).toHaveBeenCalledWith("test-clone")
    // The form comes back filled in as it was for that repository.
    expect(screen.getByPlaceholderText("https://github.com/org/repo.git")).toHaveValue(URL)
  })

  it("stays green on the branch a pull request block in the session opened", async () => {
    mockIpc(() => ({ ...CHECKOUT, ref: "runbook/1796280818" }))

    render(
      <Session
        saved={SAVED_CLONE}
        others={[
          {
            blockId: "pr",
            kind: "pull-request",
            payload: {
              status: "created",
              result: {
                prUrl: "https://github.com/acme/infra/pull/88",
                prNumber: 88,
                branchName: "runbook/1796280818",
              },
              outputs: {},
            },
          },
        ]}
      >
        <GitClone id="test-clone" />
      </Session>,
    )
    await waitFor(() => expect(localRepoCalls()).toEqual([{ path: "/work/infra" }]))
    await settle()

    expect(screen.queryByText(/This repository is on/)).not.toBeInTheDocument()
    expect(screen.getByText("Clone complete")).toBeInTheDocument()
  })

  it("still turns red on a branch another repository's pull request opened", async () => {
    mockIpc(() => ({ ...CHECKOUT, ref: "runbook/1796280818" }))

    render(
      <Session
        saved={SAVED_CLONE}
        others={[
          {
            blockId: "pr",
            kind: "pull-request",
            payload: {
              status: "created",
              result: {
                prUrl: "https://github.com/acme/app/pull/3",
                prNumber: 3,
                branchName: "runbook/1796280818",
              },
              outputs: {},
            },
          },
        ]}
      >
        <GitClone id="test-clone" />
      </Session>,
    )

    expect(
      await screen.findByText("This repository is on runbook/1796280818, not main"),
    ).toBeInTheDocument()
  })

  it("turns red, and leaves the repository alone, when it is on another branch than the session saved", async () => {
    mockIpc(() => ({ ...CHECKOUT, ref: "feature-x" }))

    renderGitClone(SAVED_CLONE)

    expect(await screen.findByText("This repository is on feature-x, not main")).toBeInTheDocument()
    expect(screen.getByRole("alert")).toHaveTextContent("git checkout main")
    // Still the repository the session had: published, nothing switched or recorded.
    expect(screen.getByText("Clone complete")).toBeInTheDocument()
    expect(publishedOutputs()).toEqual(OUTPUTS)
    expect(localRepoCalls()).toEqual([{ path: "/work/infra" }])
    expect(recorded()).toEqual([])
    expect(screen.getByTestId("test-clone").className).toContain("bg-destructive-muted")
  })

  it("says the repository is no longer on the saved branch when it has none checked out", async () => {
    mockIpc(() => ({ ...CHECKOUT, ref: "" }))

    renderGitClone(SAVED_CLONE)

    expect(await screen.findByText("This repository is no longer on main")).toBeInTheDocument()
  })

  it("stays green on the branch the session saved", async () => {
    renderGitClone(SAVED_CLONE)
    await waitFor(() => expect(localRepoCalls()).toHaveLength(1))
    await settle()

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.getByTestId("test-clone").className).toContain("bg-success-muted")
  })

  it.each([
    { ref: "main", progress: "1/1" },
    { ref: "feature-x", progress: "0/1" },
  ])(
    "counts as a step of the runbook, $progress done when the repository is on $ref",
    async ({ ref, progress }) => {
      mockIpc(() => ({ ...CHECKOUT, ref }))
      renderGitClone(SAVED_CLONE)
      await waitFor(() => expect(localRepoCalls()).toHaveLength(1))
      await settle()

      expect(screen.getByTestId("runbook-progress")).toHaveTextContent(progress)
    },
  )

  it("drops the branch warning when the user starts over", async () => {
    mockIpc(() => ({ ...CHECKOUT, ref: "feature-x" }))
    renderGitClone(SAVED_CLONE)
    await screen.findByText("This repository is on feature-x, not main")

    fireEvent.click(screen.getByRole("button", { name: /Clone again/ }))

    expect(screen.queryByText(/This repository is on/)).not.toBeInTheDocument()
    expect(screen.getByTestId("test-clone").className).not.toContain("bg-destructive-muted")
  })

  it("keeps the repository when the check itself fails", async () => {
    mockIpc(() => {
      throw new Error("IPC channel closed")
    })

    renderGitClone(SAVED_CLONE)
    await waitFor(() => expect(localRepoCalls()).toHaveLength(1))
    await settle()

    expect(screen.getByText("Clone complete")).toBeInTheDocument()
    expect(publishedOutputs()).toEqual(OUTPUTS)
    expect(unregisterWorkTree).not.toHaveBeenCalled()
  })

  it("starts over when the history says the user gave the repository up", async () => {
    renderGitClone({ status: "none" }, { prefilledUrl: URL })
    await settle()

    expect(screen.queryByText("Clone complete")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: /^Clone$/i })).toBeInTheDocument()
    expect(screen.queryByText("This block's repository is gone")).not.toBeInTheDocument()
    expect(localRepoCalls()).toEqual([])
    expect(publishedOutputs()).toEqual({})
  })

  it("says the repository is no longer a git repository when the check gives no reason", async () => {
    mockIpc(() => ({ status: "fail" }))

    renderGitClone(SAVED_CLONE)

    expect(
      await screen.findByText(
        /The repository at \/work\/infra is gone: it is no longer a git repository/,
      ),
    ).toBeInTheDocument()
  })

  it("ignores a check that comes back after Clone again", async () => {
    const user = userEvent.setup()
    const checks = testApi.hold("git:local-repo")
    renderGitClone(SAVED_CLONE)
    await waitFor(() => expect(localRepoCalls()).toHaveLength(1))

    await user.click(screen.getByRole("button", { name: /Clone again/i }))
    await user.click(screen.getByRole("button", { name: /^Clone$/i }))
    await screen.findByText("Clone complete")
    await act(async () => checks[0]!.resolve({ status: "fail", error: "no such directory" }))

    expect(screen.getByText("Clone complete")).toBeInTheDocument()
    expect(screen.queryByText("This block's repository is gone")).not.toBeInTheDocument()
    expect(publishedOutputs()).toEqual(OUTPUTS)
    expect(unregisterWorkTree).toHaveBeenCalledTimes(1)
  })

  it("records an empty repository only once it has a default branch, on that branch", async () => {
    const user = userEvent.setup()
    // A clone of an empty repo: no commits, so no branch either. main sends
    // the branch HEAD names, or "" when it can't read one.
    testApi.handle("git:clone", () => ({ ...CLONED, ref: "", hasCommits: false }))
    testApi.handle("git:init-default-branch", () => ({ branch: "trunk" }))
    renderGitClone(undefined, { prefilledUrl: URL })
    const clone = screen.getByRole("button", { name: /^Clone$/i })
    await waitFor(() => expect(clone).toBeEnabled(), { timeout: 2000 })

    await user.click(clone)
    await screen.findByText("This repository has no commits yet")
    await settle()
    // Its outputs are held back, and so is its place in the history.
    expect(recorded()).toEqual([])

    await user.clear(screen.getByLabelText("Default branch name"))
    await user.type(screen.getByLabelText("Default branch name"), "trunk")
    await user.click(screen.getByRole("button", { name: "Create default branch" }))

    await waitFor(() => expect(recorded()).toHaveLength(1))
    expect(recorded()[0]).toEqual({
      ...SAVED_CLONE,
      result: { ...SAVED_CLONE.result, ref: "trunk", hasCommits: true },
    })
  })

  it("records a clone made after a local checkout without the checkout's details", async () => {
    const user = userEvent.setup()
    renderGitClone(undefined, {
      source: "local",
      prefilledRepoDir: "/home/me/infra",
      prefilledUrl: URL,
    })
    const confirm = screen.getByRole("button", { name: /Use This Repo/i })
    await waitFor(() => expect(confirm).toBeEnabled(), { timeout: 2000 })
    await user.click(confirm)
    await screen.findByText("Using local checkout")
    await user.click(screen.getByRole("button", { name: /Stop using this repo/i }))

    await user.click(screen.getByRole("tab", { name: "Clone from remote" }))
    const clone = screen.getByRole("button", { name: /^Clone$/i })
    await waitFor(() => expect(clone).toBeEnabled(), { timeout: 2000 })
    await user.click(clone)
    await screen.findByText("Clone complete")

    await waitFor(() => expect(recorded()).toHaveLength(3))
    expect(recorded()[2]).toMatchObject({ status: "ready", source: "clone", localInfo: null })
  })

  it("records a clone with the form, the result and the outputs, and Clone again as none", async () => {
    const user = userEvent.setup()
    renderGitClone(undefined, { prefilledUrl: URL })
    const clone = screen.getByRole("button", { name: /^Clone$/i })
    await waitFor(() => expect(clone).toBeEnabled(), { timeout: 2000 })

    await user.click(clone)
    await screen.findByText("Clone complete")

    await waitFor(() => expect(recorded()).toHaveLength(1))
    expect(recorded()[0]).toEqual(SAVED_CLONE)

    await user.click(screen.getByRole("button", { name: /Clone again/i }))

    await waitFor(() => expect(recorded()).toHaveLength(2))
    expect(recorded()[1]).toEqual({ status: "none" })
  })

  it("records a local checkout with what git:local-repo reported, and Stop using this repo as none", async () => {
    const user = userEvent.setup()
    renderGitClone(undefined, { source: "local", prefilledRepoDir: "/home/me/infra" })
    const confirm = screen.getByRole("button", { name: /Use This Repo/i })
    await waitFor(() => expect(confirm).toBeEnabled(), { timeout: 2000 })

    await user.click(confirm)
    await screen.findByText("Using local checkout")

    await waitFor(() => expect(recorded()).toHaveLength(1))
    expect(recorded()[0]).toEqual({
      status: "ready",
      source: "local",
      form: { gitUrl: "", ref: "", repoPath: "", localPath: "", repoDir: "/home/me/infra" },
      result: {
        fileCount: 42,
        absolutePath: "/home/me/infra",
        relativePath: "/home/me/infra",
        ref: "main",
        hasCommits: true,
      },
      // Only the fields the history keeps: not the status or the outputs again.
      localInfo: {
        absolutePath: "/home/me/infra",
        relativePath: "/home/me/infra",
        fileCount: 42,
        remoteUrl: URL,
        ref: "main",
        refType: "branch",
        commitSha: "abc123",
        hasCommits: true,
      },
      outputs: CHECKOUT_OUTPUTS,
    })

    await user.click(screen.getByRole("button", { name: /Stop using this repo/i }))

    await waitFor(() => expect(recorded()).toHaveLength(2))
    expect(recorded()[1]).toEqual({ status: "none" })
  })

  it("starts a restored local checkout on the local source, with its remote shown", async () => {
    renderGitClone({
      ...SAVED_CLONE,
      source: "local",
      form: { gitUrl: "", ref: "", repoPath: "", localPath: "", repoDir: "/home/me/infra" },
      result: { fileCount: 42, absolutePath: "/home/me/infra", relativePath: "/home/me/infra" },
      localInfo: {
        absolutePath: "/home/me/infra",
        relativePath: "/home/me/infra",
        fileCount: 42,
        remoteUrl: URL,
        ref: "main",
        refType: "branch",
        commitSha: "abc123",
        hasCommits: true,
      },
      outputs: CHECKOUT_OUTPUTS,
    })

    expect(screen.getByText("Using local checkout")).toBeInTheDocument()
    expect(screen.getByText(URL)).toBeInTheDocument()
    await waitFor(() =>
      expect(registerWorkTree).toHaveBeenCalledWith(
        expect.objectContaining({ id: "test-clone", localPath: "/home/me/infra" }),
      ),
    )
    await settle()
    expect(recorded()).toEqual([])
  })
})
