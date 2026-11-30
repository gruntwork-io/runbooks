import { describe, expect, it } from "bun:test"
import { labelsOf } from "@runbooks/blocks-core/contract"
import { registryProblems, resolveNode } from "@runbooks/blocks-core/registry"
import { configErrors } from "@runbooks/core/document/document"
import { parseRunbook } from "@runbooks/core/document/parse"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import {
  formOf,
  gitHubPullRequest,
  gitLabMergeRequest,
  gitPullRequest,
  type GitPullRequestProps,
  instructionOf,
} from "./block.ts"

const REGISTRY = {
  ...TOY_REGISTRY,
  GitPullRequest: gitPullRequest,
  GitHubPullRequest: gitHubPullRequest,
  GitLabMergeRequest: gitLabMergeRequest,
}
const CLONE = '<Clone id="infra" url="https://github.com/acme/infra" />\n\n'

const parse = (runbook: string) =>
  parseRunbook(runbook, REGISTRY, { file: "/rb/runbook.mdx", appVersion: "0.31.0" })
const errorsOf = (runbook: string) => configErrors(parse(runbook)).map((e) => e.message)

/** The block a tag resolves to, and its props as the parser decoded them. */
const blockOf = (tag: string) => {
  const parsed = parse(`${CLONE}<${tag} id="pr" title="Open" repository="infra" />`)
  if (parsed._tag !== "Parsed") throw new Error(`${tag} did not parse`)
  const node = parsed.document.blocks.find((b) => b.id === "pr")
  const block = node && resolveNode(REGISTRY, node)?.block
  if (node?.props === undefined || block === undefined) throw new Error(`${tag} has no block`)
  return { block, props: node.props as GitPullRequestProps }
}

describe("GitHubPullRequest and GitLabMergeRequest", () => {
  it("are GitPullRequest, in a registry with nothing wrong", () => {
    expect(registryProblems(REGISTRY)).toEqual([])
    expect(blockOf("GitHubPullRequest").block).toBe(gitPullRequest)
    expect(blockOf("GitLabMergeRequest").block).toBe(gitPullRequest)
  })

  it("lock the provider: GitHub's pull request, GitLab's merge request", () => {
    expect(blockOf("GitHubPullRequest").props.provider).toBe("github")
    expect(blockOf("GitLabMergeRequest").props.provider).toBe("gitlab")
  })

  it("say the provider's words for the run, from the props they lock (R2)", () => {
    const words = (tag: string) => {
      const { block, props } = blockOf(tag)
      return block.class === "task" ? labelsOf(block, props, new Map()) : undefined
    }
    expect(words("GitHubPullRequest")).toEqual({
      run: "Create Pull Request",
      running: "Creating Pull Request...",
    })
    expect(words("GitLabMergeRequest")).toEqual({
      run: "Create Merge Request",
      running: "Creating Merge Request...",
    })
  })

  it("name the form's fields and the instruction for the provider", () => {
    const { props } = blockOf("GitLabMergeRequest")
    expect(
      formOf(props)
        .fields.map((f) => f.name)
        .slice(0, 2),
    ).toEqual(["MRTitle", "MRDescription"])
    expect(JSON.stringify(instructionOf(props))).toContain("glab mr create")
    expect(JSON.stringify(instructionOf(blockOf("GitHubPullRequest").props))).toContain(
      "gh pr create",
    )
  })

  it("refuse a provider the author sets, naming GitPullRequest", () => {
    expect(
      errorsOf(
        `${CLONE}<GitLabMergeRequest id="pr" title="Open" repository="infra" provider="github" />`,
      ),
    ).toEqual([
      "<GitLabMergeRequest> sets `provider` itself. Remove the prop, or use <GitPullRequest>.",
    ])
  })

  it("need a title and a repository, as GitPullRequest does", () => {
    expect(errorsOf(`${CLONE}<GitHubPullRequest id="pr" repository="infra" />`)).toEqual([
      "<GitHubPullRequest> needs the `title` prop.",
    ])
    expect(errorsOf(`${CLONE}<GitLabMergeRequest id="pr" title="Open" />`)).toEqual([
      expect.stringMatching(
        /^the `repository` prop of <GitLabMergeRequest>: name the block that clones the repository/,
      ),
    ])
  })
})
