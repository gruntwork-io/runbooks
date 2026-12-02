import { describe, it, expect } from "vitest"
import { render, screen } from "@testing-library/react"
import { PRResultDisplay } from "../components/PRResult"
import { PR_PROVIDERS } from "../providers"
import type { PRResult } from "../types"

function renderResult(cfg: (typeof PR_PROVIDERS)["github"], result: PRResult) {
  return render(
    <PRResultDisplay
      noun={cfg.noun}
      refSymbol={cfg.refSymbol}
      result={result}
      status="success"
      pushError={null}
      changeSummary={null}
      changes={{
        changes: [],
        totalChanges: 0,
        tooManyChanges: false,
        isLoading: false,
        fetchFileDiff: async () => {},
      }}
      changedFilesExpanded={false}
      onPush={() => {}}
      onCreateAnother={() => {}}
    />,
  )
}

describe("PRResultDisplay", () => {
  it("says a new pull request was opened", () => {
    renderResult(PR_PROVIDERS.github, {
      prUrl: "https://github.com/acme/infra/pull/42",
      prNumber: 42,
      branchName: "runbook/1",
    })
    expect(screen.getByText(/PR #\s*42 opened successfully/)).toBeInTheDocument()
    expect(screen.queryByText(/was already open/)).not.toBeInTheDocument()
  })

  it.each([
    [PR_PROVIDERS.github, "PR #20 updated", "pull request"],
    [PR_PROVIDERS.gitlab, "MR !20 updated", "merge request"],
  ])("says the %s already open from the branch was updated, not opened", (cfg, heading, lower) => {
    const { container } = renderResult(cfg, {
      prUrl: "https://example.com/acme/infra/20",
      prNumber: 20,
      branchName: "runbook/1",
      alreadyOpen: true,
    })
    expect(container.textContent).toContain(heading)
    expect(container.textContent).not.toContain("opened successfully")
    expect(
      screen.getByText(
        `A ${lower} from this branch was already open, so the commits were pushed to it instead of opening a new one. Its title, description and labels were left as they are.`,
      ),
    ).toBeInTheDocument()
  })
})
