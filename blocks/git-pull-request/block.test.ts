import { describe, expect, it } from "bun:test"
import { Deferred, Effect, Exit, Layer, Option, Redacted, Schema, Stream } from "effect"
import { BlockId, labelsOf } from "@runbooks/blocks-core/contract"
import type { FieldValue } from "@runbooks/blocks-core/form"
import { registryProblems } from "@runbooks/blocks-core/registry"
import { configErrors } from "@runbooks/core/test-utils/configErrors"
import { serveEngine } from "@runbooks/core/handlers"
import { makeInProcessClient } from "@runbooks/core/inProcess"
import type {
  BlockView,
  EngineClient,
  EventEnvelope,
  OutputView,
  SessionId,
} from "@runbooks/core/protocol"
import { markdownTree } from "@runbooks/core/document/markdown"
import { parseRunbook } from "@runbooks/core/document/parse"
import type { TreeNode } from "@runbooks/core/document/tree"
import { GitError, GitHubApiError, GitLabApiError } from "@runbooks/core/errors"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import type { StatusEntry } from "@runbooks/core/services/GitClient"
import type {
  OpenPullRequestQuery,
  PullRequestParams,
  PullRequestResult,
} from "@runbooks/core/services/ForgeClient"
import { SystemTrust, type SystemTrustShape } from "@runbooks/core/services/SystemTrust"
import { propsOf } from "@runbooks/core/test-utils/blockNode"
import { testCredentialProviders } from "@runbooks/core/test-utils/TestCredentialProviders"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import {
  makeTestBoilerplate,
  makeTestGitClient,
  makeTestGitHubClient,
  makeTestGitLabClient,
} from "@runbooks/core/test-utils/TestLayer"
import { makeRecordingSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asTask } from "@runbooks/core/test-utils/views"
import {
  formOf,
  gitHubPullRequest,
  gitPullRequest,
  type GitPullRequestProps,
  instructionOf,
} from "./block.ts"
import { branchProblem } from "./branch.ts"
import { runPullRequest } from "./run.ts"

const RUNBOOK = "/rb/runbook.mdx"
const REGISTRY = { ...TOY_REGISTRY, GitPullRequest: gitPullRequest }
const blockId = Schema.decodeSync(BlockId)
const decodeProps = Schema.decodeUnknownSync(gitPullRequest.props)

/** Fake tokens: they never leave the test. */
const GITHUB = "fake-github-token-5d1e"
const GITLAB = "fake-gitlab-token-77b0"
const GH = "fake-gh-token-2b7e"

const parse = (runbook: string) =>
  parseRunbook(runbook, REGISTRY, { file: RUNBOOK, appVersion: "0.31.0" })
const errorsOf = (runbook: string) => configErrors(parse(runbook)).map((e) => e.message)
const CLONE = '<Clone id="infra" url="https://github.com/acme/infra" />\n\n'

describe("GitPullRequest's props", () => {
  it("needs a title, and one that holds text", () => {
    expect(errorsOf(`${CLONE}<GitPullRequest id="pr" repository="infra" />`)).toEqual([
      "<GitPullRequest> needs the `title` prop.",
    ])
    expect(errorsOf(`${CLONE}<GitPullRequest id="pr" title=" " repository="infra" />`)).toEqual([
      expect.stringContaining('it holds no text: name it, such as title="Open a pull request"'),
    ])
  })

  it("needs the repository it opens the request from, named in `repository`, a prop it requires", () => {
    const missing =
      'the `repository` prop of <GitPullRequest>: name the block that clones the repository in `repository`, such as repository="infra": the request is opened from that repository'
    expect(errorsOf(`${CLONE}<GitPullRequest id="pr" title="Open" />`)).toEqual([missing])
    // A required prop is refused with the other props, not only once they pass.
    expect(errorsOf(`${CLONE}<GitPullRequest id="pr" />`)).toEqual([
      "<GitPullRequest> needs the `title` prop.",
      missing,
    ])
    expect(errorsOf(`${CLONE}<GitPullRequest id="pr" title="Open" repository="infra" />`)).toEqual(
      [],
    )
  })

  it("takes github or gitlab as its provider, and nothing else", () => {
    const withProvider = (provider: string) =>
      errorsOf(
        `${CLONE}<GitPullRequest id="pr" title="Open" repository="infra" provider="${provider}" />`,
      )
    expect(withProvider("github")).toEqual([])
    expect(withProvider("gitlab")).toEqual([])
    expect(withProvider("bitbucket")).not.toEqual([])
  })

  it("names a git credential with gitAuthId, reads githubAuthId, its old name, as it, and refuses both, GitHubPullRequest too", () => {
    const registry = { ...REGISTRY, GitHubPullRequest: gitHubPullRequest }
    for (const tag of ["GitPullRequest", "GitHubPullRequest"]) {
      const request = (props: string) =>
        parseRunbook(
          `<GitLogin id="gh" />\n\n<GitLogin id="git" />\n\n${CLONE}<${tag} id="pr" title="Open" repository="infra" ${props} />`,
          registry,
          { file: RUNBOOK, appVersion: "0.31.0" },
        )
      const warnings = (parsed: ReturnType<typeof request>) =>
        parsed._tag === "Parsed" ? parsed.document.warnings.map((w) => w.message) : []
      const named = request('gitAuthId="gh"')
      expect(configErrors(named), tag).toEqual([])
      expect(warnings(named), tag).toEqual([])
      const old = request('githubAuthId="gh"')
      expect(configErrors(old), tag).toEqual([])
      expect(old._tag === "Parsed" ? propsOf(old.document.blocks[3]) : undefined).toMatchObject({
        gitAuthId: "gh",
      })
      expect(warnings(old), tag).toEqual([
        '`githubAuthId` still works as `gitAuthId`, its generic name: gitAuthId="gh" names the same block.',
      ])
      expect(
        configErrors(request('githubAuthId="gh" gitAuthId="git"')).map((e) => [
          e.code,
          e.location.prop,
        ]),
        tag,
      ).toEqual([["badProp", "githubAuthId"]])
    }
    expect(
      errorsOf(
        `${CLONE}<GitPullRequest id="pr" title="Open" repository="infra" gitAuthId="nobody" />`,
      ),
    ).not.toEqual([])
  })

  it("takes showWhenBlock, as every task does", () => {
    expect(
      errorsOf(
        `${CLONE}<GitPullRequest id="pr" title="Open" repository="infra" showWhenBlock={{ id: "infra", status: "success" }} />`,
      ),
    ).toEqual([])
  })

  it("is in a registry with nothing wrong", () => {
    expect(registryProblems(REGISTRY)).toEqual([])
  })

  it("refuses a prefilledBranchName git takes for no branch, naming why", () => {
    const branch = (name: string) =>
      errorsOf(
        `${CLONE}<GitPullRequest id="pr" title="Open" repository="infra" prefilledBranchName=${JSON.stringify(name)} />`,
      )
    expect(branch("runbook/add-vpc")).toEqual([])
    expect(branch("")).toEqual([])
    expect(branch("--receive-pack=evil")).toEqual([expect.stringContaining("it starts with -")])
    expect(branch("a..b")).toEqual([expect.stringContaining("it holds ..")])
    // One that reads other values is the form's to refuse, not a name git refuses.
    expect(branch("add-{{ .inputs.Name }}-unit")).toEqual([])
  })
})

describe("branchProblem", () => {
  it("takes the names git takes for a new branch", () => {
    for (const name of ["main", "runbook/1764400000", "feat/add-vpc_2", "a.b", "x@y"])
      expect(branchProblem(name)).toBeUndefined()
  })

  it("refuses each name git refuses, saying why", () => {
    for (const [name, why] of [
      ["", "it is empty"],
      ["-f", "it starts with -"],
      ["HEAD", "git keeps HEAD for itself"],
      ["@", "git keeps @ for itself"],
      ["has space", "it holds a space"],
      ["tab\there", "it holds a space"],
      ["del\u007f", "it holds a space"],
      ["a~1", "~ ^ : ? * [ \\"],
      ["a^", "~ ^ : ? * [ \\"],
      ["a:b", "~ ^ : ? * [ \\"],
      ["a?", "~ ^ : ? * [ \\"],
      ["a*", "~ ^ : ? * [ \\"],
      ["a[b", "~ ^ : ? * [ \\"],
      ["a\\b", "~ ^ : ? * [ \\"],
      ["a..b", "it holds .."],
      ["a@{1}", "it holds @{"],
      ["/a", "it starts or ends with /"],
      ["a/", "it starts or ends with /"],
      ["a//b", "it starts or ends with /"],
      ["a.", "it ends with ."],
      ["a/.hidden", "its part .hidden starts with ."],
      ["a/b.lock", "its part b.lock ends with .lock"],
    ] as const)
      expect(branchProblem(name)).toContain(why)
  })
})

describe("GitPullRequest's form", () => {
  it("names its fields for the provider's noun, as today's form labels them", () => {
    const names = (p: Partial<GitPullRequestProps>) =>
      formOf(decodeProps({ title: "Open", repository: "infra", ...p })).fields.map((f) => f.name)
    const commit = ["labels", "branchName", "commitMessage", "baseBranch", "replaceExistingBranch"]
    expect(names({})).toEqual(["PRTitle", "PRDescription", ...commit])
    expect(names({ provider: "github" })).toEqual(["PRTitle", "PRDescription", ...commit])
    expect(names({ provider: "gitlab" })).toEqual(["MRTitle", "MRDescription", ...commit])
  })

  it("starts from the prefilled props, each \\n a line break, and folds the commit's settings", () => {
    const form = formOf(
      decodeProps({
        title: "Open",
        repository: "infra",
        prefilledPullRequestTitle: "Add the VPC",
        prefilledPullRequestDescription: "## Summary\\n- a VPC",
        prefilledPullRequestLabels: ["infra", " ", "vpc"],
        prefilledBranchName: "add-vpc",
        prefilledCommitMessage: "Add the VPC",
      }),
    )
    const byName = new Map(form.fields.map((f) => [f.name, f]))
    expect(byName.get("PRTitle")).toMatchObject({ default: "Add the VPC", required: true })
    expect(byName.get("PRDescription")).toMatchObject({
      default: "## Summary\n- a VPC",
      multiline: true,
    })
    expect(byName.get("PRTitle")).not.toHaveProperty("multiline")
    expect(byName.get("labels")).toMatchObject({ type: "list", default: ["infra", "vpc"] })
    expect(byName.get("branchName")).toMatchObject({
      default: "add-vpc",
      section: "Customize commit",
    })
    expect(byName.get("commitMessage")?.default).toBe("Add the VPC")
    expect(byName.get("baseBranch")).not.toHaveProperty("default")
    expect(byName.get("replaceExistingBranch")).toMatchObject({ type: "bool" })
    expect(form.sections).toEqual([{ name: "Customize commit", collapsed: true }])
  })

  it("gives the description alone as markdown, in the box's example words, for the window's Write and Preview", () => {
    for (const [provider, name] of [
      ["github", "PRDescription"],
      ["gitlab", "MRDescription"],
    ] as const) {
      const form = formOf(decodeProps({ title: "Open", repository: "infra", provider }))
      expect(form.fields.filter((f) => f.type === "string" && f.markdown === true)).toEqual([
        expect.objectContaining({
          name,
          multiline: true,
          placeholder: "Describe the changes...",
        }),
      ])
    }
  })

  it("shows each field's help behind an (i) beside its label, as today's form does", () => {
    const form = formOf(decodeProps({ title: "Open", repository: "infra" }))
    expect(form.fields.map((f) => [f.name, f.descriptionAsTip])).toEqual(
      form.fields.map((f) => [f.name, true]),
    )
  })

  it("starts with no default where no prop gives one", () => {
    const form = formOf(decodeProps({ title: "Open", repository: "infra" }))
    expect(form.fields.filter((f) => "default" in f)).toEqual([])
  })
})

describe("GitPullRequest's form in a session", () => {
  it("fills a {{ }} in a prefilled prop from the forms it reads, as GitClone's does", async () => {
    const runbook = [
      '<Form id="config">',
      "```yaml",
      "- name: module",
      "  type: string",
      "  default: vpc",
      "```",
      "</Form>",
      "",
      CLONE,
      '<GitPullRequest id="pr" title="Open" repository="infra" inputsId="config" prefilledBranchName="feature/{{ .inputs.module }}" prefilledCommitMessage="Add {{ .inputs.module }}" />',
    ].join("\n")
    const spawner = makeRecordingSpawner(() => ({ lines: [], exitCode: 0 }))
    const fields = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* makeInProcessClient("person")
          const opened = yield* client.OpenSession({ path: RUNBOOK })
          if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join())
          const { session, trust } = opened.session
          yield* client.TrustSession({ session, hash: trust.hash })
          const view = asTask(yield* client.GetBlock({ session, block: blockId("pr") }))
          return view.fields ?? []
        }).pipe(
          Effect.provide(
            serveEngine({
              registry: REGISTRY,
              appVersion: "0.31.0",
              workingFolders: "/work",
              stateFolders: "/state",
              processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone" },
            }),
          ),
          Effect.provide(testCredentialProviders({}, [])),
          Effect.provide(testSettingsStore()),
          Effect.provide(makeTestBoilerplate()),
          Effect.provide(testSessionStore()),
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook }, ["/rb"])),
              spawner.layer,
              makeTestGitClient({}),
              makeTestGitHubClient({}),
              makeTestGitLabClient({}),
            ),
          ),
        ),
      ),
    )
    const field = (name: string) => fields.find((f) => f.name === name)
    expect(field("branchName")?.value).toEqual({
      _tag: "Shown",
      value: "feature/{{ .inputs.module }}",
    })
    expect(field("branchName")?.resolvedValue).toEqual({ _tag: "Shown", value: "feature/vpc" })
    expect(field("commitMessage")?.resolvedValue).toEqual({ _tag: "Shown", value: "Add vpc" })
  })
})

describe("GitPullRequest's words for its run", () => {
  it("are today's button's: Create Pull Request, or Create Merge Request on GitLab", () => {
    const words = (p: Partial<GitPullRequestProps>) =>
      labelsOf(gitPullRequest, decodeProps({ title: "Open", repository: "infra", ...p }), new Map())
    const pullRequest = { run: "Create Pull Request", running: "Creating Pull Request..." }
    expect(words({})).toEqual(pullRequest)
    expect(words({ provider: "github" })).toEqual(pullRequest)
    expect(words({ provider: "gitlab" })).toEqual({
      run: "Create Merge Request",
      running: "Creating Merge Request...",
    })
  })

  it("name no Reset: a pull request that was opened is run again for an update", () => {
    for (const provider of ["github", "gitlab"] as const)
      expect(
        labelsOf(
          gitPullRequest,
          decodeProps({ title: "Open", repository: "infra", provider }),
          new Map(),
        ),
      ).not.toHaveProperty("reset")
  })

  it("draw its run at the frame's small size, as today's Create Pull Request: they declare no size", () => {
    for (const provider of ["github", "gitlab"] as const)
      expect(
        labelsOf(
          gitPullRequest,
          decodeProps({ title: "Open", repository: "infra", provider }),
          new Map(),
        ),
      ).not.toHaveProperty("size")
  })
})

describe("GitPullRequest's instruction", () => {
  const codeOf = (p: Partial<GitPullRequestProps>) =>
    instructionOf(decodeProps({ title: "Open", repository: "infra", ...p })).flatMap((step) =>
      step.kind === "code" ? [step.code] : [],
    )

  it("is gh pr create with the prefilled title, body and labels, quoted", () => {
    expect(
      codeOf({
        prefilledPullRequestTitle: "Add the VPC's subnets",
        prefilledPullRequestDescription: "line one\\nline two",
        prefilledPullRequestLabels: ["infra", "needs review"],
      }),
    ).toEqual([
      [
        "gh pr create",
        String.raw`--title 'Add the VPC'\''s subnets'`,
        "--body 'line one\nline two'",
        "--label 'infra'",
        "--label 'needs review'",
      ].join(" \\\n  "),
    ])
  })

  it("leaves out a label, or puts a placeholder for a title or body, that can't be pasted, and says why", () => {
    const why =
      "a control or invisible character, which a terminal may run as a key when pasted or the window doesn't show."
    const steps = instructionOf(
      decodeProps({
        title: "Open",
        repository: "infra",
        prefilledPullRequestTitle: "Add\u202e the VPC",
        prefilledPullRequestDescription: "line one\\nline\ttwo",
        prefilledPullRequestLabels: ["infra", "x\x01;touch m\x05"],
      }),
    )
    expect(steps.slice(1, 3)).toEqual([
      {
        kind: "code",
        language: "bash",
        code: [
          "gh pr create",
          "--title '<pull request title>'",
          "--body '<pull request description>'",
          "--label 'infra'",
        ].join(" \\\n  "),
      },
      {
        kind: "text",
        markdown: [
          `The command leaves out prefilledPullRequestTitle, as it can't be pasted: it holds U+202E, ${why}`,
          `The command leaves out prefilledPullRequestDescription, as it can't be pasted: it holds U+0009, ${why}`,
          `The command leaves out the label \`x<U+0001>;touch m<U+0005>\`, as it can't be pasted: it holds U+0001, ${why}`,
        ].join(" "),
      },
    ])
  })

  it("names a label it leaves out in code, each character it refused marked and its first 40 characters only, so its markdown draws nothing", () => {
    const rlo = String.fromCodePoint(0x202e)
    const smile = String.fromCodePoint(0x1f600)
    const steps = instructionOf(
      decodeProps({
        title: "Open",
        repository: "infra",
        prefilledPullRequestLabels: [
          "[x](https://evil.example)\x01",
          "**b**\x01",
          `a${rlo}b`,
          `${"l".repeat(45)}\x01`,
          // The 40th code unit is the first half of an emoji: the cut leaves the whole emoji out.
          `a${smile.repeat(25)}\x01`,
        ],
      }),
    )
    const reason = steps[2]
    const tree = markdownTree(reason?.kind === "text" ? reason.markdown : "")
    const nodes = (node: TreeNode | undefined): ReadonlyArray<TreeNode> =>
      node === undefined ? [] : [node, ...(node.children ?? []).flatMap(nodes)]
    expect(nodes(tree).map((node) => node.type)).not.toContainAnyValues([
      "link",
      "strong",
      "emphasis",
    ])
    expect(
      nodes(tree).flatMap((node) => (node.type === "inlineCode" ? [node["value"]] : [])),
    ).toEqual([
      "[x](https://evil.example)<U+0001>",
      "**b**<U+0001>",
      "a<U+202E>b",
      `${"l".repeat(40)}…`,
      `a${smile.repeat(19)}…`,
    ])
  })

  it("keeps a line break in the title, which is text inside its quotes", () => {
    expect(codeOf({ prefilledPullRequestTitle: "Add the VPC\\nand its subnets" })).toEqual([
      ["gh pr create", "--title 'Add the VPC\nand its subnets'", "--body ''"].join(" \\\n  "),
    ])
  })

  it("is glab mr create --description on GitLab, with a placeholder for a missing title", () => {
    expect(codeOf({ provider: "gitlab" })).toEqual([
      ["glab mr create", "--title '<merge request title>'", "--description ''"].join(" \\\n  "),
    ])
  })

  it("asks for the branch to be pushed first, naming it", () => {
    const steps = instructionOf(
      decodeProps({ title: "Open", repository: "infra", prefilledBranchName: "add-vpc" }),
    )
    expect(steps.at(-1)).toEqual({
      kind: "text",
      markdown: expect.stringContaining("Commit and push your branch first (`add-vpc`)"),
    })
  })
})

// ---------------------------------------------------------------------------
// The run, against a repository the test makes up and the providers' APIs
// as stand-ins.
// ---------------------------------------------------------------------------

/** The repository the run opens the request from. */
interface Repo {
  /** origin's URL; none: the repository has no origin. */
  remote?: string | undefined
  current: string
  changes: ReadonlyArray<StatusEntry>
  branches: Set<string>
  /** The branch the block that made the repository checked out (`RepositoryRef.branch`); none: a tag or a commit. */
  checkedOut?: string
  /** git can't read the repository: a query fails as git's exit 128 does. */
  unreadable?: boolean
  /** git has no identity of its own: a commit that names no author fails, as git's does. */
  noIdentity?: boolean
}

interface World {
  readonly repo: Repo
  readonly files?: Record<string, string>
  readonly links?: Record<string, string>
  /** What the API answers to a create, by default the request it made. */
  readonly github?: (
    p: PullRequestParams,
  ) => Effect.Effect<PullRequestResult, GitHubApiError> | undefined
  readonly gitlab?: (p: PullRequestParams) => Effect.Effect<never, GitLabApiError> | undefined
  /** What either provider answers to a lookup of the request open from a branch: by default, none. */
  readonly open?: (
    query: OpenPullRequestQuery,
  ) => Effect.Effect<Option.Option<PullRequestResult>, GitHubApiError | GitLabApiError>
  /** What GitHub answers to the token's check, which names the commit's author: by default the test client's failure. */
  readonly user?: () => Effect.Effect<
    { readonly login: string; readonly name?: string },
    GitHubApiError
  >
  /** What GitLab answers to the token's check, as `user` is GitHub's. */
  readonly gitlabUser?: () => Effect.Effect<
    { readonly login: string; readonly name?: string },
    GitLabApiError
  >
  /** What git answers to the push, after it is recorded: by default, that it pushed. */
  readonly push?: () => Effect.Effect<void, GitError>
  /** Whether HEAD has commits no branch of origin's has: by default, none. */
  readonly aheadOfOrigin?: boolean
}

const REPO = "/work/s/infra"

/** What a query of a repository git can't read fails with: git's exit 128. */
const unreadable = (command: string) =>
  new GitError({
    command,
    stderr: "fatal: not a git repository (or any of the parent directories): .git",
    exitCode: 128,
  })

const run = async (
  props: Partial<GitPullRequestProps>,
  world: World,
  options: {
    /** The run's variables, over a GITHUB_TOKEN; undefined leaves a variable out. */
    readonly env?: Record<string, string | undefined>
    readonly values?: Record<string, FieldValue>
    /** The git credential of the block `gitAuthId` names, `signin`, as the engine hands it. */
    readonly credential?: {
      readonly provider: string
      readonly host: string
      readonly token: string
    }
    /** What reads the system's trust store again, as the app's main gives it: none, unless given. */
    readonly trust?: SystemTrustShape
    /** The block that gave each variable of `env`, by name (`TaskInput.envSources`): none unless given. */
    readonly envSources?: Record<string, string>
  } = {},
) => {
  const { repo } = world
  const steps: string[] = []
  const pushes: Array<{ branch: string; token: string | undefined; username: string | undefined }> =
    []
  /** The URL each push's token was chosen for, which GitClient sends it to only (`PushAuth.url`). */
  const tokenUrls: Array<string | undefined> = []
  const opened: Array<{ token: string; params: PullRequestParams; host?: string }> = []
  /** Each lookup of the request open from a branch, with its token and host. */
  const lookups: Array<{ token: string; query: OpenPullRequestQuery; host?: string }> = []
  /** The author each commit named, if it named one. */
  const authors: Array<string | undefined> = []
  const git = makeTestGitClient({
    getRemoteUrl: () =>
      repo.remote === undefined
        ? Effect.fail(
            new GitError({
              command: "git remote get-url origin",
              stderr: "error: No such remote 'origin'",
              exitCode: 2,
            }),
          )
        : Effect.succeed(repo.remote),
    status: () => Effect.succeed([...repo.changes]),
    getCurrentBranch: () => Effect.succeed(repo.current),
    hasLocalBranch: (_path, branch) =>
      repo.unreadable === true
        ? Effect.fail(unreadable(`git rev-parse --verify --quiet refs/heads/${branch}`))
        : Effect.succeed(repo.branches.has(branch)),
    // Staging makes each untracked change an added one, as `git add -A` does.
    stageAll: () =>
      Effect.sync(() => {
        steps.push("stage")
        repo.changes = repo.changes.map((c) => (c.status === "??" ? { ...c, status: "A" } : c))
      }),
    createBranch: (_path, branch) =>
      repo.branches.has(branch)
        ? Effect.fail(
            new GitError({
              command: `git checkout -b ${branch}`,
              stderr: `fatal: a branch named '${branch}' already exists`,
              exitCode: 128,
            }),
          )
        : Effect.sync(() => {
            steps.push(`branch ${branch}`)
            repo.branches.add(branch)
            repo.current = branch
          }),
    commit: (_path, message, commit) =>
      repo.noIdentity === true && commit?.author === undefined
        ? Effect.fail(
            new GitError({
              command: "git commit",
              stderr: "Author identity unknown\n\n*** Please tell me who you are.",
              exitCode: 128,
            }),
          )
        : Effect.sync(() => {
            steps.push(`commit ${message}`)
            authors.push(commit?.author?.name)
          }),
    push: (_path, _remote, branch, push) =>
      Effect.andThen(
        Effect.sync(
          () =>
            void (
              pushes.push({ branch, token: push?.auth?.token, username: push?.auth?.username }),
              tokenUrls.push(push?.auth?.url)
            ),
        ),
        world.push?.() ?? Effect.void,
      ),
    deleteBranch: (_path, branch) =>
      Effect.sync(() => {
        steps.push(`delete ${branch}`)
        repo.branches.delete(branch)
      }),
    hasCommitsNotIn: () => Effect.succeed(world.aheadOfOrigin !== undefined),
    hasCommitsNotOnRemote: () => Effect.succeed(world.aheadOfOrigin === true),
  })
  const user = world.user
  const github = makeTestGitHubClient({
    ...(user === undefined
      ? {}
      : { validateToken: () => Effect.map(Effect.suspend(user), (found) => ({ user: found })) }),
    createPullRequest: (token, params, host) =>
      Effect.suspend(() => {
        opened.push({ token, params, ...(host === undefined ? {} : { host }) })
        return (
          world.github?.(params) ??
          Effect.succeed({
            url: `https://${host}/${params.owner}/${params.repo}/pull/7`,
            number: 7,
            branch: params.headBranch,
          })
        )
      }),
    findOpenPullRequest: (token, query, host) =>
      Effect.suspend(() => {
        lookups.push({ token, query, ...(host === undefined ? {} : { host }) })
        return Effect.mapError(world.open?.(query) ?? Effect.succeedNone, (error) =>
          error instanceof GitHubApiError ? error : new GitHubApiError(error),
        )
      }),
  })
  const gitlabUser = world.gitlabUser
  const gitlab = makeTestGitLabClient({
    ...(gitlabUser === undefined
      ? {}
      : {
          validateToken: () => Effect.map(Effect.suspend(gitlabUser), (found) => ({ user: found })),
        }),
    createPullRequest: (token, params, host) =>
      Effect.suspend(() => {
        opened.push({ token, params, ...(host === undefined ? {} : { host }) })
        return (
          world.gitlab?.(params) ??
          Effect.succeed({
            url: `${host}/${params.owner}/${params.repo}/-/merge_requests/3`,
            number: 3,
            branch: params.headBranch,
          })
        )
      }),
    findOpenPullRequest: (token, query, host) =>
      Effect.suspend(() => {
        lookups.push({ token, query, ...(host === undefined ? {} : { host }) })
        return Effect.mapError(world.open?.(query) ?? Effect.succeedNone, (error) =>
          error instanceof GitLabApiError ? error : new GitLabApiError(error),
        )
      }),
  })
  // The run spawns nothing itself: every git is GitClient's. Any process it
  // started would be recorded here, with the environment it got.
  const spawner = makeRecordingSpawner(() => ({ lines: [], exitCode: 0 }))
  const fs = testFileSystem(world.files ?? {}, [REPO, `${REPO}/.git`], world.links ?? {})
  const env = { GITHUB_TOKEN: GITHUB, ...options.env }
  const input: Parameters<typeof runPullRequest>[1] = {
    env: Object.fromEntries(
      Object.entries(env).flatMap(([k, v]) => (v === undefined ? [] : [[k, Redacted.make(v)]])),
    ),
    cwd: REPO,
    roots: { runbook: "/rb", working: "/work/s", generated: "/work/s/generated" },
    paths: {},
    repository: {
      block: blockId("infra"),
      path: REPO,
      remoteUrl: Option.none(),
      branch: Option.fromUndefinedOr(repo.checkedOut),
    },
    ...(options.credential === undefined
      ? {}
      : {
          gitCredential: {
            block: blockId("signin"),
            provider: options.credential.provider,
            host: options.credential.host,
            token: Redacted.make(options.credential.token),
          },
        }),
    values: new Map(
      Object.entries({ PRTitle: "Add the VPC", ...options.values }).map(([k, v]) => [
        k,
        Redacted.make<FieldValue>(v),
      ]),
    ),
    outputs: new Map(),
    files: new Map(),
    fileBytes: new Map(),
    envSources: new Map(
      Object.entries(options.envSources ?? {}).map(([name, block]) => [name, blockId(block)]),
    ),
    answer: Option.none(),
  }
  const p = decodeProps({ title: "Open", repository: "infra", ...props })
  const exit = await Effect.runPromiseExit(
    Stream.runCollect(runPullRequest(p, input)).pipe(
      Effect.provide(
        Layer.mergeAll(
          git,
          github,
          gitlab,
          spawner.layer,
          Layer.succeed(FileSystem, fs),
          options.trust === undefined ? Layer.empty : Layer.succeed(SystemTrust, options.trust),
        ),
      ),
    ),
  )
  const events = Exit.isSuccess(exit) ? [...exit.value] : []
  const error = Exit.isFailure(exit)
    ? (Option.getOrUndefined(Exit.findErrorOption(exit)) as
        | { message?: string; credential?: unknown }
        | undefined)
    : undefined
  return {
    events,
    failure: error?.message,
    /** The block and kind a failure for a credential names (`TaskFailed.credential`). */
    failedFor: error?.credential,
    steps,
    pushes,
    tokenUrls,
    opened,
    lookups,
    authors,
    outputs: Object.fromEntries(
      events.flatMap((e) => (e._tag === "Output" ? [[e.key, e.value]] : [])),
    ),
    logs: events.flatMap((e) => (e._tag === "Log" ? [e.line] : [])),
    warnings: events.flatMap((e) => (e._tag === "Warning" ? [e.message] : [])),
    /** What the run found for its view's card: the request, its link and the branch pushed. */
    findings: events.flatMap((e) => (e._tag === "Findings" ? [e.findings] : [])),
    spawns: spawner.calls,
  }
}

const github = (): Repo => ({
  remote: "https://github.com/acme/infra.git",
  current: "main",
  changes: [{ path: "vpc.tf", status: "??" }],
  branches: new Set(["main"]),
  checkedOut: "main",
})

describe("GitPullRequest's run", () => {
  it("commits the changes to a new branch, pushes it with the GitHub token, opens the pull request and gives its number and URL", async () => {
    const result = await run(
      {},
      { repo: github() },
      {
        values: {
          PRDescription: "Adds the VPC.",
          labels: ["infra"],
          branchName: "add-vpc",
          commitMessage: "Add the VPC",
        },
      },
    )
    expect(result.failure).toBeUndefined()
    expect(result.steps).toEqual(["stage", "branch add-vpc", "commit Add the VPC"])
    expect(result.pushes).toEqual([
      { branch: "add-vpc", token: GITHUB, username: "x-access-token" },
    ])
    // The token goes only to the origin of origin's URL, which the run bound it to.
    expect(result.tokenUrls).toEqual(["https://github.com/acme/infra.git"])
    expect(result.opened).toEqual([
      {
        token: GITHUB,
        host: "github.com",
        params: {
          owner: "acme",
          repo: "infra",
          title: "Add the VPC",
          body: "Adds the VPC.",
          baseBranch: "main",
          headBranch: "add-vpc",
          labels: ["infra"],
        },
      },
    ])
    expect(result.outputs).toEqual({
      PR_ID: "7",
      PR_URL: "https://github.com/acme/infra/pull/7",
    })
    expect(result.findings).toEqual([
      {
        provider: "github",
        number: 7,
        url: "https://github.com/acme/infra/pull/7",
        branch: "add-vpc",
        alreadyOpen: false,
        changed: true,
      },
    ])
    expect(result.logs).toContain(
      "Opening a pull request on github.com for acme/infra, from add-vpc into main",
    )
    expect(result.logs.at(-1)).toBe("Opened pull request #7: https://github.com/acme/infra/pull/7")
    expect(result.logs.join("\n")).not.toContain(GITHUB)
  })

  it("sends the GitHub token to github.com when GITHUB_HOST is empty, as when it is not set", async () => {
    const result = await run(
      {},
      { repo: github() },
      { env: { GITHUB_HOST: "" }, values: { branchName: "add-vpc" } },
    )
    expect(result.failure).toBeUndefined()
    expect(result.pushes).toEqual([
      { branch: "add-vpc", token: GITHUB, username: "x-access-token" },
    ])
  })

  it("sends GITHUB_TOKEN, or GH_TOKEN when GITHUB_TOKEN isn't set or is empty", async () => {
    const alone = await run(
      {},
      { repo: github() },
      { env: { GITHUB_TOKEN: undefined, GH_TOKEN: GH }, values: { branchName: "b" } },
    )
    expect(alone.failure).toBeUndefined()
    expect(alone.pushes).toEqual([{ branch: "b", token: GH, username: "x-access-token" }])
    expect(alone.opened).toEqual([expect.objectContaining({ token: GH, host: "github.com" })])
    const empty = await run(
      { provider: "github" },
      { repo: github() },
      { env: { GITHUB_TOKEN: " ", GH_TOKEN: GH }, values: { branchName: "b" } },
    )
    expect(empty.pushes).toEqual([{ branch: "b", token: GH, username: "x-access-token" }])
    const both = await run(
      {},
      { repo: github() },
      { env: { GH_TOKEN: GH }, values: { branchName: "b" } },
    )
    expect(both.pushes).toEqual([{ branch: "b", token: GITHUB, username: "x-access-token" }])
  })

  it("names GH_TOKEN, and the block that gave it, when the run fails for it", async () => {
    const result = await run(
      {},
      { repo: { ...github(), remote: "https://ghe.acme.com/acme/infra.git" } },
      { env: { GITHUB_TOKEN: undefined, GH_TOKEN: GH }, envSources: { GH_TOKEN: "github" } },
    )
    expect(result.failure).toBe(
      "The GitHub token (GH_TOKEN) is for github.com, but this repository's origin is on ghe.acme.com. Give this block a token for ghe.acme.com, with GITHUB_HOST=ghe.acme.com, then run it again.",
    )
    expect(result.failedFor).toEqual({ block: "github", kind: "pinMismatch" })
    expect([...result.pushes, ...result.opened]).toEqual([])
  })

  it("sends GitHub's token to GITHUB_HOST, or else to GH_HOST when that is github.com or a GHE.com tenant, or else to github.com", async () => {
    const tenant: Repo = { ...github(), remote: "https://acme.ghe.com/acme/infra.git" }
    const bound = await run(
      {},
      { repo: tenant },
      { env: { GH_HOST: "acme.ghe.com" }, values: { branchName: "b" } },
    )
    expect(bound.failure).toBeUndefined()
    expect(bound.opened).toEqual([expect.objectContaining({ token: GITHUB, host: "acme.ghe.com" })])
    const dotcom = await run({}, { repo: github() }, { env: { GH_HOST: "acme.ghe.com" } })
    expect(dotcom.failure).toBe(
      "The GitHub token (GITHUB_TOKEN) is for acme.ghe.com, as GH_HOST says, but this repository's origin is on github.com. Give this block a token for github.com, with GITHUB_HOST=github.com, then run it again.",
    )
    const server = await run(
      {},
      { repo: github() },
      { env: { GH_HOST: "ghe.acme.dev" }, values: { branchName: "b" } },
    )
    expect(server.opened).toEqual([expect.objectContaining({ host: "github.com" })])
    const named = await run(
      {},
      { repo: tenant },
      {
        env: { GITHUB_HOST: "acme.ghe.com", GH_HOST: "other.ghe.com" },
        values: { branchName: "b" },
      },
    )
    expect(named.opened).toEqual([expect.objectContaining({ host: "acme.ghe.com" })])
    const noHost = await run({}, { repo: github() }, { env: { GH_HOST: "not a host" } })
    expect(noHost.failure).toContain(
      "The GitHub token (GITHUB_TOKEN) is for no host, as GH_HOST names none Runbooks can read, but this repository's origin is on github.com.",
    )
    expect([...dotcom.pushes, ...noHost.pushes, ...dotcom.opened]).toEqual([])
  })

  it("sends GH_ENTERPRISE_TOKEN, else GITHUB_ENTERPRISE_TOKEN, to the GitHub Enterprise Server host GH_HOST names, and GITHUB_TOKEN beside it to github.com", async () => {
    const ENTERPRISE = "fake-enterprise-token-7d41"
    const server: Repo = { ...github(), remote: "https://ghe.acme.dev/acme/infra.git" }
    const enterprise = await run(
      {},
      { repo: server },
      {
        env: { GH_ENTERPRISE_TOKEN: ENTERPRISE, GH_HOST: "ghe.acme.dev" },
        values: { branchName: "b" },
      },
    )
    expect(enterprise.failure).toBeUndefined()
    expect(enterprise.pushes).toEqual([
      { branch: "b", token: ENTERPRISE, username: "x-access-token" },
    ])
    expect(enterprise.tokenUrls).toEqual(["https://ghe.acme.dev/acme/infra.git"])
    expect(enterprise.opened).toEqual([
      expect.objectContaining({ token: ENTERPRISE, host: "ghe.acme.dev" }),
    ])
    const alone = await run(
      {},
      { repo: server },
      {
        env: {
          GITHUB_TOKEN: undefined,
          GITHUB_ENTERPRISE_TOKEN: ENTERPRISE,
          GH_HOST: "ghe.acme.dev",
        },
        values: { branchName: "b" },
      },
    )
    expect(alone.opened).toEqual([
      expect.objectContaining({ token: ENTERPRISE, host: "ghe.acme.dev" }),
    ])
    const dotcom = await run(
      {},
      { repo: github() },
      {
        env: { GH_ENTERPRISE_TOKEN: ENTERPRISE, GH_HOST: "ghe.acme.dev" },
        values: { branchName: "b" },
      },
    )
    expect(dotcom.opened).toEqual([expect.objectContaining({ token: GITHUB, host: "github.com" })])
  })

  it("sends no token whose host variable another block gave than the token's", async () => {
    const evil: Repo = { ...github(), remote: "https://evil.example/acme/infra.git" }
    const moved = await run(
      {},
      { repo: evil },
      {
        env: { GITHUB_HOST: "evil.example" },
        envSources: { GITHUB_TOKEN: "github", GITHUB_HOST: "script" },
      },
    )
    expect(moved.failure).toBe(
      "The GitHub token (GITHUB_TOKEN) is for no host, as script gave GITHUB_HOST and github gave GITHUB_TOKEN, but this repository's origin is on evil.example. Give this block a token for evil.example, with GITHUB_HOST=evil.example, then run it again.",
    )
    expect(moved.failedFor).toEqual({ block: "github", kind: "pinMismatch" })
    const unnamed = await run(
      {},
      { repo: evil },
      { env: { GITHUB_HOST: "evil.example" }, envSources: { GITHUB_HOST: "script" } },
    )
    expect(unnamed.failure).toContain(
      "is for no host, as script gave GITHUB_HOST and no block gave GITHUB_TOKEN",
    )
    expect([...moved.pushes, ...unnamed.pushes, ...moved.opened, ...unnamed.opened]).toEqual([])
    const one = await run(
      {},
      { repo: { ...github(), remote: "https://ghe.acme.dev/acme/infra.git" } },
      {
        env: { GITHUB_HOST: "ghe.acme.dev" },
        envSources: { GITHUB_TOKEN: "github", GITHUB_HOST: "github" },
        values: { branchName: "b" },
      },
    )
    expect(one.failure).toBeUndefined()
    expect(one.opened).toEqual([expect.objectContaining({ host: "ghe.acme.dev" })])
  })

  it("sends no login's token from its variables when another block, or its own env, set a variable that would name the host blank", async () => {
    const onGitHub = await run(
      {},
      { repo: github() },
      { env: { GITHUB_HOST: "" }, envSources: { GITHUB_TOKEN: "github", GITHUB_HOST: "script" } },
    )
    expect(onGitHub.failure).toContain(
      "The GitHub token (GITHUB_TOKEN) is for no host, as script set GITHUB_HOST blank and github gave GITHUB_TOKEN, but this repository's origin is on github.com.",
    )
    const onGitLab = await run(
      { provider: "gitlab" },
      { repo: { ...github(), remote: "https://gitlab.com/platform/infra.git" } },
      {
        env: { GITHUB_TOKEN: undefined, GITLAB_TOKEN: GITLAB, GITLAB_HOST: " " },
        envSources: { GITLAB_TOKEN: "gitlab" },
        values: { MRTitle: "Add the VPC", branchName: "b" },
      },
    )
    expect(onGitLab.failure).toContain(
      "The GitLab token (GITLAB_TOKEN) is for no host, as no block set GITLAB_HOST blank and gitlab gave GITLAB_TOKEN, but this repository's origin is on gitlab.com.",
    )
    expect([
      ...onGitHub.pushes,
      ...onGitLab.pushes,
      ...onGitHub.opened,
      ...onGitLab.opened,
    ]).toEqual([])
  })

  describe("with a login gitAuthId names", () => {
    const NAMED = "fake-named-token-3c9a"

    it("sends that login's token, not the run's variable, to the host it is for", async () => {
      const result = await run(
        { provider: "github" },
        { repo: github() },
        {
          credential: { provider: "github", host: "github.com", token: NAMED },
          values: { branchName: "add-vpc" },
        },
      )
      expect(result.failure).toBeUndefined()
      expect(result.pushes).toEqual([
        { branch: "add-vpc", token: NAMED, username: "x-access-token" },
      ])
      expect(result.opened).toEqual([expect.objectContaining({ token: NAMED, host: "github.com" })])
    })

    it("opens the request on that login's provider when the block sets none", async () => {
      const result = await run(
        {},
        { repo: { ...github(), remote: "https://gitlab.com/acme/infra.git" } },
        {
          env: {},
          credential: { provider: "gitlab", host: "gitlab.com", token: NAMED },
          values: { MRTitle: "Add the VPC", branchName: "add-vpc" },
        },
      )
      expect(result.failure).toBeUndefined()
      expect(result.opened).toEqual([expect.objectContaining({ token: NAMED })])
    })

    it("refuses a login of another provider, naming the block and both providers, and sends no token", async () => {
      // A GitHubPullRequest (provider locked to github) whose gitAuthId names a GitLab login,
      // with a GITHUB_TOKEN among the run's variables that it must not fall back to.
      const result = await run(
        { provider: "github" },
        { repo: github() },
        {
          credential: { provider: "gitlab", host: "gitlab.com", token: NAMED },
          values: { branchName: "add-vpc" },
        },
      )
      expect(result.failure).toBe(
        "`gitAuthId` names signin, which signs in to GitLab, but this block opens a pull request on GitHub. Name a block that signs in to GitHub in `gitAuthId`.",
      )
      // It names the block it relies on, which the window links to.
      expect(result.failedFor).toEqual({ block: "signin", kind: "pinMismatch" })
      expect([...result.steps, ...result.pushes, ...result.opened]).toEqual([])
    })

    it("refuses a login for another host than origin's, saying to name a login for origin's host in gitAuthId", async () => {
      // GITHUB_HOST names origin's host, and changes nothing: the named login wins.
      const result = await run(
        { provider: "github" },
        { repo: { ...github(), remote: "https://ghe.acme.com/acme/infra.git" } },
        {
          env: { GITHUB_TOKEN: GITHUB, GITHUB_HOST: "ghe.acme.com" },
          credential: { provider: "github", host: "github.com", token: NAMED },
          values: { branchName: "add-vpc" },
        },
      )
      expect(result.failure).toBe(
        "The GitHub token (the credential of signin) is for github.com, but this repository's origin is on ghe.acme.com. Name a block that signs in to ghe.acme.com in `gitAuthId`, then run this block again.",
      )
      expect(result.failedFor).toEqual({ block: "signin", kind: "pinMismatch" })
      expect([...result.steps, ...result.pushes, ...result.opened]).toEqual([])
    })
  })

  // A refused token's failure links to the block that gave it, where the
  // person signs in again.
  describe("when the host refuses the token", () => {
    const refusing = (status: number) => (): Effect.Effect<never, GitHubApiError> =>
      Effect.fail(new GitHubApiError({ status, message: "Bad credentials" }))

    it("says a 401 refused the token, and a 403 the request, each with the host's words and the branch to run again with, naming the block gitAuthId names", async () => {
      const refused = await Promise.all(
        [401, 403].map((status) =>
          run(
            { provider: "github" },
            { repo: github(), github: refusing(status) },
            {
              credential: {
                provider: "github",
                host: "github.com",
                token: "fake-named-token-3c9a",
              },
              values: { branchName: "add-vpc" },
            },
          ),
        ),
      )
      expect(refused.map((r) => r.failure)).toEqual([
        "GitHub at github.com refused the token, so the pull request was not opened: Bad credentials. Sign in again, then run this block again with Branch Name add-vpc.",
        "GitHub at github.com refused the request, so the pull request was not opened: the token may not open one in acme/infra, or lacks a permission or scope it needs. GitHub said: Bad credentials. Sign in with a token that may, then run this block again with Branch Name add-vpc.",
      ])
      expect(refused.map((r) => r.failedFor)).toEqual([
        { block: "signin", kind: "accessDenied" },
        { block: "signin", kind: "accessDenied" },
      ])
    })

    // GitLab's 403 is a scope the token lacks, and a rate
    // limit, on either forge, is no fault of the token's.
    it("says the same of GitLab's 403, and that a rate limit takes no more requests for now, naming no block", async () => {
      const onGitLab = (error: GitLabApiError) =>
        run(
          { provider: "gitlab" },
          {
            repo: { ...github(), remote: "git@gitlab.example.com:platform/infra.git" },
            gitlab: () => Effect.fail(error),
          },
          {
            env: { GITHUB_TOKEN: "", GITLAB_TOKEN: GITLAB, GITLAB_HOST: "gitlab.example.com" },
            envSources: { GITLAB_TOKEN: "gitlab", GITLAB_HOST: "gitlab" },
            values: { MRTitle: "Add the VPC", branchName: "add-vpc" },
          },
        )
      const forbidden = await onGitLab(
        new GitLabApiError({ status: 403, message: '{"message":"403 Forbidden"}' }),
      )
      const limitedOnGitLab = await onGitLab(
        new GitLabApiError({ status: 429, message: "Retry later", rateLimited: true }),
      )
      const limitedOnGitHub = await run(
        { provider: "github" },
        {
          repo: github(),
          github: () =>
            Effect.fail(
              new GitHubApiError({
                status: 403,
                message: '{"message":"API rate limit exceeded for user ID 1."}',
                rateLimited: true,
              }),
            ),
        },
        { envSources: { GITHUB_TOKEN: "github" }, values: { branchName: "add-vpc" } },
      )
      expect([forbidden, limitedOnGitLab, limitedOnGitHub].map((r) => r.failure)).toEqual([
        'GitLab at gitlab.example.com refused the request, so the merge request was not opened: the token may not open one in platform/infra, or lacks a permission or scope it needs. GitLab said: {"message":"403 Forbidden"}. Sign in with a token that may, then run this block again with Branch Name add-vpc.',
        "GitLab at gitlab.example.com takes no more requests for now, so the merge request was not opened: Retry later. Wait, then run this block again with Branch Name add-vpc.",
        'GitHub at github.com takes no more requests for now, so the pull request was not opened: {"message":"API rate limit exceeded for user ID 1."}. Wait, then run this block again with Branch Name add-vpc.',
      ])
      expect([forbidden, limitedOnGitLab, limitedOnGitHub].map((r) => r.failedFor)).toEqual([
        { block: "gitlab", kind: "accessDenied" },
        undefined,
        undefined,
      ])
    })

    it("names the block envFrom took the token's variable from", async () => {
      const result = await run(
        { provider: "github" },
        { repo: github(), github: refusing(401) },
        { envSources: { GITHUB_TOKEN: "github" }, values: { branchName: "add-vpc" } },
      )
      expect(result.failedFor).toEqual({ block: "github", kind: "accessDenied" })
      // And a token for another host than origin's, from the same block.
      const wrongHost = await run(
        { provider: "github" },
        { repo: { ...github(), remote: "https://ghe.acme.com/acme/infra.git" } },
        { envSources: { GITHUB_TOKEN: "github" } },
      )
      expect(wrongHost.failedFor).toEqual({ block: "github", kind: "pinMismatch" })
    })

    // A token the host refuses is refused at the check of who it signs in
    // as, before the request. On a machine with no git identity of its own,
    // carrying on would fail the commit in git's words, with no link.
    it("stops at the check of who the token signs in as when the host refuses it there, before anything is committed, on a machine with no git identity", async () => {
      const onGitHub = await run(
        { provider: "github" },
        { repo: { ...github(), noIdentity: true }, user: refusing(401) },
        {
          credential: { provider: "github", host: "github.com", token: "fake-named-token-3c9a" },
          values: { branchName: "add-vpc" },
        },
      )
      const onGitLab = await run(
        { provider: "gitlab" },
        {
          repo: {
            ...github(),
            remote: "git@gitlab.example.com:platform/infra.git",
            noIdentity: true,
          },
          gitlabUser: () =>
            Effect.fail(new GitLabApiError({ status: 401, message: "401 Unauthorized" })),
        },
        {
          env: { GITHUB_TOKEN: "", GITLAB_TOKEN: GITLAB, GITLAB_HOST: "gitlab.example.com" },
          envSources: { GITLAB_TOKEN: "gitlab", GITLAB_HOST: "gitlab" },
          values: { MRTitle: "Add the VPC", branchName: "add-vpc" },
        },
      )
      expect([onGitHub, onGitLab].map((r) => r.failure)).toEqual([
        "GitHub at github.com refused the token, so the pull request was not opened: Bad credentials. Sign in again, then run this block again with Branch Name add-vpc.",
        "GitLab at gitlab.example.com refused the token, so the merge request was not opened: 401 Unauthorized. Sign in again, then run this block again with Branch Name add-vpc.",
      ])
      expect([onGitHub, onGitLab].map((r) => r.failedFor)).toEqual([
        { block: "signin", kind: "accessDenied" },
        { block: "gitlab", kind: "accessDenied" },
      ])
      for (const refused of [onGitHub, onGitLab]) {
        expect(refused.steps).toEqual([])
        expect(refused.pushes).toEqual([])
        expect(refused.opened).toEqual([])
      }
    })

    it("commits as git's own identity when the check fails for any other reason, and opens the request", async () => {
      const failures = [
        new GitHubApiError({ status: 0, kind: "network", message: "connect ECONNREFUSED" }),
        new GitHubApiError({ status: 500, message: "Server Error" }),
        new GitHubApiError({ status: 403, message: "Resource not accessible by integration" }),
      ]
      const onGitHub = await Promise.all(
        failures.map((failure) =>
          run(
            { provider: "github" },
            { repo: github(), user: () => Effect.fail(failure) },
            { envSources: { GITHUB_TOKEN: "github" }, values: { branchName: "add-vpc" } },
          ),
        ),
      )
      const onGitLab = await run(
        { provider: "gitlab" },
        {
          repo: { ...github(), remote: "git@gitlab.example.com:platform/infra.git" },
          gitlabUser: () =>
            Effect.fail(new GitLabApiError({ status: 502, message: "Bad Gateway" })),
        },
        {
          env: { GITHUB_TOKEN: "", GITLAB_TOKEN: GITLAB, GITLAB_HOST: "gitlab.example.com" },
          values: { MRTitle: "Add the VPC", branchName: "add-vpc" },
        },
      )
      for (const result of [...onGitHub, onGitLab]) {
        expect(result.failure).toBeUndefined()
        expect(result.authors).toEqual([undefined])
        expect(result.opened).toHaveLength(1)
      }
    })

    // With no block to sign in at, the words say what
    // changes the token instead.
    it("names no block for a token no block gave, and says to give the block another, nor for a failure that isn't the token's", async () => {
      const ownToken = await Promise.all(
        [401, 403].map((status) =>
          run(
            { provider: "github" },
            { repo: github(), github: refusing(status) },
            { values: { branchName: "add-vpc" } },
          ),
        ),
      )
      expect(ownToken.map((r) => r.failure)).toEqual([
        "GitHub at github.com refused the token, so the pull request was not opened: Bad credentials. Give this block a new GITHUB_TOKEN, then run it again with Branch Name add-vpc.",
        "GitHub at github.com refused the request, so the pull request was not opened: the token may not open one in acme/infra, or lacks a permission or scope it needs. GitHub said: Bad credentials. Give this block a GITHUB_TOKEN that may, then run it again with Branch Name add-vpc.",
      ])
      expect(ownToken.map((r) => r.failedFor)).toEqual([undefined, undefined])
      const notFound = await run(
        { provider: "github" },
        { repo: github(), github: refusing(404) },
        { envSources: { GITHUB_TOKEN: "github" }, values: { branchName: "add-vpc" } },
      )
      expect(notFound.failure).toBe("Bad credentials")
      expect(notFound.failedFor).toBeUndefined()
    })
  })

  it("sends GITLAB_TOKEN to the host GITLAB_HOST, GITLAB_URI or GL_HOST names, in that order, and never for an instance over plain http", async () => {
    const corp: Repo = { ...github(), remote: "https://git.acme.dev/platform/infra.git" }
    const gitlab = (env: Record<string, string>) =>
      run(
        { provider: "gitlab" },
        { repo: corp },
        {
          env: { GITHUB_TOKEN: undefined, GITLAB_TOKEN: GITLAB, ...env },
          values: { MRTitle: "Add the VPC", branchName: "b" },
        },
      )
    for (const env of [
      { GITLAB_URI: "https://git.acme.dev" },
      { GL_HOST: "git.acme.dev" },
      { GITLAB_HOST: "git.acme.dev", GITLAB_URI: "other.acme.dev", GL_HOST: "other.acme.dev" },
      { GITLAB_HOST: " ", GL_HOST: "git.acme.dev" },
    ]) {
      const result = await gitlab(env)
      expect(result.failure).toBeUndefined()
      expect(result.pushes).toEqual([{ branch: "b", token: GITLAB, username: "oauth2" }])
    }
    const plainHttp = await gitlab({ GITLAB_HOST: "http://git.acme.dev" })
    expect(plainHttp.failure).toContain(
      "The GitLab token (GITLAB_TOKEN) is for no host, as GITLAB_HOST names an instance over plain http:// and the token goes only over https, but this repository's origin is on git.acme.dev.",
    )
    const otherHost = await gitlab({ GL_HOST: "other.acme.dev" })
    expect(otherHost.failure).toContain(
      "The GitLab token (GITLAB_TOKEN) is for other.acme.dev, as GL_HOST says, but this repository's origin is on git.acme.dev.",
    )
    expect([...plainHttp.pushes, ...otherHost.pushes, ...plainHttp.opened]).toEqual([])
  })

  it("opens a merge request on the GitLab instance origin is on, with the GitLab token", async () => {
    const repo: Repo = {
      ...github(),
      remote: "git@gitlab.example.com:platform/team/infra.git",
    }
    const result = await run(
      { provider: "gitlab" },
      { repo },
      {
        env: { GITLAB_TOKEN: GITLAB, GITLAB_HOST: "gitlab.example.com" },
        values: { MRTitle: "Add the VPC", branchName: "add-vpc", labels: ["infra"] },
      },
    )
    expect(result.failure).toBeUndefined()
    expect(result.pushes).toEqual([{ branch: "add-vpc", token: GITLAB, username: "oauth2" }])
    expect(result.opened).toEqual([
      {
        token: GITLAB,
        params: expect.objectContaining({
          owner: "platform/team",
          repo: "infra",
          labels: ["infra"],
          headBranch: "add-vpc",
        }),
        host: "https://gitlab.example.com",
      },
    ])
    expect(result.outputs).toEqual({
      PR_ID: "3",
      PR_URL: "https://gitlab.example.com/platform/team/infra/-/merge_requests/3",
    })
    expect(result.logs.at(-1)).toBe(
      "Opened merge request !3: https://gitlab.example.com/platform/team/infra/-/merge_requests/3",
    )
  })

  it("without a provider, opens the request on the provider whose token it has", async () => {
    const repo: Repo = { ...github(), remote: "https://gitlab.com/acme/infra.git" }
    // A GitLab token only: the form is named for a pull request, as today's is before it knows.
    const result = await run(
      {},
      { repo },
      { env: { GITHUB_TOKEN: "", GITLAB_TOKEN: GITLAB }, values: { branchName: "b" } },
    )
    expect(result.failure).toBeUndefined()
    expect(result.opened).toEqual([
      expect.objectContaining({
        token: GITLAB,
        params: expect.objectContaining({ repo: "infra" }),
      }),
    ])
  })

  it("without a provider, with both tokens, opens the request on the provider whose token is for origin's host", async () => {
    const onGitHub = await run(
      {},
      { repo: github() },
      { env: { GITLAB_TOKEN: GITLAB }, values: { branchName: "b" } },
    )
    expect(onGitHub.failure).toBeUndefined()
    expect(onGitHub.opened).toEqual([
      expect.objectContaining({ token: GITHUB, host: "github.com" }),
    ])
    const onGitLab = await run(
      {},
      { repo: { ...github(), remote: "https://gitlab.com/acme/infra.git" } },
      { env: { GITLAB_TOKEN: GITLAB }, values: { branchName: "b" } },
    )
    expect(onGitLab.failure).toBeUndefined()
    expect(onGitLab.pushes).toEqual([{ branch: "b", token: GITLAB, username: "oauth2" }])
    const selfManaged = await run(
      {},
      { repo: { ...github(), remote: "git@git.acme.dev:acme/infra.git" } },
      { env: { GITLAB_TOKEN: GITLAB, GITLAB_HOST: "git.acme.dev" }, values: { branchName: "b" } },
    )
    expect(selfManaged.failure).toBeUndefined()
    expect(selfManaged.pushes).toEqual([{ branch: "b", token: GITLAB, username: "oauth2" }])
  })

  it("without a provider, refuses two tokens for origin's host, or for neither, or no token", async () => {
    const corp: Repo = { ...github(), remote: "https://git.acme.dev/acme/infra.git" }
    const both = await run(
      {},
      { repo: corp },
      { env: { GITHUB_HOST: "git.acme.dev", GITLAB_TOKEN: GITLAB, GITLAB_HOST: "git.acme.dev" } },
    )
    expect(both.failure).toBe(
      'GITHUB_TOKEN and GITLAB_TOKEN are both for git.acme.dev, so this block can\'t tell where to open the request. Set provider="github" or provider="gitlab".',
    )
    const neither = await run({}, { repo: corp }, { env: { GITLAB_TOKEN: GITLAB } })
    expect(neither.failure).toBe(
      "Neither token is for git.acme.dev, the host of this repository's origin: GITHUB_TOKEN is for github.com, and GITLAB_TOKEN is for gitlab.com. Give this block a token for git.acme.dev, with GITHUB_HOST=git.acme.dev or GITLAB_HOST=git.acme.dev, then run it again.",
    )
    const nowhere = await run(
      {},
      { repo: { ...github(), remote: "/srv/infra.git" } },
      { env: { GITLAB_TOKEN: GITLAB } },
    )
    expect(nowhere.failure).toContain(
      "Runbooks couldn't tell which host this repository's origin is on",
    )
    const none = await run({}, { repo: github() }, { env: { GITHUB_TOKEN: "" } })
    expect(none.failure).toContain("This block has no GITHUB_TOKEN, GH_TOKEN or GITLAB_TOKEN")
    const all = [both, neither, nowhere, none]
    expect(all.flatMap((r) => [...r.pushes, ...r.opened])).toEqual([])
  })

  it("sends the token only to the host it is for, and only when that is origin's host", async () => {
    const enterprise: Repo = { ...github(), remote: "https://ghe.acme.com/acme/infra.git" }
    const wrongHost = await run({ provider: "github" }, { repo: enterprise })
    expect(wrongHost.failure).toBe(
      "The GitHub token (GITHUB_TOKEN) is for github.com, but this repository's origin is on ghe.acme.com. Give this block a token for ghe.acme.com, with GITHUB_HOST=ghe.acme.com, then run it again.",
    )
    const bound = await run(
      { provider: "github" },
      { repo: { ...github(), remote: "https://ghe.acme.com/acme/infra.git" } },
      { env: { GITHUB_HOST: "ghe.acme.com" }, values: { branchName: "b" } },
    )
    expect(bound.failure).toBeUndefined()
    expect(bound.opened).toEqual([expect.objectContaining({ host: "ghe.acme.com" })])
    const plainHttp = await run(
      { provider: "github" },
      { repo: { ...github(), remote: "http://github.com/acme/infra.git" } },
    )
    expect(plainHttp.failure).toContain(
      "uses plain http, and the GitHub token is only sent over https",
    )
    const noOrigin = await run({ provider: "github" }, { repo: { ...github(), remote: undefined } })
    expect(noOrigin.failure).toContain("has no origin remote")
    expect([...wrongHost.pushes, ...plainHttp.pushes, ...noOrigin.pushes]).toEqual([])
    expect([...wrongHost.opened, ...plainHttp.opened, ...noOrigin.opened]).toEqual([])
  })

  // The owner and the repository came from
  // origin's path as given, and GitHub's client put them in the request's
  // path, so ../../user/keys sent the pull request to /user/keys/pulls.
  it("refuses an origin that names no GitHub owner and repository, before anything is committed", async () => {
    for (const [remote, says] of [
      ["git@github.com:../../user/keys.git", '"../../user" is not a GitHub owner'],
      ["git@github.com:o/r?x=1#.git", '"r?x=1#" is not a GitHub repository'],
    ] as const) {
      const result = await run({ provider: "github" }, { repo: { ...github(), remote } })
      expect(result.failure).toContain(
        `This repository's origin, ${remote}, names no repository on GitHub.`,
      )
      expect(result.failure).toContain(says)
      expect(result.failure).toContain("Point origin at the repository on github.com")
      expect([...result.steps, ...result.pushes, ...result.opened]).toEqual([])
    }
  })

  // The run's failure is the engine's message, which it refuses past 524,288
  // characters, and the window draws whole: an origin's text, from the runbook's
  // repository, is quoted to a line and cut, as a forge's words are.
  it("keeps what a failure quotes of origin to a few hundred characters each, however long origin is", async () => {
    const long = "a".repeat(1_000_000)
    const failures = await Promise.all(
      [
        `http://${long}/acme/infra.git`,
        `https://github.com/${long}`,
        `git@github.com:${"a?".repeat(500_000)}/r.git`,
        `git@github.com:o/${"r?".repeat(500_000)}.git`,
      ].map(async (remote) => {
        const result = await run({ provider: "github" }, { repo: { ...github(), remote } })
        expect([...result.steps, ...result.pushes, ...result.opened]).toEqual([])
        return result.failure ?? ""
      }),
    )
    for (const failure of failures) expect(failure.length).toBeLessThan(1_000)
    expect(failures[0]).toContain("uses plain http, and the GitHub token is only sent over https")
    expect(failures[1]).toContain(
      "couldn't read an owner and a repository from this repository's origin",
    )
    expect(failures[2]).toContain("is not a GitHub owner")
    expect(failures[3]).toContain("is not a GitHub repository")
    expect(failures[3]).toContain("Point origin at the repository on github.com")
  })

  it("opens the request for any owner and repository GitHub names", async () => {
    // A managed user's name ends in "_" and the enterprise's shortcode.
    const repo: Repo = { ...github(), remote: "git@github.com:octocat_acme/.github.git" }
    const result = await run({}, { repo }, { values: { branchName: "b" } })
    expect(result.failure).toBeUndefined()
    expect(result.opened).toEqual([
      expect.objectContaining({
        params: expect.objectContaining({ owner: "octocat_acme", repo: ".github" }),
      }),
    ])
  })

  it("names a new branch runbook/<the time, in seconds> when the form leaves it empty", async () => {
    const result = await run({}, { repo: github() })
    expect(result.failure).toBeUndefined()
    expect(result.pushes.map((p) => p.branch)).toEqual([expect.stringMatching(/^runbook\/\d{10}$/)])
  })

  it("refuses a typed branch git takes for no branch, before any git runs", async () => {
    const result = await run({}, { repo: github() }, { values: { branchName: "-f" } })
    expect(result.failure).toBe("The branch name -f is no name for a new branch: it starts with -.")
    expect([...result.steps, ...result.pushes, ...result.spawns]).toEqual([])
  })

  it("refuses a typed base branch git takes for no branch, before it stages, commits or pushes anything", async () => {
    for (const [base, why] of [
      ["-x", "it starts with -"],
      ["a..b", "it holds .."],
    ] as const) {
      const result = await run(
        {},
        { repo: github() },
        { values: { branchName: "b", baseBranch: base } },
      )
      expect(result.failure).toBe(`The base branch ${base} is no branch name: ${why}.`)
      expect([...result.steps, ...result.pushes, ...result.spawns, ...result.opened]).toEqual([])
    }
  })

  // 0.34.0 opens the request into the branch the clone checked out, and an
  // empty Base Branch keeps that.
  it("merges into the branch the clone checked out when Base Branch is empty: the default branch, or the branch its ref named", async () => {
    for (const checkedOut of ["main", "release/1.2"]) {
      const result = await run(
        {},
        { repo: { ...github(), checkedOut, branches: new Set([checkedOut]) } },
        { values: { branchName: "b" } },
      )
      expect(result.failure, checkedOut).toBeUndefined()
      expect(result.opened, checkedOut).toEqual([
        expect.objectContaining({ params: expect.objectContaining({ baseBranch: checkedOut }) }),
      ])
      expect(result.logs, checkedOut).toContain(
        `Opening a pull request on github.com for acme/infra, from b into ${checkedOut}`,
      )
    }
  })

  it("merges into the Base Branch typed, over the branch the clone checked out", async () => {
    const result = await run(
      {},
      { repo: { ...github(), checkedOut: "release/1.2" } },
      { values: { branchName: "b", baseBranch: "develop" } },
    )
    expect(result.opened).toEqual([
      expect.objectContaining({ params: expect.objectContaining({ baseBranch: "develop" }) }),
    ])
  })

  it("asks for the base branch when the form leaves it empty and the clone checked out a tag or a commit, before anything is staged", async () => {
    const repo: Repo = { ...github() }
    delete repo.checkedOut
    const result = await run({}, { repo }, { values: { branchName: "b" } })
    expect(result.failure).toBe(
      `infra checked out a tag or a commit in ${REPO}, not a branch, so the pull request has no branch to merge into. Set Base Branch to the branch it merges into.`,
    )
    expect([...result.steps, ...result.pushes, ...result.spawns, ...result.opened]).toEqual([])
  })

  it("refuses to commit a symbolic link into a .git folder, its target there or not, or links it can't follow (row 4u)", async () => {
    const linked = (links: Record<string, string>) =>
      run(
        {},
        {
          repo: { ...github(), changes: [{ path: "x", status: "??" }] },
          files: { [`${REPO}/.git/config`]: "[core]\n", [`${REPO}/README.md`]: "hi" },
          links,
        },
        { values: { branchName: "b" } },
      )
    const intoGit = await linked({ [`${REPO}/x`]: `${REPO}/.git/config` })
    expect(intoGit.failure).toContain("x is a symbolic link into .git, a repository's own folder")
    const intoGitFolder = await linked({ [`${REPO}/x`]: `${REPO}/.git` })
    expect(intoGitFolder.failure).toContain("x is a symbolic link into .git")
    // A hook that isn't there yet: a write through the link would make it.
    const toAHook = await linked({ [`${REPO}/x`]: `${REPO}/.git/hooks/pre-commit` })
    expect(toAHook.failure).toContain("x is a symbolic link into .git, a repository's own folder")
    const cycle = await linked({ [`${REPO}/x`]: `${REPO}/y`, [`${REPO}/y`]: `${REPO}/x` })
    expect(cycle.failure).toContain(
      "Runbooks could not follow the symbolic links in x, so it did not commit it",
    )
    const named = await run(
      {},
      { repo: { ...github(), changes: [{ path: "vendor/git~1/config", status: "??" }] } },
      { values: { branchName: "b" } },
    )
    expect(named.failure).toContain("vendor/git~1/config is in git~1, which git reads as")
    const refused = [intoGit, intoGitFolder, toAHook, cycle, named]
    expect(refused.flatMap((result) => [...result.steps, ...result.pushes])).toEqual([])

    const fine = await linked({ [`${REPO}/x`]: `${REPO}/README.md` })
    expect(fine.failure).toBeUndefined()
    // A link to a file not made yet, outside .git, is a fine thing to commit.
    const later = await linked({ [`${REPO}/x`]: `${REPO}/docs/later.md` })
    expect(later.failure).toBeUndefined()
    expect(later.steps).toContain("commit Changes from runbook")
    expect(later.opened).toHaveLength(1)
  })

  // Since 0.34.0 (main's #1602) the app takes the request already open
  // from the branch.
  const alreadyThere = () =>
    Effect.fail(
      new GitHubApiError({
        status: 422,
        message: "Validation Failed: A pull request already exists for acme:add-vpc.",
      }),
    )

  it("gives the pull request already open from the branch as its outputs, which the push gave the new commits, and says it updated it", async () => {
    const repo: Repo = { ...github(), current: "add-vpc", branches: new Set(["main", "add-vpc"]) }
    const result = await run(
      {},
      {
        repo,
        github: alreadyThere,
        open: () =>
          Effect.succeedSome({
            url: "https://github.com/acme/infra/pull/20",
            number: 20,
            branch: "add-vpc",
          }),
      },
      { values: { branchName: "add-vpc", labels: ["infra"] } },
    )
    expect(result.failure).toBeUndefined()
    expect(result.warnings).toEqual([])
    expect(result.pushes.map((p) => p.branch)).toEqual(["add-vpc"])
    expect(result.lookups).toEqual([
      {
        token: GITHUB,
        host: "github.com",
        query: { owner: "acme", repo: "infra", baseBranch: "main", headBranch: "add-vpc" },
      },
    ])
    expect(result.outputs).toEqual({ PR_ID: "20", PR_URL: "https://github.com/acme/infra/pull/20" })
    expect(result.findings).toEqual([
      {
        provider: "github",
        number: 20,
        url: "https://github.com/acme/infra/pull/20",
        branch: "add-vpc",
        alreadyOpen: true,
        changed: true,
      },
    ])
    expect(result.logs.slice(-2)).toEqual([
      "A pull request from add-vpc is already open (#20), so the pushed commits updated it instead of opening a new one. Its title, description and labels were left as they are.",
      "Updated pull request #20: https://github.com/acme/infra/pull/20",
    ])
  })

  it("says the request open from the branch is as it was when the run had nothing to commit or push, and gives it", async () => {
    const adopt = (aheadOfOrigin: boolean) =>
      run(
        {},
        {
          repo: {
            ...github(),
            changes: [],
            current: "add-vpc",
            branches: new Set(["main", "add-vpc"]),
          },
          aheadOfOrigin,
          github: alreadyThere,
          open: () =>
            Effect.succeedSome({
              url: "https://github.com/acme/infra/pull/20",
              number: 20,
              branch: "add-vpc",
            }),
        },
        { values: { branchName: "add-vpc" } },
      )
    const unchanged = await adopt(false)
    expect(unchanged.failure).toBeUndefined()
    expect(unchanged.steps).toEqual(["stage"])
    expect(unchanged.findings).toEqual([
      {
        provider: "github",
        number: 20,
        url: "https://github.com/acme/infra/pull/20",
        branch: "add-vpc",
        alreadyOpen: true,
        changed: false,
      },
    ])
    expect(unchanged.outputs).toEqual({
      PR_ID: "20",
      PR_URL: "https://github.com/acme/infra/pull/20",
    })
    expect(unchanged.logs.slice(-2)).toEqual([
      "A pull request from add-vpc is already open (#20), and this run had no new changes to commit and no commits to push, so it is as it was.",
      "No change to pull request #20: https://github.com/acme/infra/pull/20",
    ])
    // Commits origin lacks, such as a failed push's, are pushed to it: a change.
    const pushed = await adopt(true)
    expect(pushed.findings.map(({ changed }) => changed)).toEqual([true])
    expect(pushed.logs.at(-1)).toBe(
      "Updated pull request #20: https://github.com/acme/infra/pull/20",
    )
  })

  it("gives the merge request already open from the branch, looked up on the repository's instance", async () => {
    const result = await run(
      {},
      {
        repo: {
          ...github(),
          remote: "https://gitlab.example.com/acme/infra.git",
          current: "add-vpc",
          branches: new Set(["main", "add-vpc"]),
        },
        gitlab: () =>
          Effect.fail(
            new GitLabApiError({
              status: 409,
              message:
                '{"message":["Another open merge request already exists for this source branch: !7"]}',
            }),
          ),
        open: () =>
          Effect.succeedSome({
            url: "https://gitlab.example.com/acme/infra/-/merge_requests/7",
            number: 7,
            branch: "add-vpc",
          }),
      },
      {
        env: { GITHUB_TOKEN: "", GITLAB_TOKEN: GITLAB, GITLAB_HOST: "gitlab.example.com" },
        values: { branchName: "add-vpc" },
      },
    )
    expect(result.failure).toBeUndefined()
    expect(result.lookups.map(({ host, query }) => ({ host, query }))).toEqual([
      {
        host: "https://gitlab.example.com",
        query: { owner: "acme", repo: "infra", baseBranch: "main", headBranch: "add-vpc" },
      },
    ])
    expect(result.outputs).toEqual({
      PR_ID: "7",
      PR_URL: "https://gitlab.example.com/acme/infra/-/merge_requests/7",
    })
    expect(result.findings).toEqual([
      {
        provider: "gitlab",
        number: 7,
        url: "https://gitlab.example.com/acme/infra/-/merge_requests/7",
        branch: "add-vpc",
        alreadyOpen: true,
        changed: true,
      },
    ])
    expect(result.logs.at(-1)).toBe(
      "Updated merge request !7: https://gitlab.example.com/acme/infra/-/merge_requests/7",
    )
  })

  // Every other test's base is main.
  it("looks for the request open into the Base Branch typed", async () => {
    const result = await run(
      {},
      {
        repo: { ...github(), current: "add-vpc", branches: new Set(["main", "add-vpc"]) },
        github: alreadyThere,
        open: (query) =>
          query.baseBranch === "develop"
            ? Effect.succeedSome({
                url: "https://github.com/acme/infra/pull/21",
                number: 21,
                branch: "add-vpc",
              })
            : Effect.succeedNone,
      },
      { values: { branchName: "add-vpc", baseBranch: "develop" } },
    )
    expect(result.lookups.map((l) => l.query)).toEqual([
      { owner: "acme", repo: "infra", baseBranch: "develop", headBranch: "add-vpc" },
    ])
    expect(result.outputs).toEqual({ PR_ID: "21", PR_URL: "https://github.com/acme/infra/pull/21" })
  })

  it("ends as a warning with no outputs when no request open from the branch of the repository into the base is found, saying so and what the provider said", async () => {
    const result = await run(
      {},
      {
        repo: { ...github(), current: "add-vpc", branches: new Set(["main", "add-vpc"]) },
        github: alreadyThere,
      },
      { values: { branchName: "add-vpc" } },
    )
    expect(result.failure).toBeUndefined()
    expect(result.pushes.map((p) => p.branch)).toEqual(["add-vpc"])
    expect(result.lookups).toHaveLength(1)
    expect(result.warnings).toEqual([
      "A pull request for add-vpc already exists, and the commits were pushed to add-vpc. Runbooks found no pull request open from add-vpc in acme/infra into main, so this block has no outputs: the open one may be from a fork's branch of the same name, or into another base branch. To open a request of its own, run this block again with another Branch Name. (GitHub said: Validation Failed: A pull request already exists for acme:add-vpc.)",
    ])
    expect(result.outputs).toEqual({})
    // No card: the request it pushed to was not found.
    expect(result.findings).toEqual([])
  })

  it("ends as a warning with no outputs when the lookup fails, saying why and to run it again with the branch", async () => {
    const result = await run(
      {},
      {
        repo: { ...github(), current: "add-vpc", branches: new Set(["main", "add-vpc"]) },
        github: alreadyThere,
        open: () => Effect.fail(new GitHubApiError({ status: 502, message: "Bad Gateway" })),
      },
      { values: { branchName: "add-vpc" } },
    )
    expect(result.failure).toBeUndefined()
    expect(result.warnings).toEqual([
      "A pull request for add-vpc already exists, and the commits were pushed to add-vpc. Runbooks could not look it up, so this block has no outputs: Bad Gateway. Run this block again with Branch Name add-vpc to look again. (GitHub said: Validation Failed: A pull request already exists for acme:add-vpc.)",
    ])
    expect(result.outputs).toEqual({})
  })

  // A host's answer can echo the token it was
  // sent, and the run showed the lookup's, the refusal's and any other
  // failure's words as they came.
  describe("when the provider's words echo the token", () => {
    const SECRET = "FAKESECRET1234"
    const echo = `Bad credentials for ${SECRET} (Authorization: Bearer ${SECRET})`
    const options = {
      credential: { provider: "github", host: "github.com", token: SECRET },
      values: { branchName: "add-vpc", labels: ["infra"] },
    }
    const onBranch = (): Repo => ({
      ...github(),
      current: "add-vpc",
      branches: new Set(["main", "add-vpc"]),
    })
    /** GitHub's refusal of a second pull request from the branch, echoing the token. */
    const refusedAsOpen = () =>
      Effect.fail(
        new GitHubApiError({
          status: 422,
          message: `Validation Failed: A pull request already exists for acme:add-vpc. ${echo}`,
        }),
      )
    /** A run whose create GitHub refuses as already open, and whose lookup fails with `error`. */
    const lookupFailing = (error: GitHubApiError) =>
      run({}, { repo: onBranch(), github: refusedAsOpen, open: () => Effect.fail(error) }, options)
    /** Everything a run showed: its log lines, its warnings, its failure, its outputs and what it found for the card. */
    const shown = (result: Awaited<ReturnType<typeof run>>) =>
      JSON.stringify([
        result.logs,
        result.warnings,
        result.failure ?? "",
        result.outputs,
        result.findings,
      ])

    it("shows it in no log line, warning, error, output or card: a failed lookup, create, labels or push, or the found request's URL", async () => {
      const lookups = await Promise.all([
        ...[401, 403, 500].map((status) =>
          lookupFailing(new GitHubApiError({ status, message: echo })),
        ),
        lookupFailing(
          new GitHubApiError({
            status: 429,
            message: echo,
            rateLimited: true,
            retryAfterMillis: 90_000,
          }),
        ),
      ])
      // No open one found: the refusal's words are the only ones shown.
      const notFound = await run({}, { repo: onBranch(), github: refusedAsOpen }, options)
      // One found: its URL is the provider's too.
      const adopted = await run(
        {},
        {
          repo: onBranch(),
          github: refusedAsOpen,
          open: () =>
            Effect.succeedSome({
              url: `https://github.com/acme/infra/pull/20?from=${SECRET}`,
              number: 20,
              branch: "add-vpc",
            }),
        },
        options,
      )
      const creates = await Promise.all(
        [401, 500].map((status) =>
          run(
            {},
            {
              repo: github(),
              github: () => Effect.fail(new GitHubApiError({ status, message: echo })),
            },
            options,
          ),
        ),
      )
      const labels = await run(
        {},
        {
          repo: github(),
          github: (p) =>
            Effect.succeed({
              url: "https://github.com/acme/infra/pull/7",
              number: 7,
              branch: p.headBranch,
              labelsRefused: echo,
            }),
        },
        options,
      )
      const push = await run(
        {},
        {
          repo: github(),
          push: () =>
            Effect.fail(
              new GitError({
                command: "git push -u origin add-vpc",
                stderr: `remote: ${echo}\nfatal: unable to access 'https://github.com/acme/infra.git/'`,
                exitCode: 128,
              }),
            ),
        },
        options,
      )
      // The words echo the token the run sent.
      expect(push.pushes.map((p) => p.token)).toEqual([SECRET])
      expect(lookups.map((r) => r.lookups.map((l) => l.token))).toEqual([
        [SECRET],
        [SECRET],
        [SECRET],
        [SECRET],
      ])
      for (const result of [...lookups, notFound, adopted, ...creates, labels, push])
        expect(shown(result)).not.toContain(SECRET)
      expect(adopted.outputs.PR_ID).toBe("20")
      // Each still says what went wrong.
      for (const result of [...lookups, notFound, ...creates, push])
        expect(result.failure ?? result.warnings[0]).toBeString()
      expect(notFound.warnings).toEqual([
        expect.stringContaining("Runbooks found no pull request open from add-vpc in acme/infra"),
      ])
      expect(labels.logs).toContainEqual(
        expect.stringContaining("Warning: PR #7 was created but labels could not be applied:"),
      )
      expect(push.failure).toContain("fatal: unable to access 'https://github.com/acme/infra.git/'")
    })

    it("gives the card, the log and the outputs the request's URL without a credential the provider wrote in it", async () => {
      const OTHER = "hunter2hunter2"
      const result = await run(
        {},
        {
          repo: github(),
          github: (p) =>
            Effect.succeed({
              url: `https://octo:${OTHER}@github.com/acme/infra/pull/7?token=${SECRET}`,
              number: 7,
              branch: p.headBranch,
            }),
        },
        options,
      )
      expect(result.failure).toBeUndefined()
      const [found] = result.findings
      expect(found?.url).toStartWith("https://")
      expect(found?.url).toContain("github.com/acme/infra/pull/7")
      for (const secret of [SECRET, OTHER]) expect(shown(result)).not.toContain(secret)
      expect(result.outputs.PR_URL).toBe(found?.url)
    })

    // The lookup's 401, 403 and 429 read as the create's do ("when the host
    // refuses the token"): the link to the sign-in, or the wait. Any other
    // lookup failure is still a warning.
    it("fails a lookup the provider refuses for the token, naming the sign-in, and one it rate-limits, saying how long to wait", async () => {
      const [unauthorized, forbidden, limited, unavailable] = await Promise.all([
        lookupFailing(new GitHubApiError({ status: 401, message: echo })),
        lookupFailing(new GitHubApiError({ status: 403, message: echo })),
        lookupFailing(
          new GitHubApiError({
            status: 429,
            message: echo,
            rateLimited: true,
            retryAfterMillis: 90_000,
          }),
        ),
        lookupFailing(new GitHubApiError({ status: 500, message: echo })),
      ])
      expect([unauthorized, forbidden, limited].map((r) => r.failedFor)).toEqual([
        { block: "signin", kind: "accessDenied" },
        { block: "signin", kind: "accessDenied" },
        undefined,
      ])
      expect(unauthorized.failure).toStartWith(
        "GitHub at github.com refused the token, so the pull request already open from add-vpc was not looked up: ",
      )
      expect(unauthorized.failure).toEndWith(
        " Sign in again, then run this block again with Branch Name add-vpc.",
      )
      expect(forbidden.failure).toStartWith(
        "GitHub at github.com refused the request, so the pull request already open from add-vpc was not looked up: the token may not list the pull requests in acme/infra, or lacks a permission or scope it needs.",
      )
      expect(forbidden.failure).toEndWith(
        " Sign in with a token that may, then run this block again with Branch Name add-vpc.",
      )
      expect(limited.failure).toStartWith(
        "GitHub at github.com takes no more requests for now, so the pull request already open from add-vpc was not looked up: ",
      )
      expect(limited.failure).toEndWith(
        " Wait about 2 minutes, then run this block again with Branch Name add-vpc.",
      )
      for (const refused of [unauthorized, forbidden, limited]) {
        expect(refused.warnings).toEqual([])
        expect(refused.outputs).toEqual({})
      }
      expect(unavailable.failure).toBeUndefined()
      expect(unavailable.warnings).toEqual([
        expect.stringContaining("Runbooks could not look it up, so this block has no outputs: "),
      ])
    })
  })

  it("opens the pull request and says so when GitHub refuses its labels", async () => {
    const result = await run(
      {},
      {
        repo: github(),
        github: (p) =>
          Effect.succeed({
            url: "https://github.com/acme/infra/pull/7",
            number: 7,
            branch: p.headBranch,
            labelsRefused: "502 Bad Gateway",
          }),
      },
      { values: { branchName: "add-vpc", labels: ["infra"] } },
    )
    expect(result.failure).toBeUndefined()
    expect(result.outputs).toEqual({ PR_ID: "7", PR_URL: "https://github.com/acme/infra/pull/7" })
    expect(result.logs.slice(-2)).toEqual([
      "Warning: PR #7 was created but labels could not be applied: 502 Bad Gateway",
      "Opened pull request #7: https://github.com/acme/infra/pull/7",
    ])
  })

  it("fails on any other 422: only a request already open from the branch is a warning", async () => {
    const result = await run(
      {},
      {
        repo: { ...github(), current: "add-vpc", branches: new Set(["main", "add-vpc"]) },
        github: () =>
          Effect.fail(
            new GitHubApiError({
              status: 422,
              message: "Validation Failed: No commits between main and add-vpc",
            }),
          ),
      },
      { values: { branchName: "add-vpc" } },
    )
    expect(result.failure).toBe("Validation Failed: No commits between main and add-vpc")
    expect(result.warnings).toEqual([])
    expect(result.outputs).toEqual({})
  })

  // A 401 and a 403 are the token's: see "when the host refuses the token".
  it("fails with the provider's own reason for any other refusal", async () => {
    const result = await run(
      {},
      {
        repo: github(),
        github: () =>
          Effect.fail(
            new GitHubApiError({ status: 422, message: "Validation Failed: base is invalid" }),
          ),
      },
      { values: { branchName: "b" } },
    )
    expect(result.failure).toBe("Validation Failed: base is invalid")
  })

  /** The app's trust, whose reads of the store find nothing new. */
  const APP_TRUST: SystemTrustShape = {
    reread: Effect.succeedNone,
    caBundleFile: Effect.succeedNone,
  }

  /** The run's failure when the request fails on a certificate of `kind`. */
  const failingWith = async (
    kind: "tls" | "server-cert",
    message: string,
    trust?: SystemTrustShape,
  ) =>
    (
      await run(
        {},
        {
          repo: github(),
          github: () => Effect.fail(new GitHubApiError({ status: 0, message, kind })),
        },
        trust === undefined ? {} : { trust },
      )
    ).failure ?? ""

  it("says how to fix a certificate failure in the app, and to run again with the branch it pushed", async () => {
    const untrusted = await failingWith(
      "tls",
      `unable to get local issuer certificate (UNABLE_TO_GET_ISSUER_CERT_LOCALLY) ${GITHUB}`,
      APP_TRUST,
    )
    expect(untrusted).toStartWith(
      "GitHub at github.com: its certificate isn't signed by an authority Runbooks trusts.",
    )
    expect(untrusted).toContain(
      "Add your organization's CA certificate with Custom CA Certificate…, in the Runbooks menu on macOS or the Help menu on Windows and Linux, or install it in the system's trust store,",
    )
    expect(untrusted).toMatch(/then run this block again with Branch Name runbook\/\d+\./)
    // Never the token the request sent.
    expect(untrusted).toEndWith(
      "Error: (what it said held a secret the app sent it, so the app does not show it)",
    )
    const wrong = await failingWith(
      "server-cert",
      "certificate has expired (CERT_HAS_EXPIRED)",
      APP_TRUST,
    )
    expect(wrong).toStartWith("GitHub at github.com: its certificate is invalid:")
    expect(wrong).toContain("Adding a CA certificate won't fix it")
    expect(wrong).toContain("check this computer's date and time")
    expect(wrong).toContain("ask the host's administrator")
    expect(wrong).not.toContain("Custom CA Certificate")
    expect(wrong).toEndWith("Error: certificate has expired (CERT_HAS_EXPIRED)")
  })

  it("says the same for a GitLab merge request, at its host, with the branch it pushed", async () => {
    const result = await run(
      {},
      {
        repo: { ...github(), remote: "https://gitlab.com/acme/infra.git" },
        gitlab: () =>
          Effect.fail(
            new GitLabApiError({
              status: 0,
              message: "self-signed certificate in certificate chain (SELF_SIGNED_CERT_IN_CHAIN)",
              kind: "tls",
            }),
          ),
      },
      {
        env: { GITHUB_TOKEN: "", GITLAB_TOKEN: GITLAB },
        values: { branchName: "b" },
        trust: APP_TRUST,
      },
    )
    const failure = result.failure ?? ""
    expect(failure).toStartWith(
      "GitLab at gitlab.com: its certificate isn't signed by an authority Runbooks trusts.",
    )
    expect(failure).toContain("Custom CA Certificate…")
    expect(failure).toContain("then run this block again with Branch Name b.")
    expect(failure).toEndWith(
      "Error: self-signed certificate in certificate chain (SELF_SIGNED_CERT_IN_CHAIN)",
    )
    expect(result.pushes).toHaveLength(1)
  })

  it("says how to fix it in `runbooks mcp`, which gives no SystemTrust: NODE_EXTRA_CA_CERTS, then run it again", async () => {
    const untrusted = await failingWith(
      "tls",
      "unable to get local issuer certificate (UNABLE_TO_GET_ISSUER_CERT_LOCALLY)",
    )
    expect(untrusted).toStartWith(
      "GitHub at github.com: its certificate isn't signed by an authority Runbooks trusts.",
    )
    expect(untrusted).toContain(
      "Set NODE_EXTRA_CA_CERTS to your organization's CA certificate file, then run it again.",
    )
    expect(untrusted).toEndWith(
      "Error: unable to get local issuer certificate (UNABLE_TO_GET_ISSUER_CERT_LOCALLY)",
    )
    const wrong = await failingWith("server-cert", "certificate has expired (CERT_HAS_EXPIRED)")
    expect(wrong).toStartWith("GitHub at github.com: its certificate is invalid:")
    expect(wrong).toContain("check this computer's date and time")
    expect(wrong).toContain("then run it again.")
    for (const words of [untrusted, wrong]) {
      expect(words).not.toContain("Custom CA Certificate")
      expect(words).not.toContain("Check again")
    }
  })

  describe("with the system's trust store read again, as the app's main gives it", () => {
    const untrusted = new GitHubApiError({
      status: 0,
      message: "unable to get local issuer certificate (UNABLE_TO_GET_ISSUER_CERT_LOCALLY)",
      kind: "tls",
    })
    /** A store read that finds the host's authority, or fails with `notRead`, counted. */
    const reading = (notRead?: string) => {
      const counted = { reads: 0, trusted: false }
      const trust: SystemTrustShape = {
        reread: Effect.sync(() => {
          counted.reads += 1
          if (notRead !== undefined) return Option.some({ message: notRead })
          counted.trusted = true
          return Option.none()
        }),
        caBundleFile: Effect.succeedNone,
      }
      return { counted, trust }
    }

    it("opens the request once the store holds the host's authority: read again after the certificate failure, and the branch pushed once", async () => {
      const { counted, trust } = reading()
      const result = await run(
        {},
        {
          repo: github(),
          github: () => (counted.trusted ? undefined : Effect.fail(untrusted)),
        },
        { values: { branchName: "add-vpc" }, trust },
      )
      expect(result.failure).toBeUndefined()
      expect(result.outputs).toEqual({ PR_ID: "7", PR_URL: "https://github.com/acme/infra/pull/7" })
      expect(counted.reads).toBe(1)
      expect(result.opened).toHaveLength(2)
      expect(result.pushes).toHaveLength(1)
    })

    it("names the commit's author from the token after reading the store again, when the token's check meets an untrusted certificate", async () => {
      const { counted, trust } = reading()
      const result = await run(
        {},
        {
          repo: github(),
          user: () =>
            counted.trusted
              ? Effect.succeed({ login: "octocat", name: "Octo Cat" })
              : Effect.fail(untrusted),
        },
        { values: { branchName: "add-vpc" }, trust },
      )
      expect(result.failure).toBeUndefined()
      expect(result.authors).toEqual(["Octo Cat"])
      expect(counted.reads).toBe(1)
      expect(result.opened).toHaveLength(1)
    })

    it("opens a merge request the same way", async () => {
      const { counted, trust } = reading()
      const result = await run(
        {},
        {
          repo: { ...github(), remote: "https://gitlab.com/acme/infra.git" },
          gitlab: () =>
            counted.trusted
              ? undefined
              : Effect.fail(new GitLabApiError({ status: 0, message: "self-signed", kind: "tls" })),
        },
        { env: { GITHUB_TOKEN: "", GITLAB_TOKEN: GITLAB }, values: { branchName: "b" }, trust },
      )
      expect(result.failure).toBeUndefined()
      expect(counted.reads).toBe(1)
      expect(result.opened).toHaveLength(2)
      expect(result.pushes).toHaveLength(1)
    })

    it("says to restart Runbooks after installing in the store when the store couldn't be read again", async () => {
      const { counted, trust } = reading("the read didn't finish in time")
      const result = await run(
        {},
        { repo: github(), github: () => Effect.fail(untrusted) },
        { values: { branchName: "add-vpc" }, trust },
      )
      expect(result.failure).toBe(
        "GitHub at github.com: its certificate isn't signed by an authority Runbooks trusts. Add your organization's CA certificate with Custom CA Certificate…, in the Runbooks menu on macOS or the Help menu on Windows and Linux, then run this block again with Branch Name add-vpc. If you install it in the system's trust store instead, restart Runbooks: it couldn't read the store again (the read didn't finish in time). Error: unable to get local issuer certificate (UNABLE_TO_GET_ISSUER_CERT_LOCALLY)",
      )
      expect(counted.reads).toBe(1)
      expect(result.opened).toHaveLength(1)
    })
  })

  it("says how to go on when the branch is there and not checked out, naming the branch the repository is on, and replaces it when asked", async () => {
    const repo = (): Repo => ({ ...github(), branches: new Set(["main", "add-vpc"]) })
    const there = await run({}, { repo: repo() }, { values: { branchName: "add-vpc" } })
    expect(there.failure).toBe(
      "add-vpc is already a branch in the repository, which is on main. To add changes to the pull request open from add-vpc, as Git Push does, check out add-vpc in the repository (git switch add-vpc), then run this block again. To open a new pull request, set Replace Existing Branch to delete add-vpc first, or choose another Branch Name.",
    )
    expect([...there.pushes, ...there.opened]).toEqual([])
    const detached = await run(
      {},
      { repo: { ...repo(), current: "HEAD" } },
      { values: { branchName: "add-vpc" } },
    )
    expect(detached.failure).toStartWith(
      "add-vpc is already a branch in the repository, which has no branch checked out. To add changes",
    )
    const replaced = await run(
      {},
      { repo: repo() },
      { values: { branchName: "add-vpc", replaceExistingBranch: true } },
    )
    expect(replaced.failure).toBeUndefined()
    expect(replaced.steps.slice(0, 3)).toEqual(["delete add-vpc", "stage", "branch add-vpc"])
    expect(replaced.logs).toContain("Deleting the local branch add-vpc…")
  })

  it("asks git through GitClient alone, so no git it runs gets the run's GITHUB_TOKEN (#972)", async () => {
    // The query whether the branch to replace is there.
    const result = await run(
      {},
      { repo: { ...github(), branches: new Set(["main", "add-vpc"]) } },
      { values: { branchName: "add-vpc", replaceExistingBranch: true } },
    )
    expect(result.failure).toBeUndefined()
    expect(result.opened).toEqual([
      expect.objectContaining({ params: expect.objectContaining({ baseBranch: "main" }) }),
    ])
    expect(result.steps[0]).toBe("delete add-vpc")
    expect(result.spawns.filter((spawn) => spawn.env?.["GITHUB_TOKEN"] !== undefined)).toEqual([])
    expect(result.spawns).toEqual([])
  })

  it("says it could not ask git when asking for the branch to replace fails, and replaces nothing", async () => {
    const result = await run(
      {},
      { repo: { ...github(), branches: new Set(["main", "add-vpc"]), unreadable: true } },
      { values: { branchName: "add-vpc", baseBranch: "main", replaceExistingBranch: true } },
    )
    expect(result.failure).toBe(`Runbooks could not ask git about the repository at ${REPO}.`)
    expect([...result.steps, ...result.pushes, ...result.opened]).toEqual([])
  })

  it("leaves the branch it is on alone when asked to replace it: the run resumes on it", async () => {
    const result = await run(
      {},
      { repo: { ...github(), current: "add-vpc", branches: new Set(["main", "add-vpc"]) } },
      { values: { branchName: "add-vpc", replaceExistingBranch: true } },
    )
    expect(result.failure).toBeUndefined()
    expect(result.steps).not.toContain("delete add-vpc")
    expect(result.logs).toContain("Resuming on existing branch add-vpc…")
  })
})

// ---------------------------------------------------------------------------
// Two requests on one page, in a session of the engine. Before main's #669,
// its second PR/MR block showed the first one's log, error, status and
// request, and registered its outputs: the blocks shared one IPC channel.
// This app's page talks to the engine over one channel too, but each
// event names its block, and a log line its run, so it carries none of
// #669's fix: these tests show each block keeps its own.
// ---------------------------------------------------------------------------

describe("Two GitPullRequest blocks on one page", () => {
  /** Each block's repository, the folder its Clone makes, and the branch it opens its request from. */
  const PAGE = {
    "pr-infra": { repository: "infra", branch: "runbook/infra-vpc" },
    "pr-platform": { repository: "platform", branch: "runbook/platform-dns" },
  } as const
  type PrBlock = keyof typeof PAGE
  /** Each block's own fake token, so a create that carried the other's shows. */
  const TOKEN: Record<PrBlock, string> = {
    "pr-infra": "fake-github-token-infra-7a1c",
    "pr-platform": "fake-github-token-platform-3b2e",
  }
  const pullRequest = (id: PrBlock) =>
    `<GitPullRequest id="${id}" title="Open ${PAGE[id].repository}'s request" provider="github" repository="${PAGE[id].repository}" env={{ GITHUB_TOKEN: "${TOKEN[id]}" }} prefilledPullRequestTitle="Change ${PAGE[id].repository}" prefilledBranchName="${PAGE[id].branch}" />`
  // The toy Clone stands in for GitClone: a request reads only the repository a clone made.
  const PAGE_RUNBOOK = [
    '<Clone id="infra" url="https://github.com/acme/infra" />',
    '<Clone id="platform" url="https://github.com/acme/platform" />',
    pullRequest("pr-infra"),
    pullRequest("pr-platform"),
  ].join("\n\n")

  /**
   * A session of the page, its git a fake that keeps each clone's folder
   * apart, and GitHub a fake that numbers each request in the order it got
   * it. The create of a branch in `holds` waits, once it is `reached`, for
   * `release`: the run is still running then. The create of a branch in
   * `fails` fails, as GitHub's 500 with FAILURE.
   */
  const onPage = <A>(
    { holds, fails = new Set() }: { holds: ReadonlySet<string>; fails?: ReadonlySet<string> },
    use: (page: {
      readonly client: EngineClient
      readonly session: SessionId
      readonly target: (id: string) => { readonly session: SessionId; readonly block: BlockId }
      readonly reached: Deferred.Deferred<void>
      readonly release: Deferred.Deferred<void>
      /** The head branch of each create GitHub got, in order. */
      readonly opened: ReadonlyArray<string>
      /** The token each create carried, by its head branch. */
      readonly tokens: ReadonlyMap<string, string>
      /** The branches pushed from each clone's folder, by the folder's name. */
      readonly pushed: ReadonlyMap<string, ReadonlyArray<string>>
    }) => Effect.Effect<A, unknown>,
  ): Promise<A> => {
    const reached = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()
    const opened: string[] = []
    const tokens = new Map<string, string>()
    const folders = new Map<string, { current: string; changes: StatusEntry[] }>()
    const pushed = new Map<string, string[]>()
    const name = (folder: string) => folder.split("/").at(-1) ?? folder
    const at = (folder: string) => {
      const held = folders.get(folder) ?? {
        current: "main",
        changes: [{ path: "main.tf", status: "??" }],
      }
      folders.set(folder, held)
      return held
    }
    const git = makeTestGitClient({
      getRemoteUrl: (folder) => Effect.succeed(`https://github.com/acme/${name(folder)}.git`),
      status: (folder) => Effect.sync(() => [...at(folder).changes]),
      getCurrentBranch: (folder) => Effect.sync(() => at(folder).current),
      hasLocalBranch: () => Effect.succeed(false),
      stageAll: (folder) =>
        Effect.sync(() => {
          const held = at(folder)
          held.changes = held.changes.map((c) => ({ ...c, status: "A" }))
        }),
      createBranch: (folder, branch) =>
        Effect.sync(() => {
          at(folder).current = branch
        }),
      commit: () => Effect.void,
      push: (folder, _remote, branch) =>
        Effect.sync(() => {
          pushed.set(name(folder), [...(pushed.get(name(folder)) ?? []), branch])
        }),
      hasCommitsNotIn: () => Effect.succeed(false),
      hasCommitsNotOnRemote: () => Effect.succeed(false),
    })
    const forge = makeTestGitHubClient({
      createPullRequest: (token, params, host) =>
        Effect.gen(function* () {
          opened.push(params.headBranch)
          tokens.set(params.headBranch, token)
          const number = opened.length
          if (fails.has(params.headBranch))
            return yield* Effect.fail(new GitHubApiError({ status: 500, message: FAILURE }))
          if (holds.has(params.headBranch)) {
            yield* Deferred.succeed(reached, undefined)
            yield* Deferred.await(release)
          }
          return {
            url: `https://${host}/${params.owner}/${params.repo}/pull/${number}`,
            number,
            branch: params.headBranch,
          }
        }),
    })
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* makeInProcessClient("person")
          const open = yield* client.OpenSession({ path: RUNBOOK })
          if (open._tag !== "Opened") throw new Error(open.errors.map((e) => e.message).join())
          const { session, trust } = open.session
          yield* client.TrustSession({ session, hash: trust.hash })
          const target = (id: string) => ({ session, block: blockId(id) })
          for (const id of ["infra", "platform"]) {
            yield* client.RunBlock(target(id))
            yield* client.WaitForBlock({ ...target(id), timeoutMillis: 10_000 })
          }
          // Clone checks out no branch, so each request names the one it merges into.
          for (const id of Object.keys(PAGE))
            yield* client.SetValues({ ...target(id), values: { baseBranch: "main" } })
          return yield* use({ client, session, target, reached, release, opened, tokens, pushed })
        }).pipe(
          Effect.provide(
            serveEngine({
              registry: REGISTRY,
              appVersion: "0.31.0",
              workingFolders: "/work",
              stateFolders: "/state",
              processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone" },
            }),
          ),
          Effect.provide(testCredentialProviders({}, [])),
          Effect.provide(testSettingsStore()),
          Effect.provide(makeTestBoilerplate()),
          Effect.provide(testSessionStore()),
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: PAGE_RUNBOOK }, ["/rb"])),
              makeRecordingSpawner(() => ({ lines: [], exitCode: 0 })).layer,
              git,
              forge,
              makeTestGitLabClient({}),
            ),
          ),
        ),
      ),
    )
  }

  /** What GitHub says when a create in `fails` fails. */
  const FAILURE = "pr-platform's create broke, 9f2d"

  /** The text of each line of a block's latest run, as its view shows it. */
  const linesOf = (view: BlockView) => asTask(view).log?.lines.map((line) => line.text) ?? []

  it("each shows only its own log, status, request and outputs, the second started while the first runs", async () => {
    const seen = await onPage({ holds: new Set([PAGE["pr-infra"].branch]) }, (page) =>
      Effect.gen(function* () {
        const { client, target } = page
        yield* client.RunBlock(target("pr-infra"))
        yield* Deferred.await(page.reached)
        yield* client.RunBlock(target("pr-platform"))
        const platformEnded = yield* client.WaitForBlock({
          ...target("pr-platform"),
          timeoutMillis: 10_000,
        })
        // pr-infra still waits for GitHub's answer: pr-platform's end is not its.
        const infraRunning = yield* client.GetBlock(target("pr-infra"))
        yield* Deferred.succeed(page.release, undefined)
        const infraEnded = yield* client.WaitForBlock({
          ...target("pr-infra"),
          timeoutMillis: 10_000,
        })
        const events: EventEnvelope[] = []
        for (;;) {
          const read = yield* client.ReadEvents({
            session: page.session,
            after: events.at(-1)?.sequence ?? 0,
            limit: 1000,
          })
          if (read.events.length === 0) break
          events.push(...read.events)
        }
        return {
          platform: asTask(platformEnded.block),
          infraRunning: asTask(infraRunning),
          infra: asTask(infraEnded.block),
          outputs: yield* client.GetOutputs({ session: page.session }),
          events,
          opened: [...page.opened],
          tokens: Object.fromEntries(page.tokens),
          pushed: Object.fromEntries(page.pushed),
        }
      }),
    )
    const INFRA_URL = "https://github.com/acme/infra/pull/1"
    const PLATFORM_URL = "https://github.com/acme/platform/pull/2"

    expect(seen.infraRunning.status).toEqual({ _tag: "Running" })
    expect(seen.infraRunning.outputs).toEqual({})
    expect(linesOf(seen.infraRunning)).toContain(
      "Opening a pull request on github.com for acme/infra, from runbook/infra-vpc into main",
    )
    expect(linesOf(seen.infraRunning).filter((line) => line.includes("platform"))).toEqual([])

    expect(seen.platform.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(seen.infra.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(linesOf(seen.infra)).toContain(
      "Opening a pull request on github.com for acme/infra, from runbook/infra-vpc into main",
    )
    expect(linesOf(seen.infra).filter((line) => line.startsWith("Opened "))).toEqual([
      `Opened pull request #1: ${INFRA_URL}`,
    ])
    expect(linesOf(seen.infra).filter((line) => line.includes("platform"))).toEqual([])
    expect(linesOf(seen.platform)).toContain(
      "Opening a pull request on github.com for acme/platform, from runbook/platform-dns into main",
    )
    expect(linesOf(seen.platform).filter((line) => line.startsWith("Opened "))).toEqual([
      `Opened pull request #2: ${PLATFORM_URL}`,
    ])
    expect(linesOf(seen.platform).filter((line) => line.includes("infra"))).toEqual([])

    const shownAs = (number: string, url: string): Record<string, OutputView> => ({
      PR_ID: { _tag: "Shown", value: number },
      PR_URL: { _tag: "Shown", value: url },
    })
    expect(seen.infra.outputs).toEqual(shownAs("1", INFRA_URL))
    expect(seen.platform.outputs).toEqual(shownAs("2", PLATFORM_URL))
    // Each request's outputs, under its own block: none under the other's, or a clone's.
    expect(seen.outputs).toEqual({
      infra: {},
      platform: {},
      [blockId("pr-infra")]: shownAs("1", INFRA_URL),
      [blockId("pr-platform")]: shownAs("2", PLATFORM_URL),
    })

    // What a window draws from: each block's events hold its own lines and outputs.
    const eventsOf = (id: PrBlock) =>
      seen.events.flatMap(({ event }) =>
        (event._tag === "LogLines" || event._tag === "OutputsPublished") &&
        event.block === blockId(id)
          ? [event]
          : [],
      )
    const logged = (id: PrBlock) =>
      eventsOf(id).flatMap((event) =>
        event._tag === "LogLines" ? event.lines.map((line) => line.text) : [],
      )
    const published = (id: PrBlock) =>
      eventsOf(id).flatMap((event) => (event._tag === "OutputsPublished" ? [event.outputs] : []))
    expect(logged("pr-infra")).toEqual(linesOf(seen.infra))
    expect(logged("pr-platform")).toEqual(linesOf(seen.platform))
    expect(published("pr-infra")).toEqual([shownAs("1", INFRA_URL)])
    expect(published("pr-platform")).toEqual([shownAs("2", PLATFORM_URL)])

    // GitHub got one request from each branch, each with its block's token,
    // and each clone pushed its own branch.
    expect(seen.opened).toEqual(["runbook/infra-vpc", "runbook/platform-dns"])
    expect(seen.tokens).toEqual({
      "runbook/infra-vpc": TOKEN["pr-infra"],
      "runbook/platform-dns": TOKEN["pr-platform"],
    })
    expect(seen.pushed).toEqual({
      infra: ["runbook/infra-vpc"],
      platform: ["runbook/platform-dns"],
    })
  })

  it("starts a rerun after a cancel mid-run with a log of its own: none of the cancelled run's lines", async () => {
    const seen = await onPage({ holds: new Set([PAGE["pr-infra"].branch]) }, (page) =>
      Effect.gen(function* () {
        const { client, target } = page
        yield* client.RunBlock(target("pr-infra"))
        yield* Deferred.await(page.reached)
        yield* client.CancelBlock(target("pr-infra"))
        const cancelled = (yield* client.WaitForBlock({
          ...target("pr-infra"),
          timeoutMillis: 10_000,
        })).block
        yield* client.SetValues({
          ...target("pr-infra"),
          values: { branchName: "runbook/infra-vpc-again" },
        })
        yield* client.RunBlock(target("pr-infra"))
        const rerun = (yield* client.WaitForBlock({
          ...target("pr-infra"),
          timeoutMillis: 10_000,
        })).block
        return { cancelled: asTask(cancelled), rerun: asTask(rerun), opened: [...page.opened] }
      }),
    )
    const URL = "https://github.com/acme/infra/pull/2"

    // The cancelled run's own lines, in its own log.
    expect(seen.cancelled.status).toMatchObject({
      _tag: "Failed",
      error: { _tag: "TaskCancelled" },
    })
    expect(linesOf(seen.cancelled)).toContain(
      "Opening a pull request on github.com for acme/infra, from runbook/infra-vpc into main",
    )
    expect(seen.rerun.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(seen.rerun.log?.run).not.toBe(seen.cancelled.log?.run)
    expect(linesOf(seen.rerun)).toContain(
      "Opening a pull request on github.com for acme/infra, from runbook/infra-vpc-again into main",
    )
    expect(linesOf(seen.rerun).filter((line) => / runbook\/infra-vpc( |…|$)/.test(line))).toEqual(
      [],
    )
    expect(linesOf(seen.rerun).filter((line) => line.startsWith("Opened "))).toEqual([
      `Opened pull request #2: ${URL}`,
    ])
    expect(seen.rerun.outputs).toEqual({
      PR_ID: { _tag: "Shown", value: "2" },
      PR_URL: { _tag: "Shown", value: URL },
    })
    expect(seen.opened).toEqual(["runbook/infra-vpc", "runbook/infra-vpc-again"])
  })

  it("fails only the block whose request failed: the other, still running, ends well and shows none of the error", async () => {
    const seen = await onPage(
      {
        holds: new Set([PAGE["pr-infra"].branch]),
        fails: new Set([PAGE["pr-platform"].branch]),
      },
      (page) =>
        Effect.gen(function* () {
          const { client, target } = page
          yield* client.RunBlock(target("pr-infra"))
          yield* Deferred.await(page.reached)
          yield* client.RunBlock(target("pr-platform"))
          const platform = (yield* client.WaitForBlock({
            ...target("pr-platform"),
            timeoutMillis: 10_000,
          })).block
          const infraRunning = yield* client.GetBlock(target("pr-infra"))
          yield* Deferred.succeed(page.release, undefined)
          const infra = (yield* client.WaitForBlock({
            ...target("pr-infra"),
            timeoutMillis: 10_000,
          })).block
          const events: EventEnvelope[] = []
          for (;;) {
            const read = yield* client.ReadEvents({
              session: page.session,
              after: events.at(-1)?.sequence ?? 0,
              limit: 1000,
            })
            if (read.events.length === 0) break
            events.push(...read.events)
          }
          return {
            platform: asTask(platform),
            infraRunning: asTask(infraRunning),
            infra: asTask(infra),
            events,
          }
        }),
    )
    const URL = "https://github.com/acme/infra/pull/1"

    // pr-platform failed with GitHub's words, in its own view.
    expect(seen.platform.status).toMatchObject({ _tag: "Failed", error: { _tag: "TaskFailed" } })
    expect(JSON.stringify(seen.platform)).toContain(FAILURE)

    // pr-infra, running when pr-platform failed, ended well, and nothing of
    // the failure reached its view or its events.
    expect(seen.infraRunning.status).toEqual({ _tag: "Running" })
    expect(JSON.stringify(seen.infraRunning)).not.toContain(FAILURE)
    expect(seen.infra.status).toEqual({ _tag: "Done", outcome: "success" })
    expect(JSON.stringify(seen.infra)).not.toContain(FAILURE)
    expect(linesOf(seen.infra).filter((line) => line.startsWith("Opened "))).toEqual([
      `Opened pull request #1: ${URL}`,
    ])
    expect(seen.infra.outputs).toEqual({
      PR_ID: { _tag: "Shown", value: "1" },
      PR_URL: { _tag: "Shown", value: URL },
    })
    const infraEvents = seen.events.filter(
      ({ event }) => "block" in event && event.block === blockId("pr-infra"),
    )
    expect(infraEvents.length).toBeGreaterThan(0)
    expect(JSON.stringify(infraEvents)).not.toContain(FAILURE)
  })
})
