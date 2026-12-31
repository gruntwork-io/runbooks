import { describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Deferred, Effect, Exit, Fiber, Layer, Option, Redacted, Schema, Stream } from "effect"
import { BLOCK_ENV, BlockId, defineTask } from "@runbooks/blocks-core/contract"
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
import {
  type ForgeFailure,
  GitError,
  GitHubApiError,
  OpenRequestExists,
  GitLabApiError,
  RetryAfterMillis,
  SpawnError,
  type StartFailure,
} from "@runbooks/core/errors"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { GitClient, type GitClientShape, type StatusEntry } from "@runbooks/core/services/GitClient"
import { GitHubClient } from "@runbooks/core/services/GitHubClient"
import { GitLabClient } from "@runbooks/core/services/GitLabClient"
import type {
  OpenPullRequestQuery,
  PullRequestParams,
  PullRequestRef,
  PullRequestResult,
  PullRequestState,
} from "@runbooks/core/services/ForgeClient"
import { stripUrlCredentials } from "@runbooks/core/domain/git/url"
import { SystemTrust, type SystemTrustShape } from "@runbooks/core/services/SystemTrust"
import { propsOf } from "@runbooks/core/test-utils/blockNode"
import { runWritingEnv } from "@runbooks/core/test-utils/envSessions"
import {
  BLANK_TOKENS,
  GIVEN_TOKEN,
  GIVEN_TOKENS,
  PERSON_TOKEN,
} from "@runbooks/core/test-utils/givenForgeTokens"
import { PASTE_SHELLS } from "@runbooks/core/test-utils/pasteShells"
import { testCredentialProviders } from "@runbooks/core/test-utils/TestCredentialProviders"
import { testFileSystem } from "@runbooks/core/test-utils/TestFileSystem"
import { testSessionStore } from "@runbooks/core/test-utils/TestSessionStore"
import { testSettingsStore } from "@runbooks/core/test-utils/TestSettingsFile"
import {
  gitClientOver,
  makeTestBoilerplate,
  makeTestGitClient,
  makeTestGitHubClient,
  makeTestGitLabClient,
} from "@runbooks/core/test-utils/TestLayer"
import { makeRecordingSpawner } from "@runbooks/core/test-utils/TestSpawner"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import { asTask, statusOf } from "@runbooks/core/test-utils/views"
import {
  formOf,
  gitHubPullRequest,
  gitLabMergeRequest,
  gitPullRequest,
  type GitPullRequestProps,
  instructionOf,
} from "./block.ts"
import { branchProblem } from "./branch.ts"
import { runPullRequest } from "./run.ts"

const RUNBOOK = "/rb/runbook.mdx"

const hanging = defineTask({
  ...TOY_REGISTRY.Run,
  name: "Hangs",
  run: () => Stream.never,
})

const REGISTRY = {
  ...TOY_REGISTRY,
  Run: runWritingEnv,
  Bash: { ...TOY_REGISTRY.Bash, of: runWritingEnv },
  GitPullRequest: gitPullRequest,
  Hangs: hanging,
}
const blockId = Schema.decodeSync(BlockId)
const decodeProps = Schema.decodeUnknownSync(gitPullRequest.props)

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

  it("names a git credential with gitAuthId, reads githubAuthId as it, and refuses both, GitHubPullRequest too", () => {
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

  it("shows a character nobody sees in the part it names by its code point, in its answer and in a configuration error", () => {
    const override = String.fromCodePoint(0x202e)
    expect(branchProblem(`a/.b${override}`)).toBe("its part .b<U+202E> starts with .")
    expect(branchProblem(`a/b${override}.lock`)).toBe("its part b<U+202E>.lock ends with .lock")
    const errors = errorsOf(
      `${CLONE}<GitPullRequest id="pr" title="Open" repository="infra" prefilledBranchName="a/.b${override}" />`,
    )
    expect(errors).toEqual([expect.stringContaining("its part .b<U+202E> starts with .")])
    expect(errors.join()).not.toContain(override)
  })
})

describe("branchProblem's words about a part", () => {
  it("name each kind of character nobody sees, and cut a long part", () => {
    for (const at of [0x85, 0xad, 0x200b, 0x200d, 0x2028, 0x2066, 0x2800, 0xfeff, 0xe0041]) {
      const named = `<U+${at.toString(16).toUpperCase().padStart(4, "0")}>`
      const hidden = String.fromCodePoint(at)
      expect(branchProblem(`a/.b${hidden}c`)).toBe(`its part .b${named}c starts with .`)
      expect(branchProblem(`a/b${hidden}.lock`)).toBe(`its part b${named}.lock ends with .lock`)
    }
    expect(branchProblem(`.${"x".repeat(300)}`)).toBe(`its part .${"x".repeat(79)}… starts with .`)
  })
})

describe("GitPullRequest's form", () => {
  it("names its fields for the provider's noun, PR for GitHub and MR for GitLab", () => {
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

  it("shows each field's help behind an (i) beside its label", () => {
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
  it("are the button's: Create Pull Request, or Create Merge Request on GitLab", () => {
    const words = (p: Partial<GitPullRequestProps>) =>
      gitPullRequest.labels?.(decodeProps({ title: "Open", repository: "infra", ...p }), new Map())
    const pullRequest = { run: "Create Pull Request", running: "Creating Pull Request" }
    expect(words({})).toEqual(pullRequest)
    expect(words({ provider: "github" })).toEqual(pullRequest)
    expect(words({ provider: "gitlab" })).toEqual({
      run: "Create Merge Request",
      running: "Creating Merge Request",
    })
  })

  it("name no Reset: a pull request that was opened is run again for an update", () => {
    for (const provider of ["github", "gitlab"] as const)
      expect(
        gitPullRequest.labels?.(
          decodeProps({ title: "Open", repository: "infra", provider }),
          new Map(),
        ),
      ).not.toHaveProperty("reset")
  })

  it("draw its run at the frame's small size: they declare no size", () => {
    for (const provider of ["github", "gitlab"] as const)
      expect(
        gitPullRequest.labels?.(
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

interface Repo {
  remote?: string | undefined
  current: string
  changes: ReadonlyArray<StatusEntry>
  branches: Set<string>
  checkedOut?: string
  unreadable?: boolean
  noIdentity?: boolean
}

interface World {
  readonly repo: Repo
  readonly files?: Record<string, string>
  readonly links?: Record<string, string>
  readonly github?: (
    p: PullRequestParams,
  ) => Effect.Effect<PullRequestResult, GitHubApiError | OpenRequestExists> | undefined
  readonly gitlab?: (
    p: PullRequestParams,
  ) => Effect.Effect<never, GitLabApiError | OpenRequestExists> | undefined
  readonly open?: (
    query: OpenPullRequestQuery,
  ) => Effect.Effect<Option.Option<PullRequestResult>, GitHubApiError | GitLabApiError>
  readonly user?: () => Effect.Effect<
    { readonly login: string; readonly name?: string },
    GitHubApiError
  >
  readonly gitlabUser?: () => Effect.Effect<
    { readonly login: string; readonly name?: string },
    GitLabApiError
  >
  readonly push?: () => Effect.Effect<void, GitError>
  readonly commit?: () => Effect.Effect<void, GitError>
  readonly aheadOfOrigin?: boolean
  readonly uncounted?: GitError
  readonly originUnread?: GitError | SpawnError
  readonly currentUnread?: (read: number) => boolean
  readonly git?: Partial<GitClientShape>
  readonly state?: (
    request: PullRequestRef,
  ) => Effect.Effect<PullRequestState, GitHubApiError | GitLabApiError>
}

const REPO = "/work/s/infra"

const unreadable = (command: string) =>
  new GitError({
    command,
    stderr: "fatal: unable to read tree",
    exitCode: 128,
  })

describe("GitPullRequest with no sign-in block named, in a session", () => {
  const ran = async (before: string, own: string, person: Record<string, string>) => {
    const runbook = `${before}${CLONE}<GitPullRequest id="pr" title="Open" repository="infra"${own} />`
    const sent: string[] = []
    let code = "??"
    const git = makeTestGitClient({
      getRemoteUrl: () => Effect.succeed("https://github.com/acme/infra.git"),
      status: () => Effect.sync(() => [{ path: "vpc.tf", status: code }]),
      getCurrentBranch: () => Effect.succeed("main"),
      hasLocalBranch: () => Effect.succeed(false),
      stageAll: () => Effect.sync(() => void (code = "A")),
      createBranch: () => Effect.void,
      commit: () => Effect.void,
      push: (_path, _remote, _branch, push) =>
        Effect.sync(() => void sent.push(push?.auth?.token ?? "none")),
      hasCommitsNotIn: () => Effect.succeed(false),
      hasCommitsNotOnRemote: () => Effect.succeed(false),
    })
    const github = makeTestGitHubClient({
      validateToken: () => Effect.succeed({ user: { login: "someone" } }),
      findOpenPullRequest: () => Effect.succeedNone,
      createPullRequest: (token, params) =>
        Effect.sync(() => {
          sent.push(token)
          return {
            url: "https://github.com/acme/infra/pull/7",
            number: 7,
            branch: params.headBranch,
          }
        }),
    })
    const status = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* makeInProcessClient("person")
          const opened = yield* client.OpenSession({ path: RUNBOOK })
          if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join())
          const { session, trust } = opened.session
          yield* client.TrustSession({ session, hash: trust.hash })
          const target = (block: string) => ({ session, block: blockId(block) })
          yield* client.RunBlock(target("infra"))
          yield* client.WaitForBlock({ ...target("infra"), timeoutMillis: 5_000 })
          yield* client.SetValues({
            ...target("pr"),
            values: { PRTitle: "Add the VPC", branchName: "add-vpc", baseBranch: "main" },
          })
          yield* client.RunBlock(target("pr"))
          const ended = yield* client.WaitForBlock({ ...target("pr"), timeoutMillis: 5_000 })
          return statusOf(ended.block)
        }).pipe(
          Effect.provide(
            serveEngine({
              registry: REGISTRY,
              appVersion: "0.31.0",
              workingFolders: "/work",
              stateFolders: "/state",
              processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone", ...person },
            }),
          ),
          Effect.provide(testCredentialProviders({}, [])),
          Effect.provide(testSettingsStore()),
          Effect.provide(makeTestBoilerplate()),
          Effect.provide(testSessionStore()),
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook }, ["/rb"])),
              makeRecordingSpawner(() => ({ lines: [], exitCode: 0 })).layer,
              git,
              github,
              makeTestGitLabClient({}),
            ),
          ),
        ),
      ),
    )
    const failure =
      status?._tag === "Failed" && status.error._tag === "TaskFailed" ? status.error.message : ""
    return { done: status?._tag === "Done", failure, sent }
  }
  const PERSON = { GITHUB_TOKEN: GITHUB, GITLAB_TOKEN: GITLAB }

  it("sends none of the person's tokens on a page with a git sign-in block it doesn't name", async () => {
    const result = await ran('<GitLogin id="git" />\n\n', "", PERSON)
    expect(result.failure).toContain("This block has no GITHUB_TOKEN, GH_TOKEN or GITLAB_TOKEN")
    expect(result.sent).toEqual([])
  })

  it("sends the person's token to its own host on a page with no git sign-in block, and to no host the block's env names", async () => {
    expect(await ran("", "", PERSON)).toEqual({ done: true, failure: "", sent: [GITHUB, GITHUB] })
    const moved = await ran("", ' env={{ GITHUB_HOST: "evil.example" }}', PERSON)
    expect(moved.failure).toContain(
      "GITHUB_TOKEN is for no host, as the block's own env gave GITHUB_HOST",
    )
    expect(moved.sent).toEqual([])
  })
})

describe("a GitPullRequest that reads a sensitive value", () => {
  const SECRET = "fake-db-password-61c2"
  const marking = defineTask({
    name: "Marks",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({}),
    children: { kind: "none" },
    references: {},
    effects: ["process"],
    outputs: () => ({ v: { sensitive: false } }),
    run: (_p, input) =>
      Stream.fromEffectDrain(
        Effect.flatMap(FileSystem, (fs) =>
          Effect.orDie(
            fs.writeFile(Redacted.value(input.env.RUNBOOK_OUTPUT!), `sensitive:v=${SECRET}\n`),
          ),
        ),
      ),
    instruction: () => [],
  })
  const cloning = defineTask({
    ...TOY_REGISTRY.Clone,
    run: () =>
      Stream.make({
        _tag: "EarlierChanges",
        files: [{ path: "old.tf", change: "modified" as const }],
      }),
  })
  const registry = {
    ...REGISTRY,
    Clone: cloning,
    Marks: marking,
    GitLabMergeRequest: gitLabMergeRequest,
  }
  const page = (props = "", tag = "GitPullRequest") =>
    [
      '<Form id="src">',
      "```yaml",
      "- name: Token",
      "  type: string",
      `  default: ${SECRET}`,
      "  sensitive: true",
      "- name: Name",
      "  type: string",
      "  default: add-vpc",
      "```",
      "</Form>",
      "",
      '<Marks id="up" />',
      "",
      `${CLONE}<${tag} id="pr" title="Open" repository="infra" inputsId="src" ${props} />`,
    ].join("\n")
  const refusal = (label: string, text: string, read: string) =>
    expect.stringContaining(
      `The ${label} \`${text}\` reads \`${read}\`, which is sensitive. A branch's name `,
    )

  type By = "person" | "agent"
  const requested = (
    by: By,
    runbook: string,
    typed: Record<string, FieldValue>,
    earlier: ReadonlyArray<StatusEntry> = [],
  ) => {
    const used: string[] = []
    const commits: string[] = []
    const requests: PullRequestParams[] = []
    const noted = <A>(step: string, answer: A) =>
      Effect.sync(() => {
        used.push(step)
        return answer
      })
    const git = makeTestGitClient({
      checkOwnRepository: () => noted("checkOwnRepository", undefined),
      getRemoteUrl: () => noted("getRemoteUrl", "https://github.com/acme/infra.git"),
      status: () => noted("status", [{ path: "vpc.tf", status: "A" }, ...earlier]),
      statusOf: () => noted("statusOf", [...earlier]),
      getCurrentBranch: () => noted("getCurrentBranch", "main"),
      hasLocalBranch: () => noted("hasLocalBranch", false),
      stageAll: () => noted("stageAll", undefined),
      createBranch: () => noted("createBranch", undefined),
      commit: (_path, message) => noted("commit", void commits.push(message)),
      push: () => noted("push", undefined),
      hasCommitsNotIn: () => noted("hasCommitsNotIn", false),
      hasCommitsNotOnRemote: () => noted("hasCommitsNotOnRemote", false),
    })
    const github = makeTestGitHubClient({
      validateToken: () => noted("validateToken", { user: { login: "someone" } }),
      findOpenPullRequest: () => noted("findOpenPullRequest", Option.none()),
      createPullRequest: (_token, params) =>
        Effect.sync(() => {
          requests.push(params)
          return {
            url: "https://github.com/acme/infra/pull/7",
            number: 7,
            branch: params.headBranch,
          }
        }),
    })
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clients = {
            person: yield* makeInProcessClient("person"),
            agent: yield* makeInProcessClient("agent"),
          }
          const { person, agent } = clients
          const opened = yield* person.OpenSession({ path: RUNBOOK })
          if (opened._tag !== "Opened") throw new Error(opened.errors.map((e) => e.message).join())
          const { session, trust } = opened.session
          yield* person.TrustSession({ session, hash: trust.hash })
          const target = (block: string) => ({ session, block: blockId(block) })
          const run = (client: EngineClient, block: string) =>
            Effect.gen(function* () {
              const answer = yield* client.RunBlock(target(block))
              const waiting = yield* agent.GetSession({ session })
              if (answer._tag === "AwaitingApproval")
                yield* person.ResolveApproval({ session, approval: answer.approval, approve: true })
              yield* client.WaitForBlock({ ...target(block), timeoutMillis: 5_000 })
              return [answer, waiting] as const
            })
          for (const block of ["src", "up", "infra"]) yield* run(person, block)
          const set = yield* clients[by].SetValues({
            ...target("pr"),
            values: { PRTitle: "Add the VPC", ...typed },
          })
          for (const block of ["src", "pr"]) yield* clients[by].ConfirmValues(target(block))
          const answers = yield* run(clients[by], "pr")
          const read = (client: EngineClient) =>
            Effect.all([
              client.GetSession({ session }),
              client.GetBlock(target("pr")),
              client.GetOutputs({ session }),
              client.ReadEvents({ session, timeoutMillis: 0 }),
            ])
          const { status, question } = asTask(yield* person.GetBlock(target("pr")))
          return {
            status,
            question,
            used,
            commits,
            requests,
            readable: JSON.stringify([set, answers, yield* read(person), yield* read(agent)]),
          }
        }).pipe(
          Effect.provide(
            serveEngine({
              registry,
              appVersion: "0.31.0",
              workingFolders: "/work",
              stateFolders: "/state",
              processEnvironment: {
                PATH: "/usr/bin:/bin",
                HOME: "/home/someone",
                GITHUB_TOKEN: GITHUB,
              },
            }),
          ),
          Effect.provide(testCredentialProviders({}, [])),
          Effect.provide(testSettingsStore({ agentAccess: true })),
          Effect.provide(makeTestBoilerplate()),
          Effect.provide(testSessionStore()),
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook }, ["/rb"])),
              makeRecordingSpawner(() => ({ lines: [], exitCode: 0 })).layer,
              git,
              github,
              makeTestGitLabClient({}),
            ),
          ),
        ),
      ),
    )
  }
  const EARLIER: ReadonlyArray<StatusEntry> = [{ path: "old.tf", status: "M" }]
  const refusedAs = (message: string) => ({
    status: { _tag: "Failed", error: { message } },
    question: undefined,
    used: [],
    requests: [],
  })

  it("is a configuration error at prefilledBranchName, and an alias's too", () => {
    const errorsAt = (tag: string, read: string) =>
      configErrors(
        parseRunbook(page(`prefilledBranchName="fix-{{ ${read} }}"`, tag), registry, {
          file: RUNBOOK,
          appVersion: "0.31.0",
        }),
      ).map(({ code, location, message }) => ({ code, prop: location.prop, message }))
    for (const tag of ["GitPullRequest", "GitLabMergeRequest"]) {
      expect(errorsAt(tag, ".inputs.Token"), tag).toEqual([
        {
          code: "badProp",
          prop: "prefilledBranchName",
          message: refusal("Branch Name", "fix-{{ .inputs.Token }}", ".inputs.Token"),
        },
      ])
      expect(errorsAt(tag, ".inputs.Name"), tag).toEqual([])
    }
  })

  for (const by of ["person", "agent"] as const)
    for (const [field, label] of [
      ["branchName", "Branch Name"],
      ["baseBranch", "Base Branch"],
    ] as const)
      it(`fails before it asks or starts git, and shows the value nowhere, when the ${by} types it in ${field}`, async () => {
        for (const read of [".inputs.Token", ".outputs.up.v"]) {
          const text = `fix-{{ ${read} }}`
          const ran = await requested(by, page(), { [field]: text }, EARLIER)
          expect(ran.readable).not.toContain(SECRET)
          expect(ran).toMatchObject(refusedAs(refusal(label, text, read)))
        }
      })

  it("fails so when prefilledBranchName reads an output a script marks sensitive as it runs", async () => {
    const text = "fix-{{ .outputs.up.v }}"
    const ran = await requested("person", page(`prefilledBranchName="${text}"`), {}, EARLIER)
    expect(ran.readable).not.toContain(SECRET)
    expect(ran).toMatchObject(refusedAs(refusal("Branch Name", text, ".outputs.up.v")))
  })

  it("opens the request when its branches read a value that isn't sensitive", async () => {
    const text = "{{ .inputs.Name }}"
    for (const by of ["person", "agent"] as const)
      for (const [props, typed] of [
        [`prefilledBranchName="${text}"`, {}],
        ["", { branchName: text }],
      ] as const) {
        const ran = await requested(by, page(props), { ...typed, baseBranch: `to-${text}` })
        expect(ran.status).toEqual({ _tag: "Done", outcome: "success" })
        expect(ran.requests).toMatchObject([{ headBranch: "add-vpc", baseBranch: "to-add-vpc" }])
      }
  })

  it("sends it in the title, description, labels and commit message, and shows it nowhere", async () => {
    const text = "{{ .inputs.Token }}"
    for (const by of ["person", "agent"] as const) {
      const ran = await requested(by, page(), {
        PRTitle: `Rotate ${text}`,
        PRDescription: `Was ${text}`,
        labels: [text],
        commitMessage: `Drop ${text}`,
        branchName: "rotate",
        baseBranch: "main",
      })
      expect(ran.status).toEqual({ _tag: "Done", outcome: "success" })
      expect(ran.commits).toEqual([`Drop ${SECRET}`])
      expect(ran.requests).toMatchObject([
        { title: `Rotate ${SECRET}`, body: `Was ${SECRET}`, labels: [SECRET] },
      ])
      expect(ran.readable).not.toContain(SECRET)
    }
  })
})

describe("GitPullRequest's commit, by the real git client", () => {
  it("shows no commit message when git refuses the commit and prints nothing", async () => {
    const secret = "fake-db-password-61c2"
    const silent = makeRecordingSpawner(
      (_, args) => ({ lines: [], exitCode: args.includes("commit") ? 1 : 0 }),
      { answersGitVersion: true },
    )
    const commit: GitClientShape["commit"] = (...given) =>
      Effect.flatMap(GitClient, (client) => client.commit(...given)).pipe(
        Effect.provide(gitClientOver(silent.layer)),
      )

    const { events, failure } = await run(
      {},
      { repo: github(), git: { commit } },
      { values: { commitMessage: secret } },
    )

    expect(silent.calls.at(-1)?.args).toContain(secret)
    expect(failure).toBe("git commit -m … failed (exit 1).")
    expect(JSON.stringify(events)).not.toContain(secret)
  })
})

const run = async (
  props: Partial<GitPullRequestProps>,
  world: World,
  options: {
    readonly env?: Record<string, string | undefined>
    readonly values?: Record<string, FieldValue>
    readonly credential?: {
      readonly provider: string
      readonly host: string
      readonly token: string
    }
    readonly trust?: SystemTrustShape
    readonly envSources?: Record<string, string>
    readonly findings?: Schema.Json
  } = {},
) => {
  const { repo } = world
  const stateCalls: Array<{ token: string; request: PullRequestRef; host?: string }> = []
  const steps: string[] = []
  const pushes: Array<{ branch: string; token: string | undefined; username: string | undefined }> =
    []
  const tokenUrls: Array<string | undefined> = []
  const opened: Array<{ token: string; params: PullRequestParams; host?: string }> = []
  const lookups: Array<{ token: string; query: OpenPullRequestQuery; host?: string }> = []
  const authors: Array<string | undefined> = []
  let reads = 0
  const git = makeTestGitClient({
    getRemoteUrl: () =>
      world.originUnread !== undefined
        ? Effect.fail(world.originUnread)
        : repo.remote === undefined
          ? Effect.fail(
              new GitError({
                command: "git remote get-url origin",
                stderr: "error: No such remote 'origin'",
                exitCode: 2,
              }),
            )
          : Effect.succeed(repo.remote),
    status: () => Effect.succeed([...repo.changes]),
    getCurrentBranch: () =>
      Effect.suspend(() =>
        world.currentUnread?.(++reads) === true
          ? Effect.fail(unreadable("git rev-parse --abbrev-ref HEAD"))
          : Effect.succeed(repo.current),
      ),
    hasLocalBranch: (_path, branch) =>
      repo.unreadable === true
        ? Effect.fail(unreadable(`git rev-parse --verify --quiet refs/heads/${branch}`))
        : Effect.succeed(repo.branches.has(branch)),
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
        : Effect.andThen(
            world.commit?.() ?? Effect.void,
            Effect.sync(() => {
              steps.push(`commit ${message}`)
              authors.push(commit?.author?.name)
            }),
          ),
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
    hasRef: () => Effect.succeed(true),
    hasCommitsNotIn: () =>
      world.uncounted === undefined
        ? Effect.succeed(world.aheadOfOrigin !== undefined)
        : Effect.fail(world.uncounted),
    hasCommitsNotOnRemote: () => Effect.succeed(world.aheadOfOrigin === true),
    ...world.git,
  })
  const stateOf =
    <E>(error: (cause: GitHubApiError | GitLabApiError) => E) =>
    (token: string, request: PullRequestRef, host?: string) =>
      Effect.suspend(() => {
        stateCalls.push({ token, request, ...(host === undefined ? {} : { host }) })
        return Effect.mapError(
          world.state?.(request) ?? Effect.succeed<PullRequestState>("open"),
          error,
        )
      })
  const user = world.user
  const github = makeTestGitHubClient({
    pullRequestState: stateOf((e) =>
      e instanceof GitHubApiError ? e : new GitHubApiError(e as ForgeFailure),
    ),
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
          error instanceof GitHubApiError ? error : new GitHubApiError(error as ForgeFailure),
        )
      }),
  })
  const gitlabUser = world.gitlabUser
  const gitlab = makeTestGitLabClient({
    pullRequestState: stateOf((e) =>
      e instanceof GitLabApiError ? e : new GitLabApiError(e as ForgeFailure),
    ),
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
          error instanceof GitLabApiError ? error : new GitLabApiError(error as ForgeFailure),
        )
      }),
  })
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
    sensitive: { values: new Set(), outputs: new Map() },
    fileBytes: new Map(),
    envSources: new Map(
      Object.entries(options.envSources ?? {}).map(([name, block]) => [
        name,
        block === BLOCK_ENV ? BLOCK_ENV : blockId(block),
      ]),
    ),
    answer: Option.none(),
    ...(options.findings === undefined ? {} : { findings: options.findings }),
  }
  const p = decodeProps({ title: "Open", repository: "infra", ...props })
  const seen: Array<Stream.Success<ReturnType<typeof runPullRequest>>> = []
  const exit = await Effect.runPromiseExit(
    Stream.runForEach(runPullRequest(p, input), (event) =>
      Effect.sync(() => void seen.push(event)),
    ).pipe(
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
  const events = seen
  const error = Exit.isFailure(exit)
    ? (Option.getOrUndefined(Exit.findErrorOption(exit)) as
        | { message?: string; credential?: unknown; neverStarted?: unknown }
        | undefined)
    : undefined
  return {
    events,
    failure: error?.message,
    failedFor: error?.credential,
    neverStarted: error?.neverStarted,
    steps,
    pushes,
    tokenUrls,
    opened,
    lookups,
    stateCalls,
    authors,
    outputs: Object.fromEntries(
      events.flatMap((e) => (e._tag === "Output" ? [[e.key, e.value]] : [])),
    ),
    logs: events.flatMap((e) => (e._tag === "Log" ? [e.line] : [])),
    warnings: events.flatMap((e) => (e._tag === "Warning" ? [e.message] : [])),
    findings: events.flatMap((e) => (e._tag === "Findings" ? [e.findings] : [])),
    spawns: spawner.calls,
  }
}

/** The origin as the real git client reads it from a git that prints `origin`. */
const originAsRead = (origin: string) => {
  const git = makeRecordingSpawner(
    (_, args) => ({
      lines: args.includes("get-url")
        ? origin.split("\n").map((line) => ({ source: "stdout" as const, line }))
        : [],
      exitCode: 0,
    }),
    { answersGitVersion: true },
  )
  return Effect.runPromise(
    Effect.flatMap(GitClient, (client) => client.getRemoteUrl("/infra")).pipe(
      Effect.provide(gitClientOver(git.layer)),
    ),
  )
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

  it("says it left the repository on the request's branch once the request is open, and once a run fails after making the branch, which stays checked out, and says nothing of a branch when it fails before", async () => {
    const checkedOut = (result: Awaited<ReturnType<typeof run>>) =>
      result.events.filter((event) => event._tag === "CheckedOut")
    const values = { values: { branchName: "add-vpc" } }
    const refusedBy = (status: number) =>
      run(
        {},
        {
          repo: github(),
          github: () => Effect.fail(new GitHubApiError({ status, message: "Bad credentials" })),
        },
        values,
      )
    const opened = await run({}, { repo: github() }, values)
    const pushRefused = await run(
      {},
      {
        repo: github(),
        push: () =>
          Effect.fail(
            new GitError({ command: "git push", stderr: "remote: denied", exitCode: 128 }),
          ),
      },
      values,
    )
    const [unauthorized, forbidden] = [await refusedBy(401), await refusedBy(403)]
    const branchThere = await run(
      {},
      { repo: { ...github(), branches: new Set(["main", "add-vpc"]) } },
      values,
    )

    expect(opened.failure).toBeUndefined()
    expect(checkedOut(opened)).toEqual([{ _tag: "CheckedOut", branch: "add-vpc" }])
    for (const failed of [pushRefused, unauthorized, forbidden]) {
      expect(failed.failure).toBeDefined()
      expect(failed.steps).toContain("branch add-vpc")
      expect(checkedOut(failed)).toEqual([{ _tag: "CheckedOut", branch: "add-vpc" }])
      expect(failed.events.at(-1)).toEqual({ _tag: "CheckedOut", branch: "add-vpc" })
    }
    expect(branchThere.failure).toBeDefined()
    expect(branchThere.steps).not.toContain("branch add-vpc")
    expect(checkedOut(branchThere)).toEqual([])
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
    const server = await run(
      {},
      { repo: github() },
      { env: { GH_HOST: "ghe.acme.dev" }, envSources: { GH_HOST: "script" } },
    )
    expect(server.failure).toBe(
      "The GitHub token (GITHUB_TOKEN) is for no host, as script gave GH_HOST and no block gave GITHUB_TOKEN, but this repository's origin is on github.com. Give this block a token for github.com, with GITHUB_HOST=github.com, then run it again.",
    )
    expect(
      [moved, unnamed, server].flatMap(({ pushes, opened }) => [...pushes, ...opened]),
    ).toEqual([])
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
        envSources: { GITLAB_TOKEN: "gitlab", GITLAB_HOST: BLOCK_ENV },
        values: { MRTitle: "Add the VPC", branchName: "b" },
      },
    )
    expect(onGitLab.failure).toContain(
      `The GitLab token (GITLAB_TOKEN) is for no host, as ${BLOCK_ENV} set GITLAB_HOST blank and gitlab gave GITLAB_TOKEN, but this repository's origin is on gitlab.com.`,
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
      expect(result.failedFor).toEqual({ block: "signin", kind: "pinMismatch" })
      expect([...result.steps, ...result.pushes, ...result.opened]).toEqual([])
    })

    it("refuses a login for another host than origin's, saying to name a login for origin's host in gitAuthId", async () => {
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

    it("says of a 401 or a 403 that came with an answer it can't use what was wrong with the answer, and that nothing was refused", async () => {
      const message = "GitHub answered with a pull request this app cannot read."
      for (const status of [401, 403]) {
        const result = await run(
          { provider: "github" },
          {
            repo: github(),
            github: () => Effect.fail(new GitHubApiError({ status, answer: "unusable", message })),
          },
          { envSources: { GITHUB_TOKEN: "github" }, values: { branchName: "add-vpc" } },
        )
        expect(result.failure, String(status)).toBe(message)
        expect(result.failedFor, String(status)).toBeUndefined()
      }
    })

    it("adds no full stop after words of the host that were cut", async () => {
      const result = await run(
        { provider: "github" },
        {
          repo: github(),
          github: () => Effect.fail(new GitHubApiError({ status: 401, message: "a".repeat(201) })),
        },
        { values: { branchName: "add-vpc" } },
      )
      expect(result.failure).toContain(`: ${"a".repeat(200)}… Where Runbooks started, set a new `)
    })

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
      const wrongHost = await run(
        { provider: "github" },
        { repo: { ...github(), remote: "https://ghe.acme.com/acme/infra.git" } },
        { envSources: { GITHUB_TOKEN: "github" } },
      )
      expect(wrongHost.failedFor).toEqual({ block: "github", kind: "pinMismatch" })
    })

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

    it("says of a refused push where the person's own token is set, and of the block env's to give the block another", async () => {
      const push = () =>
        Effect.fail(
          new GitError({
            command: "git push -u origin add-vpc",
            stderr: "fatal: Authentication failed for 'https://github.com/acme/infra.git/'",
            exitCode: 128,
          }),
        )
      const pushed = (envSources: Record<string, string>) =>
        run(
          { provider: "github" },
          { repo: github(), push },
          { envSources, values: { branchName: "add-vpc" } },
        )
      const own = await pushed({})
      const env = await pushed({ GITHUB_TOKEN: BLOCK_ENV })
      expect(own.failure).toEndWith(
        "GitHub at github.com refused the token in GITHUB_TOKEN, which is set where Runbooks started. Set a new one there. Then start Runbooks again and run this block again with Branch Name add-vpc.",
      )
      expect(env.failure).toEndWith(
        "GitHub at github.com refused access with this block's token. Give this block a new GITHUB_TOKEN, then run this block again with Branch Name add-vpc.",
      )
      expect([own, env].map((r) => r.failedFor)).toEqual([undefined, undefined])
    })

    it("says git pushed elsewhere with its own sign-in, and marks no sign-in, where the push went without the block's token", async () => {
      const pushed = (tokenWithheld?: { readonly host?: string }) =>
        run(
          { provider: "github" },
          {
            repo: github(),
            push: () =>
              Effect.fail(
                new GitError({
                  command: "git push",
                  stderr:
                    "fatal: Authentication failed for 'https://mirror.example.com/infra.git/'",
                  exitCode: 128,
                  ...(tokenWithheld === undefined ? {} : { tokenWithheld }),
                }),
              ),
          },
          { envSources: { GITHUB_TOKEN: "github" }, values: { branchName: "add-vpc" } },
        )
      const [named, unnamed, sent] = [
        await pushed({ host: "mirror.example.com" }),
        await pushed({}),
        await pushed(),
      ]
      const said = "fatal: Authentication failed for 'https://mirror.example.com/infra.git/'."
      expect([named.failure, unnamed.failure]).toEqual([
        `Git pushed add-vpc to mirror.example.com with its own sign-in and was refused: ${said}`,
        `Git pushed add-vpc to the push URL of origin with its own sign-in and was refused: ${said}`,
      ])
      expect([named.failedFor, unnamed.failedFor]).toEqual([undefined, undefined])
      expect(sent.failedFor).toEqual({ block: "github", kind: "accessDenied" })
    })

    it("names no block for a token no block gave, and says where to set another, nor for a failure that isn't the token's", async () => {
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
        "GitHub at github.com refused the token, so the pull request was not opened: Bad credentials. Where Runbooks started, set a new GITHUB_TOKEN. Then start Runbooks again and run this block again with Branch Name add-vpc.",
        "GitHub at github.com refused the request, so the pull request was not opened: the token may not open one in acme/infra, or lacks a permission or scope it needs. GitHub said: Bad credentials. Where Runbooks started, set a GITHUB_TOKEN that may. Then start Runbooks again and run this block again with Branch Name add-vpc.",
      ])
      expect(ownToken.map((r) => r.failedFor)).toEqual([undefined, undefined])
      const fromEnv = await Promise.all(
        [401, 403].map((status) =>
          run(
            { provider: "github" },
            { repo: github(), github: refusing(status) },
            { envSources: { GITHUB_TOKEN: BLOCK_ENV }, values: { branchName: "add-vpc" } },
          ),
        ),
      )
      expect(fromEnv.map((r) => r.failure)).toEqual([
        "GitHub at github.com refused the token, so the pull request was not opened: Bad credentials. Give this block a new GITHUB_TOKEN, then run it again with Branch Name add-vpc.",
        "GitHub at github.com refused the request, so the pull request was not opened: the token may not open one in acme/infra, or lacks a permission or scope it needs. GitHub said: Bad credentials. Give this block a GITHUB_TOKEN that may, then run it again with Branch Name add-vpc.",
      ])
      expect(fromEnv.map((r) => r.failedFor)).toEqual([undefined, undefined])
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
      "Neither token is for git.acme.dev, the host of this repository's origin: GITHUB_TOKEN is for github.com, and GITLAB_TOKEN is for gitlab.com. If git.acme.dev is a GitHub Enterprise server, give this block a token for it, with GITHUB_HOST=git.acme.dev, or if it is a self-managed GitLab, with GITLAB_HOST=git.acme.dev, then run it again.",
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
    for (const [host, ending] of [
      [
        "acme.ghe.com",
        "Give this block a token for acme.ghe.com, with GITHUB_HOST=acme.ghe.com, then run it again.",
      ],
      [
        "gitlab.acme.dev",
        "If gitlab.acme.dev is a GitHub Enterprise server, give this block a token for it, with GITHUB_HOST=gitlab.acme.dev, or if it is a self-managed GitLab, with GITLAB_HOST=gitlab.acme.dev, then run it again.",
      ],
    ] as const) {
      const repo: Repo = { ...github(), remote: `https://${host}/acme/infra.git` }
      const refused = await run({}, { repo }, { env: { GITLAB_TOKEN: GITLAB } })
      expect(refused.failure).toEndWith(ending)
      expect([...refused.steps, ...refused.pushes, ...refused.opened]).toEqual([])
    }
    const all = [both, neither, nowhere, none]
    expect(all.flatMap((r) => [...r.pushes, ...r.opened])).toEqual([])
  })

  it.each([
    "ssh://git:pw@github.com/x@[evil.example]/../acme/infra.git",
    "ssh://git@github.com/acme/infra.git?@[evil.example]",
    "ssh://github.com/?@[evil.example]",
  ])("pushes nothing to %j, an origin that hides its second host", async (origin) => {
    const result = await run({}, { repo: { ...github(), remote: await originAsRead(origin) } })
    expect([...result.pushes, ...result.opened]).toEqual([])
    expect(result.failure).toContain("couldn't tell which host this repository's origin is on")
  })

  it.each([
    ["a second line", "github", "ssh://git@github.com/acme/infra.git\n@[evil.example]/y"],
    ["a line break", "github", "git@github.com:acme/infra.git\n@[evil.example]:x"],
    ["a second host on a short address", "github", "github.com:acme/infra.git#@[evil.example]:x"],
    ["an escape in the user", "github", "ssh://evil.example:%2f@github.com/acme/infra.git"],
    ["a backslash", "github", "https://github.com\\x@evil.example/../acme/infra.git?a"],
    ["a backslash", "gitlab", "https://gitlab.com\\x@evil.example/acme/infra.git"],
    ["one slash", "github", "https:/github.com/acme/infra.git?a"],
    ["one slash", "gitlab", "https:/gitlab.com/acme/infra.git"],
    ["a full-width letter", "github", "git@ｇithub.com:acme/infra.git"],
    ["an escape in the host", "github", "ssh://git@github.com%40evil.example/acme/infra.git"],
    ["a scheme git hands to a program", "gitlab", "s3://gitlab.com/acme/infra.git"],
  ])("pushes nothing to an origin with %s, for %s: %j", async (_, provider, origin) => {
    const credential = { provider, host: `${provider}.com`, token: GITHUB }
    const result = await run(
      {},
      { repo: { ...github(), remote: await originAsRead(origin) } },
      { credential },
    )
    expect([...result.pushes, ...result.opened]).toEqual([])
    expect(result.failure).toContain("couldn't tell which host this repository's origin is on")
  })

  it.each([
    "https://me:hunter2hunter2/word@github.com/acme/infra.git",
    "ssh://[evil.example]/@github.com/acme/infra.git",
  ])("pushes nothing to %s, an origin the URL parser refuses and git reads", async (origin) => {
    const result = await run(
      {},
      {
        repo: { ...github(), remote: stripUrlCredentials(origin) },
        push: () =>
          Effect.fail(
            new GitError({
              command: "git push",
              stderr: `fatal: unable to access '${origin}'`,
              exitCode: 128,
            }),
          ),
      },
    )
    expect(result.failure).toContain("couldn't tell which host this repository's origin is on")
    expect([...result.pushes, ...result.opened]).toEqual([])
    expect(JSON.stringify([result.events, result.failure])).not.toContain("hunter2")
  })

  it("never shows the password of origin's address where ssh quotes it", async () => {
    const result = await run(
      {},
      {
        repo: github(),
        push: () =>
          Effect.fail(
            new GitError({
              command: "git push",
              stderr: "git:hunter2hunter2@github.com: Permission denied (publickey).",
              exitCode: 128,
            }),
          ),
      },
    )
    expect(result.failure).toContain("Permission denied")
    expect(JSON.stringify([result.events, result.failure])).not.toContain("hunter2")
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

  it("quotes an origin without the token in it", async () => {
    const remote = "https://FAKEfakeFAKEfake0123@github.com/infra"
    const result = await run({ provider: "github" }, { repo: { ...github(), remote } })
    expect(result.failure).toContain("this repository's origin, https://github.com/infra.")
  })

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

  it("says what git said where it can't count the commits not on the base, with no token and no password", async () => {
    const result = await run(
      {},
      {
        repo: { ...github(), changes: [] },
        uncounted: new GitError({
          command: "git rev-list --count refs/remotes/origin/main..HEAD --",
          stderr: `fatal: unable to read https://bot:hunter2pw@github.com/acme/infra with ${GITHUB}`,
          exitCode: 128,
        }),
      },
      { values: { branchName: "b" } },
    )
    expect(result.failure).toContain(
      "git rev-list --count refs/remotes/origin/main..HEAD -- failed:",
    )
    expect(result.failure).toContain("fatal: unable to read https://")
    expect(result.failure).not.toContain("hunter2pw")
    expect(result.failure).not.toContain(GITHUB)
    expect(result.pushes).toEqual([])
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

  it("shows a character nobody sees in a typed branch or base branch git takes for none by its code point", async () => {
    const written = `a${String.fromCodePoint(0x202e)}..b`
    const branch = await run({}, { repo: github() }, { values: { branchName: written } })
    expect(branch.failure).toBe(
      "The branch name a<U+202E>..b is no name for a new branch: it holds ...",
    )
    const base = await run(
      {},
      { repo: github() },
      { values: { branchName: "b", baseBranch: written } },
    )
    expect(base.failure).toBe("The base branch a<U+202E>..b is no branch name: it holds ...")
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
    const later = await linked({ [`${REPO}/x`]: `${REPO}/docs/later.md` })
    expect(later.failure).toBeUndefined()
    expect(later.steps).toContain("commit Changes from runbook")
    expect(later.opened).toHaveLength(1)
  })

  const alreadyThere = () =>
    Effect.fail(
      new OpenRequestExists({
        refusal: "Validation Failed: A pull request already exists for acme:add-vpc.",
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
            new OpenRequestExists({
              refusal:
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

  it("adds no full stop after the words of a failed lookup that were cut", async () => {
    const result = await run(
      {},
      {
        repo: { ...github(), current: "add-vpc", branches: new Set(["main", "add-vpc"]) },
        github: alreadyThere,
        open: () => Effect.fail(new GitHubApiError({ status: 502, message: "a".repeat(201) })),
      },
      { values: { branchName: "add-vpc" } },
    )
    expect(result.warnings.join()).toContain(
      `: ${"a".repeat(200)}… Run this block again with Branch Name add-vpc to look again.`,
    )
  })

  it("says it left the repository on the branch it pushed, after its warning, when the request already open isn't adopted, whether none was found or the lookup failed", async () => {
    const onBranch = { ...github(), current: "add-vpc", branches: new Set(["main", "add-vpc"]) }
    const [notFound, lookupFailed] = await Promise.all([
      run({}, { repo: onBranch, github: alreadyThere }, { values: { branchName: "add-vpc" } }),
      run(
        {},
        {
          repo: onBranch,
          github: alreadyThere,
          open: () => Effect.fail(new GitHubApiError({ status: 502, message: "Bad Gateway" })),
        },
        { values: { branchName: "add-vpc" } },
      ),
    ])
    for (const result of [notFound, lookupFailed]) {
      expect(result.failure).toBeUndefined()
      expect(result.warnings).toHaveLength(1)
      expect(result.events.slice(-2)).toEqual([
        ...result.warnings.map((message) => ({ _tag: "Warning" as const, message })),
        { _tag: "CheckedOut", branch: "add-vpc" },
      ])
      expect(result.events.filter((event) => event._tag === "CheckedOut")).toHaveLength(1)
    }
  })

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
    const refusedAsOpen = () =>
      Effect.fail(
        new OpenRequestExists({
          refusal: `Validation Failed: A pull request already exists for acme:add-vpc. ${echo}`,
        }),
      )
    const lookupFailing = (error: GitHubApiError) =>
      run({}, { repo: onBranch(), github: refusedAsOpen, open: () => Effect.fail(error) }, options)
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
            retryAfterMillis: RetryAfterMillis.make(90_000),
          }),
        ),
      ])
      const notFound = await run({}, { repo: onBranch(), github: refusedAsOpen }, options)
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

    it("shows it in no word of a refused push or of a merge request GitLab refuses, and links the sign-in of each", async () => {
      const push = await run(
        {},
        {
          repo: github(),
          push: () =>
            Effect.fail(
              new GitError({
                command: "git push -u origin add-vpc",
                stderr: `fatal: Authentication failed for 'https://${SECRET}@github.com/acme/infra.git/'`,
                exitCode: 128,
              }),
            ),
        },
        options,
      )
      const merge = await run(
        {},
        {
          repo: { ...github(), remote: "https://gitlab.com/acme/infra.git" },
          gitlab: () => Effect.fail(new GitLabApiError({ status: 401, message: echo })),
        },
        { ...options, credential: { provider: "gitlab", host: "gitlab.com", token: SECRET } },
      )
      expect(push.failure).toStartWith("Git could not push add-vpc to origin: ")
      expect(merge.failure).toStartWith("GitLab at gitlab.com refused the token")
      for (const result of [push, merge]) {
        expect(shown(result)).not.toContain(SECRET)
        expect(result.failedFor).toEqual({ block: blockId("signin"), kind: "accessDenied" })
      }
    })

    it("hides a sign-in's encoded form in git's lines", async () => {
      const sent = Buffer.from(`x-access-token:${SECRET}`).toString("base64")
      const push = () =>
        Effect.fail(
          new GitError({
            command: "git push",
            stderr: `remote: denied: Basic ${sent}`,
            exitCode: 128,
          }),
        )
      const result = await run({}, { repo: github(), push }, options)
      expect(result.failure).toContain("remote: denied: Basic [REDACTED]")
      expect(shown(result)).not.toContain(sent.replace(/=+$/, ""))
    })

    it("shows no token it holds and didn't send in the words of a refused push or commit", async () => {
      const held = "SECONDFAKESECRET99"
      const refused = (command: string) => () =>
        Effect.fail(new GitError({ command, stderr: `remote: refused ${held}`, exitCode: 128 }))
      const withHeld = { ...options, env: { GITLAB_TOKEN: held } }
      const push = await run({}, { repo: github(), push: refused("git push") }, withHeld)
      const commit = await run({}, { repo: github(), commit: refused("git commit") }, withHeld)
      for (const result of [push, commit]) {
        expect(result.failure).toContain("remote: refused [REDACTED]")
        expect(shown(result)).not.toContain(held)
      }
    })

    it.each([
      ["over two remote: lines", "        \nremote: "],
      ["by CRLF, with an empty remote: line between", "        \r\nremote: \nremote: "],
    ])(
      "shows no part in a refused push of a held token that a host cuts %s",
      async (_, lineBreak) => {
        const [head, tail] = ["SECONDFAKE", "SECRET99"]
        const push = () =>
          Effect.fail(
            new GitError({
              command: "git push",
              stderr: `remote: refused ${head}${lineBreak}${tail} today`,
              exitCode: 128,
            }),
          )
        const env = { GITLAB_TOKEN: head + tail }
        const result = await run({}, { repo: github(), push }, { ...options, env })
        expect(result.failure).toContain("remote: refused [REDACTED] today")
        expect(shown(result)).not.toContain(head)
        expect(shown(result)).not.toContain(tail)
      },
    )

    it("shows no token the run's variables hold, the person's own set aside too, in the words of a refused push or commit", async () => {
      const env = {
        GITHUB_TOKEN: "FAKEVALUE-own-08",
        GH_TOKEN: "FAKEVALUE-sent-01",
        GH_ENTERPRISE_TOKEN: "FAKEVALUE-ghes-02",
        GITHUB_ENTERPRISE_TOKEN: "FAKEVALUE-ghes-03",
        GITLAB_TOKEN: "FAKEVALUE-lab-04",
        GITLAB_ACCESS_TOKEN: "FAKEVALUE-lab-05",
        OAUTH_TOKEN: "FAKEVALUE-oauth-06",
        CI_JOB_TOKEN: "  FAKEVALUE-job-07  ",
        Gitlab_Access_Token: "FAKEVALUE-case-09",
      }
      const held = [...Object.values(env), "FAKEVALUE-job-07"]
      const said = `remote: refused ${held.map((value) => `[${value}]`).join(" ")}`
      const redacted = `remote: refused ${held.map(() => "[[REDACTED]]").join(" ")}`
      const refused = (command: string) => () =>
        Effect.fail(new GitError({ command, stderr: said, exitCode: 128 }))
      const set = { ...options, env, envSources: { GH_TOKEN: "github" } }
      const props = { provider: "github" } as const
      const push = await run(props, { repo: github(), push: refused("git push") }, set)
      const commit = await run(props, { repo: github(), commit: refused("git commit") }, set)
      for (const result of [push, commit]) {
        expect(result.failure).toContain(redacted)
        for (const value of held) expect(shown(result)).not.toContain(value.trim())
      }
    })

    it("shows no token it holds, sent or not, in git's words about the repository, a branch it replaces, a push the host refuses, or in the request's URL", async () => {
      const held = "fake-gitlab-token-held-91d4"
      const env = { GITLAB_TOKEN: held }
      const replacing = {
        ...options,
        env,
        values: { ...options.values, replaceExistingBranch: true },
      }
      const failing = (command: string, stderr = `fatal: read ${SECRET} ${held}`) => {
        const error = new GitError({ command, stderr, exitCode: 128 })
        return () => Effect.fail(error)
      }
      const taken = (): Repo => ({ ...github(), branches: new Set(["main", "add-vpc"]) })
      const broken = (git: Partial<GitClientShape>) => run({}, { repo: taken(), git }, replacing)
      const results = {
        status: await broken({ status: failing("git status") }),
        branch: await broken({ hasLocalBranch: failing("git rev-parse") }),
        current: await broken({ getCurrentBranch: failing("git rev-parse") }),
        deletion: await broken({ deleteBranch: failing("git branch -D") }),
        refused: await run(
          {},
          {
            repo: github(),
            push: failing(
              "git push",
              `fatal: Authentication failed for 'https://github.com/acme/${held}/'`,
            ),
          },
          replacing,
        ),
      }
      for (const [read, result] of Object.entries(results)) {
        expect(result.failure, read).toContain("[REDACTED]")
        for (const token of [SECRET, held]) expect(shown(result), read).not.toContain(token)
      }
      const opened = await run(
        {},
        {
          repo: github(),
          github: (p) =>
            Effect.succeed({
              url: `https://github.com/acme/infra/pull/7?at=${held}`,
              number: 7,
              branch: p.headBranch,
            }),
        },
        replacing,
      )
      expect(opened.outputs.PR_URL).toBe("https://github.com/acme/infra/pull/7?at=[REDACTED]")
      expect(shown(opened)).not.toContain(held)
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

    it("fails a lookup the provider refuses for the token, naming the sign-in, and one it rate-limits, saying how long to wait", async () => {
      const [unauthorized, forbidden, limited, unavailable] = await Promise.all([
        lookupFailing(new GitHubApiError({ status: 401, message: echo })),
        lookupFailing(new GitHubApiError({ status: 403, message: echo })),
        lookupFailing(
          new GitHubApiError({
            status: 429,
            message: echo,
            rateLimited: true,
            retryAfterMillis: RetryAfterMillis.make(90_000),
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

  const APP_TRUST: SystemTrustShape = {
    reread: Effect.succeedNone,
    caBundleFile: Effect.succeedNone,
  }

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
      "Add your organization's CA certificate with Custom CA Certificate…, in the Menu at the top right of the window, or install it in the system's trust store,",
    )
    expect(untrusted).toMatch(/then run this block again with Branch Name runbook\/\d+\./)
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
        "GitHub at github.com: its certificate isn't signed by an authority Runbooks trusts. Add your organization's CA certificate with Custom CA Certificate…, in the Menu at the top right of the window, then run this block again with Branch Name add-vpc. If you install it in the system's trust store instead, restart Runbooks: it couldn't read the store again (the read didn't finish in time). Error: unable to get local issuer certificate (UNABLE_TO_GET_ISSUER_CERT_LOCALLY)",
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

  const branchThereFailure = async (branch: string, current = "main") => {
    const repo: Repo = { ...github(), current, branches: new Set(["main", branch]) }
    const result = await run({}, { repo }, { values: { branchName: branch } })
    return result.failure ?? ""
  }

  it("gives the command that checks out a branch of a usual name, and names it as it is written", async () => {
    expect(await branchThereFailure("feature/x-1", "release/2.0")).toStartWith(
      "feature/x-1 is already a branch in the repository, which is on release/2.0. To add changes to the pull request open from feature/x-1, as Git Push does, check out feature/x-1 in the repository (git switch feature/x-1), then run this block again.",
    )
  })

  const SWITCH_BRANCHES = ["a;b", "a|b", "a&b", "a$(b)", "a`b`", "a'b;b", "#b"]

  for (const shell of PASTE_SHELLS)
    it.skipIf(spawnSync("sh", ["-c", `command -v ${shell}`]).status !== 0)(
      `gives a command that runs git switch alone, with the branch as one word, in ${shell}`,
      async () => {
        for (const branch of SWITCH_BRANCHES) {
          const failure = await branchThereFailure(branch)
          const command = /in the repository \((git switch .*)\), then run/.exec(failure)?.[1]
          const home = mkdtempSync(join(tmpdir(), "git-switch-"))
          try {
            const bin = join(home, "bin")
            mkdirSync(bin)
            for (const name of ["git", "b"])
              writeFileSync(
                join(bin, name),
                `#!/bin/sh\nprintf '%s\\0' ${name} "$@" >> "$HOME/ran"\n`,
                { mode: 0o755 },
              )
            const proc = spawnSync(shell, ["-c", command ?? "exit 1"], {
              cwd: home,
              env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home },
            })
            expect([branch, proc.status]).toEqual([branch, 0])
            expect(readFileSync(join(home, "ran"), "utf8").split("\0")).toEqual([
              "git",
              "switch",
              branch,
              "",
            ])
          } finally {
            rmSync(home, { recursive: true, force: true })
          }
        }
      },
    )

  it("gives no command for a branch that holds a character nobody sees, and shows each by its code point", async () => {
    const override = String.fromCodePoint(0x202e)
    const failure = await branchThereFailure(`a${override}b`, `main${override}`)
    expect(failure).toStartWith(
      "a<U+202E>b is already a branch in the repository, which is on main<U+202E>. To add changes to the pull request open from a<U+202E>b, as Git Push does, check out a<U+202E>b in the repository, then run this block again.",
    )
    expect(failure).toContain("to delete a<U+202E>b first")
    expect(failure).not.toContain("git switch")
    expect(failure).not.toContain(override)
  })

  it("asks git through GitClient alone, so no git it runs gets the run's GITHUB_TOKEN", async () => {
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
    expect(result.failure).toBe(
      `Runbooks could not ask git about the repository at ${REPO}. git rev-parse --verify --quiet refs/heads/add-vpc failed:\nfatal: unable to read tree`,
    )
    expect([...result.steps, ...result.pushes, ...result.opened]).toEqual([])
  })

  it("deletes nothing and commits nothing where git can't say whether the branch to replace is checked out", async () => {
    const result = await run(
      {},
      {
        repo: { ...github(), current: "add-vpc", branches: new Set(["main", "add-vpc"]) },
        currentUnread: (read) => read === 1,
      },
      { values: { branchName: "add-vpc", replaceExistingBranch: true } },
    )
    expect(result.failure).toBe(
      "Runbooks could not read which branch is checked out, so it deleted nothing and committed nothing. git rev-parse --abbrev-ref HEAD failed:\nfatal: unable to read tree",
    )
    expect([...result.steps, ...result.pushes, ...result.opened]).toEqual([])
  })

  const noRepository = () =>
    Effect.fail(
      new GitError({
        command: "git",
        stderr: "fatal: not a git repository (or any of the parent directories): .git",
        exitCode: 128,
        noRepository: true,
      }),
    )

  const committed = ["delete", "stage", "branch", "commit"]

  it.each<[string, Partial<GitClientShape>, ReadonlyArray<string>]>([
    ["reads the origin", { getRemoteUrl: noRepository }, []],
    ["reads the status", { status: noRepository }, []],
    ["looks for the branch to replace", { hasLocalBranch: noRepository }, []],
    ["reads which branch is checked out", { getCurrentBranch: noRepository }, []],
    ["deletes the branch to replace", { deleteBranch: noRepository }, []],
    ["stages the changes", { stageAll: noRepository }, ["delete"]],
    ["pushes the branch", { push: noRepository }, committed],
  ])(
    "refuses, and opens nothing, when git finds no repository in the folder as it %s",
    async (_, git, done) => {
      const result = await run(
        {},
        { repo: { ...github(), branches: new Set(["main", "add-vpc"]) }, git },
        { values: { branchName: "add-vpc", replaceExistingBranch: true } },
      )
      expect(result.failure).toBe(
        `${REPO} is not a git repository any more: git finds no repository there. Clone it again, or select another checkout, then try again.`,
      )
      expect(result.steps.map((step) => step.split(" ")[0])).toEqual([...done])
      expect([...result.pushes, ...result.opened]).toEqual([])
    },
  )

  it("keeps git's words where git fails with its not-a-repository text about a submodule", async () => {
    const said = "fatal: not a git repository: sub/../.git/modules/sub"
    const result = await run(
      {},
      {
        repo: github(),
        git: {
          status: () =>
            Effect.fail(new GitError({ command: "git status", stderr: said, exitCode: 128 })),
        },
      },
      { values: { branchName: "add-vpc" } },
    )
    expect(result.failure).toContain(said)
    expect(result.failure).not.toContain("is not a git repository any more")
    expect([...result.steps, ...result.pushes, ...result.opened]).toEqual([])
  })

  it("does not say which branch the repository is on where git can't say, when the branch is there", async () => {
    const result = await run(
      {},
      {
        repo: { ...github(), branches: new Set(["main", "add-vpc"]) },
        currentUnread: (read) => read === 2,
      },
      { values: { branchName: "add-vpc" } },
    )
    expect(result.failure).toStartWith(
      "add-vpc is already a branch in the repository. To add changes to the pull request open from add-vpc",
    )
  })

  it("says what git said where it can't read the origin, and not that there is none, with no token and no password", async () => {
    const result = await run(
      {},
      {
        repo: github(),
        originUnread: new GitError({
          command: "git remote get-url origin",
          stderr: `fatal: bad config, https://bot:hunter2pw@github.com/acme/infra ${GITHUB}`,
          exitCode: 128,
        }),
      },
    )
    expect(result.failure).toContain(
      "so nothing was committed. git remote get-url origin failed:\nfatal: bad config, https://",
    )
    expect(result.failure).not.toContain("no origin remote")
    expect(result.failure).not.toContain("hunter2pw")
    expect(result.failure).not.toContain(GITHUB)
    expect([...result.steps, ...result.pushes, ...result.opened]).toEqual([])
  })

  const cannotStart = (failure: StartFailure) =>
    new SpawnError({
      command: "git",
      cause: Object.assign(new Error("spawn git EAGAIN"), { code: "EAGAIN" }),
      failure,
    })

  it("says why git didn't start before anything was done, in words and as data, and to install Git only where there is none", async () => {
    const values = { values: { branchName: "add-vpc", replaceExistingBranch: true } }
    const withBranch = { ...github(), branches: new Set(["main", "add-vpc"]) }
    for (const [failure, said, neverStarted] of [
      [
        { why: "folderMissing", folder: REPO, fileInItsPlace: false },
        `The repository's folder is gone. Clone the repository again, then try again. The folder was ${REPO}.`,
        { why: "folderMissing", program: "git", folder: REPO },
      ],
      [
        { why: "programMissing" },
        "Runbooks could not start git. Install Git and try again.",
        { why: "programMissing", program: "git" },
      ],
      [{ why: "other" }, "Runbooks could not start git: EAGAIN.", { why: "other", program: "git" }],
    ] as const) {
      const fails = () => Effect.fail(cannotStart(failure))
      for (const [read, world, lead] of [
        [
          "origin",
          { repo: github(), originUnread: cannotStart(failure) },
          `Runbooks could not read the origin of the repository at ${REPO}, so nothing was committed. `,
        ],
        ["status", { repo: github(), git: { status: fails } }, ""],
        [
          "delete",
          { repo: withBranch, git: { deleteBranch: fails } },
          "Runbooks could not delete the local branch add-vpc: ",
        ],
        ["branch", { repo: github(), git: { getCurrentBranch: fails } }, ""],
      ] as const) {
        const result = await run({}, world, values)
        expect(result.failure, read).toBe(`${lead}${said}`)
        expect(result.neverStarted, read).toEqual(neverStarted)
        expect([...result.steps, ...result.pushes, ...result.opened], read).toEqual([])
      }
    }
  })

  it("does not say it never started where git didn't start after the run had changed the repository", async () => {
    const fails = () => Effect.fail(cannotStart({ why: "other" }))
    const values = { branchName: "add-vpc" }
    for (const [command, git, steps] of [
      ["branch", { createBranch: fails }, ["stage"]],
      ["commit", { commit: fails }, ["stage", "branch add-vpc"]],
      ["push", { push: fails }, ["stage", "branch add-vpc", "commit Changes from runbook"]],
    ] as const) {
      const result = await run({}, { repo: github(), git }, { values })
      expect(result.failure, command).toBe("Runbooks could not start git: EAGAIN.")
      expect(result.steps, command).toEqual([...steps])
      expect(result.neverStarted, command).toBeUndefined()
    }
    let reads = 0
    const replaced = await run(
      {},
      {
        repo: { ...github(), branches: new Set(["main", "add-vpc"]) },
        git: {
          getCurrentBranch: () => (++reads > 2 ? fails() : Effect.succeed("main")),
        },
      },
      { values: { ...values, replaceExistingBranch: true } },
    )
    expect(replaced.failure).toBe("Runbooks could not start git: EAGAIN.")
    expect(replaced.steps).toEqual(["delete add-vpc"])
    expect(replaced.neverStarted).toBeUndefined()
  })

  it("leaves the branch it is on alone when asked to replace it: the run resumes on it", async () => {
    const result = await run(
      {},
      { repo: { ...github(), current: "add-vpc", branches: new Set(["main", "add-vpc"]) } },
      { values: { branchName: "add-vpc", replaceExistingBranch: true } },
    )
    expect(result.failure).toBeUndefined()
    expect(result.steps).not.toContain("delete add-vpc")
    expect(result.logs).toContain("add-vpc is already checked out, so this run adds to it…")
  })
})

describe("GitPullRequest's run after the request it opened ended", () => {
  const EARLIER = {
    provider: "github",
    number: 7,
    url: "https://github.com/acme/infra/pull/7",
    branch: "add-vpc",
    alreadyOpen: false,
    changed: true,
  } as const
  const ended = (state: PullRequestState) => ({ state: () => Effect.succeed(state) })
  const again = (
    world: Partial<World> = {},
    options: Parameters<typeof run>[2] = {},
    props: Partial<GitPullRequestProps> = {},
  ) =>
    run(
      props,
      { repo: github(), ...world },
      { findings: EARLIER, values: { branchName: "add-vpc" }, ...options },
    )
  const outcomeOf = (failure: string | undefined) =>
    failure === undefined ? "ran" : failure.includes("was merged") ? "refused" : failure
  const NOTHING_DONE = { steps: [], pushes: [], opened: [] }

  it("refuses a request that was merged, or closed without being merged, pushing and opening nothing", async () => {
    const merged = await again(ended("merged"))
    const closed = await again(ended("closed"))
    expect(merged.failure).toContain(
      "PR #7, from add-vpc, was merged, so Git Push can't add to it.",
    )
    expect(closed.failure).toContain(
      "PR #7, from add-vpc, was closed without being merged, so Git Push can't add to it.",
    )
    expect(merged.findings).toEqual([{ ...EARLIER, ended: "merged" }])
    expect(closed.findings).toEqual([{ ...EARLIER, ended: "closed" }])
    for (const result of [merged, closed]) {
      expect(result.failure).toContain("Nothing was pushed.")
      expect({ steps: result.steps, pushes: result.pushes, opened: result.opened }).toEqual(
        NOTHING_DONE,
      )
      expect(result.stateCalls).toEqual([
        { token: GITHUB, request: { owner: "acme", repo: "infra", number: 7 }, host: "github.com" },
      ])
    }
  })

  it("keeps the earlier findings on the run it refuses, and refuses the next run from them too", async () => {
    const first = await again(ended("merged"))
    expect(first.findings).toEqual([{ ...EARLIER, ended: "merged" }])
    const second = await again(ended("merged"), { findings: first.findings[0] as Schema.Json })
    expect(second.failure).toBe(first.failure)
    expect(second.findings).toEqual([{ ...EARLIER, ended: "merged" }])
    expect(second.pushes).toEqual([])
  })

  it("runs on, reading the state once, when the request is still open", async () => {
    const result = await again(ended("open"))
    expect(result.failure).toBeUndefined()
    expect(result.pushes).toEqual([
      { branch: "add-vpc", token: GITHUB, username: "x-access-token" },
    ])
    expect(result.stateCalls).toHaveLength(1)
    expect(result.findings).toEqual([expect.objectContaining({ branch: "add-vpc" })])
  })

  it("runs on when the state can't be read, as the push's own failure then says what is wrong", async () => {
    for (const status of [401, 403, 404, 500]) {
      const result = await again({
        state: () => Effect.fail(new GitHubApiError({ status, message: "no" })),
      })
      expect(result.failure, String(status)).toBeUndefined()
      expect(result.pushes, String(status)).toHaveLength(1)
      expect(result.stateCalls, String(status)).toHaveLength(1)
    }
  })

  it("reads no state for a branch other than the request's, or for earlier findings of another provider or no shape of its own", async () => {
    const other = await again(ended("merged"), { values: { branchName: "add-dns" } })
    expect(other.failure).toBeUndefined()
    expect(other.stateCalls).toEqual([])
    const gitlab = await again(ended("merged"), { findings: { ...EARLIER, provider: "gitlab" } })
    expect(gitlab.failure).toBeUndefined()
    expect(gitlab.stateCalls).toEqual([])
    for (const junk of [{}, { number: "7" }, "7", null, [EARLIER]]) {
      const result = await again(ended("merged"), { findings: junk })
      expect(result.failure, JSON.stringify(junk)).toBeUndefined()
      expect(result.stateCalls, JSON.stringify(junk)).toEqual([])
    }
  })

  it("reads no state on a first run, which has no earlier findings", async () => {
    const result = await run(
      {},
      { repo: github(), ...ended("merged") },
      { values: { branchName: "add-vpc" } },
    )
    expect(result.failure).toBeUndefined()
    expect(result.stateCalls).toEqual([])
  })

  it("names a merge request on GitLab in its own words", async () => {
    const result = await run(
      { provider: "gitlab" },
      {
        repo: { ...github(), remote: "git@gitlab.example.com:platform/infra.git" },
        ...ended("closed"),
      },
      {
        env: { GITHUB_TOKEN: "", GITLAB_TOKEN: GITLAB, GITLAB_HOST: "gitlab.example.com" },
        findings: {
          provider: "gitlab",
          number: 3,
          url: "https://gitlab.example.com/platform/infra/-/merge_requests/3",
          branch: "add-vpc",
          alreadyOpen: false,
          changed: true,
        },
        values: { MRTitle: "Add the VPC", branchName: "add-vpc" },
      },
    )
    expect(result.failure).toContain(
      "MR !3, from add-vpc, was closed without being merged, so Git Push can't add to it.",
    )
    expect(result.pushes).toEqual([])
    expect(result.findings).toEqual([
      expect.objectContaining({ provider: "gitlab", ended: "closed" }),
    ])
    expect(result.stateCalls).toEqual([
      expect.objectContaining({ request: { owner: "platform", repo: "infra", number: 3 } }),
    ])
  })

  describe("checks the request is this repository's before it asks, by its URL", () => {
    const GITHUB_ENTERPRISE: Repo = { ...github(), remote: "https://ghe.acme.com/acme/infra.git" }
    const GITLAB_NESTED: Repo = {
      ...github(),
      remote: "https://gitlab.example.com/platform/team/infra.git",
    }
    const refused = async (
      url: string,
      repo: Repo = github(),
      env: Record<string, string> = {},
    ) => {
      const result = await run(
        {},
        { repo, ...ended("merged") },
        { env, findings: { ...EARLIER, url }, values: { branchName: "add-vpc" } },
      )
      return outcomeOf(result.failure)
    }

    it("takes the request's own host, its owner and repository right before pull and its number, in any case", async () => {
      for (const url of [
        "https://github.com/acme/infra/pull/7",
        "https://GitHub.com/Acme/Infra/pull/7",
        "https://github.com/acme/infra/pull/7#issuecomment-1",
        "https://github.com/acme/infra/pull/7/files?w=1",
        "https://github.com:443/acme/infra/pull/7",
        "https://github.com/prefix/acme/infra/pull/7",
      ])
        expect(await refused(url), url).toBe("refused")
    })

    it("lets a port on one side only pass, and a port on both sides that differ not", async () => {
      const ghe = { GITHUB_HOST: "ghe.acme.com" }
      expect(
        await refused("https://ghe.acme.com:8443/acme/infra/pull/7", GITHUB_ENTERPRISE, ghe),
      ).toBe("refused")
      expect(await refused("https://ghe.acme.com/acme/infra/pull/7", GITHUB_ENTERPRISE, ghe)).toBe(
        "refused",
      )
      const ported = { GITHUB_HOST: "ghe.acme.com:8443" }
      const onPort: Repo = { ...github(), remote: "https://ghe.acme.com:8443/acme/infra.git" }
      expect(await refused("https://ghe.acme.com/acme/infra/pull/7", onPort, ported)).toBe(
        "refused",
      )
      expect(await refused("https://ghe.acme.com:8443/acme/infra/pull/7", onPort, ported)).toBe(
        "refused",
      )
      expect(await refused("https://ghe.acme.com:9443/acme/infra/pull/7", onPort, ported)).toBe(
        "ran",
      )
    })

    it("refuses to read a request of another host, owner or repository, or not at a request's address", async () => {
      for (const url of [
        "https://github.com.evil.com/acme/infra/pull/7",
        "https://evil.com/github.com/acme/infra/pull/7",
        "https://ghe.acme.com/acme/infra/pull/7",
        "https://github.com/other/infra/pull/7",
        "https://github.com/acme/infra2/pull/7",
        "https://github.com/acme/infra-fork/pull/7",
        "https://github.com/acme/pull/7",
        "https://github.com/acme/infra/pull/",
        "https://github.com/acme/infra/pull/seven",
        "https://github.com/acme/infra/pull/7a",
        "https://github.com/acme/infra/pull",
        "https://github.com/acme/infra/issues/7",
        "https://github.com/acme/infra/-/merge_requests/7",
        "https://github.com/infra/acme/pull/7",
        "not a url",
        "",
        "/acme/infra/pull/7",
      ])
        expect(await refused(url), url).toBe("ran")
    })

    it("reads a nested group's merge request, and a GitLab behind a path, by owner, repository and /-/merge_requests/", async () => {
      const gitlab = (url: string, repo: Repo = GITLAB_NESTED, host = "gitlab.example.com") =>
        run(
          { provider: "gitlab" },
          { repo, ...ended("merged") },
          {
            env: { GITHUB_TOKEN: "", GITLAB_TOKEN: GITLAB, GITLAB_HOST: host },
            findings: {
              provider: "gitlab",
              number: 3,
              url,
              branch: "add-vpc",
              alreadyOpen: false,
              changed: true,
            },
            values: { MRTitle: "Add the VPC", branchName: "add-vpc" },
          },
        ).then((result) => outcomeOf(result.failure))
      expect(
        await gitlab(
          "https://gitlab.example.com/platform/team/infra/-/merge_requests/3",
          undefined,
          "https://gitlab.example.com",
        ),
      ).toBe("refused")
      for (const url of [
        "https://gitlab.example.com/platform/team/infra/-/merge_requests/3",
        "https://gitlab.example.com/gitlab/platform/team/infra/-/merge_requests/3",
        "https://GITLAB.example.com/Platform/Team/Infra/-/merge_requests/3?diff=1",
      ])
        expect(await gitlab(url), url).toBe("refused")
      for (const url of [
        "https://gitlab.example.com.evil.com/platform/team/infra/-/merge_requests/3",
        "https://gitlab.example.com/team/infra/-/merge_requests/3",
        "https://gitlab.example.com/platform/team/infra2/-/merge_requests/3",
        "https://gitlab.example.com/platform/team/infra/merge_requests/3",
        "https://gitlab.example.com/platform/team/infra/-/issues/3",
        "https://gitlab.example.com/platform/team/infra/-/merge_requests/new",
      ])
        expect(await gitlab(url), url).toBe("ran")
    })
  })
})

describe("Two GitPullRequest blocks on one page", () => {
  const PAGE = {
    "pr-infra": { repository: "infra", branch: "runbook/infra-vpc" },
    "pr-platform": { repository: "platform", branch: "runbook/platform-dns" },
  } as const
  type PrBlock = keyof typeof PAGE
  const TOKEN: Record<PrBlock, string> = {
    "pr-infra": "fake-github-token-infra-7a1c",
    "pr-platform": "fake-github-token-platform-3b2e",
  }
  const pullRequest = (id: PrBlock, more = "") =>
    `<GitPullRequest id="${id}"${more} title="Open ${PAGE[id].repository}'s request" provider="github" repository="${PAGE[id].repository}" env={{ GITHUB_TOKEN: "${TOKEN[id]}" }} prefilledPullRequestTitle="Change ${PAGE[id].repository}" prefilledBranchName="${PAGE[id].branch}" />`
  const pageRunbook = (infra = "") =>
    [
      '<Clone id="infra" url="https://github.com/acme/infra" />',
      '<Clone id="platform" url="https://github.com/acme/platform" />',
      pullRequest("pr-infra", infra),
      pullRequest("pr-platform"),
      '<Hangs id="build" />',
    ].join("\n\n")

  const onPage = <A>(
    {
      holds,
      fails = new Set(),
      infra,
      holdsToken,
    }: {
      holds: ReadonlySet<string>
      fails?: ReadonlySet<string>
      infra?: string
      holdsToken?: true
    },
    use: (page: {
      readonly client: EngineClient
      readonly session: SessionId
      readonly target: (id: string) => { readonly session: SessionId; readonly block: BlockId }
      readonly reached: Deferred.Deferred<void>
      readonly release: Deferred.Deferred<void>
      readonly opened: ReadonlyArray<string>
      readonly tokens: ReadonlyMap<string, string>
      readonly pushed: ReadonlyMap<string, ReadonlyArray<string>>
    }) => Effect.Effect<A, unknown>,
  ): Promise<A> => {
    const reached = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()
    const opened: string[] = []
    const tokens = new Map<string, string>()
    const folders = new Map<string, { current: string; changes: StatusEntry[] }>()
    const pushed = new Map<string, string[]>()
    let tokenHeld = false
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
      ...(holdsToken === undefined
        ? {}
        : {
            validateToken: () =>
              Effect.gen(function* () {
                if (!tokenHeld) {
                  tokenHeld = true
                  yield* Deferred.succeed(reached, undefined)
                  yield* Deferred.await(release)
                }
                return { user: { login: "someone" } }
              }),
          }),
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
              Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: pageRunbook(infra) }, ["/rb"])),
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

  const FAILURE = "pr-platform's create broke, 9f2d"

  const linesOf = (view: BlockView) => asTask(view).log?.lines.map((line) => line.text) ?? []

  it("with `exclusive` on the first, it holds the second while it runs, and waits for the second or a command that is running", async () => {
    const whileRunning = (runs: PrBlock, held: PrBlock) =>
      onPage({ holds: new Set([PAGE[runs].branch]), infra: " exclusive" }, (page) =>
        Effect.gen(function* () {
          yield* page.client.RunBlock(page.target(runs))
          yield* Deferred.await(page.reached)
          const { status } = asTask(yield* page.client.GetBlock(page.target(held)))
          yield* Deferred.succeed(page.release, undefined)
          yield* page.client.WaitForBlock({ ...page.target(runs), timeoutMillis: 10_000 })
          return status
        }),
      )
    expect(await whileRunning("pr-infra", "pr-platform")).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "Exclusive", block: blockId("pr-infra"), runsAlone: "running" }],
    })
    expect(await whileRunning("pr-platform", "pr-infra")).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "Exclusive", block: blockId("pr-platform"), runsAlone: "waiting" }],
    })
    const whileACommandRuns = await onPage({ holds: new Set(), infra: " exclusive" }, (page) =>
      Effect.gen(function* () {
        yield* page.client.RunBlock(page.target("build"))
        const { status } = asTask(yield* page.client.GetBlock(page.target("pr-infra")))
        yield* page.client.CancelBlock(page.target("build"))
        return status
      }),
    )
    expect(whileACommandRuns).toEqual({
      _tag: "Blocked",
      by: [{ _tag: "Exclusive", block: blockId("build"), runsAlone: "waiting" }],
    })
  })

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
    expect(seen.outputs).toEqual({
      infra: {},
      platform: {},
      [blockId("pr-infra")]: shownAs("1", INFRA_URL),
      [blockId("pr-platform")]: shownAs("2", PLATFORM_URL),
    })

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

  it("cancelled while it asks whose the token is, leaves its repository with nothing pushed, and a rerun from another branch pushes that one alone", async () => {
    const seen = await onPage({ holds: new Set(), holdsToken: true }, (page) =>
      Effect.gen(function* () {
        const { client, target } = page
        yield* client.RunBlock(target("pr-infra"))
        yield* Deferred.await(page.reached)
        const atTheCheck = [...page.pushed.keys(), ...page.opened]
        const cancel = yield* Effect.forkChild(client.CancelBlock(target("pr-infra")))
        // A Cancel that can't stop the lookup ends only once the forge answers.
        const ended = yield* Effect.timeoutOption(Fiber.join(cancel), "3 seconds")
        yield* Deferred.succeed(page.release, undefined)
        const wait = client.WaitForBlock({ ...target("pr-infra"), timeoutMillis: 10_000 })
        const cancelled = asTask((yield* wait).block).status
        yield* client.SetValues({
          ...target("pr-infra"),
          values: { branchName: "runbook/infra-vpc-again" },
        })
        yield* client.RunBlock(target("pr-infra"))
        const rerun = asTask((yield* wait).block).status
        return { atTheCheck, ended, cancelled, rerun, pushed: [...page.pushed] }
      }),
    )
    expect(seen.atTheCheck).toEqual([])
    expect(Option.isSome(seen.ended)).toBe(true)
    expect(seen.cancelled).toMatchObject({ _tag: "Failed", error: { _tag: "TaskCancelled" } })
    expect(seen.rerun).toEqual({ _tag: "Done", outcome: "success" })
    expect(seen.pushed).toEqual([["infra", ["runbook/infra-vpc-again"]]])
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

    expect(seen.platform.status).toMatchObject({ _tag: "Failed", error: { _tag: "TaskFailed" } })
    expect(JSON.stringify(seen.platform)).toContain(FAILURE)

    expect(seen.infraRunning.status).toEqual({ _tag: "Running" })
    expect(seen.infraRunning.actions).toContain("cancel")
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

describe("GitPullRequest in a session whose request ended", () => {
  const ENGINE_RUNBOOK = [
    '<Clone id="infra" url="https://github.com/acme/infra" />',
    `<GitPullRequest id="pr" title="Open" provider="github" repository="infra" env={{ GITHUB_TOKEN: "${GITHUB}" }} prefilledPullRequestTitle="Change infra" prefilledBranchName="runbook/vpc" />`,
  ].join("\n\n")

  const inSession = <A>(
    stateOf: () => PullRequestState,
    use: (page: {
      readonly client: EngineClient
      readonly session: SessionId
      readonly pushed: ReadonlyArray<string>
    }) => Effect.Effect<A, unknown>,
  ): Promise<A> => {
    const pushed: string[] = []
    let changes: StatusEntry[] = [{ path: "main.tf", status: "??" }]
    const git = makeTestGitClient({
      getRemoteUrl: () => Effect.succeed("https://github.com/acme/infra.git"),
      status: () => Effect.sync(() => [...changes]),
      getCurrentBranch: () => Effect.succeed("main"),
      hasLocalBranch: () => Effect.succeed(false),
      stageAll: () =>
        Effect.sync(() => {
          changes = changes.map((c) => ({ ...c, status: "A" }))
        }),
      createBranch: () => Effect.void,
      commit: () => Effect.void,
      push: (_folder, _remote, branch) => Effect.sync(() => void pushed.push(branch)),
      hasCommitsNotIn: () => Effect.succeed(false),
      hasCommitsNotOnRemote: () => Effect.succeed(false),
    })
    const forge = makeTestGitHubClient({
      createPullRequest: (_token, params, host) =>
        Effect.succeed({
          url: `https://${host}/${params.owner}/${params.repo}/pull/5`,
          number: 5,
          branch: params.headBranch,
        }),
      pullRequestState: () => Effect.sync(stateOf),
    })
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* makeInProcessClient("person")
          const open = yield* client.OpenSession({ path: RUNBOOK })
          if (open._tag !== "Opened") throw new Error(open.errors.map((e) => e.message).join())
          const { session, trust } = open.session
          yield* client.TrustSession({ session, hash: trust.hash })
          yield* client.RunBlock({ session, block: blockId("infra") })
          yield* client.WaitForBlock({ session, block: blockId("infra"), timeoutMillis: 10_000 })
          yield* client.SetValues({ session, block: blockId("pr"), values: { baseBranch: "main" } })
          return yield* use({ client, session, pushed })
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
              Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: ENGINE_RUNBOOK }, ["/rb"])),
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

  it("refuses each run that would push to the request once it is merged, with its findings kept on the block, and pushes nothing", async () => {
    let state: PullRequestState = "open"
    const seen = await inSession(
      () => state,
      ({ client, session, pushed }) =>
        Effect.gen(function* () {
          const target = { session, block: blockId("pr") }
          const ran = () =>
            Effect.gen(function* () {
              yield* client.RunBlock(target)
              return asTask(
                (yield* client.WaitForBlock({ ...target, timeoutMillis: 10_000 })).block,
              )
            })
          const opened = yield* ran()
          state = "merged"
          const second = yield* ran()
          const third = yield* ran()
          return { opened, second, third, pushed: [...pushed] }
        }),
    )
    expect(seen.opened.status).toEqual({ _tag: "Done", outcome: "success" })
    for (const refused of [seen.second, seen.third]) {
      expect(refused.status).toMatchObject({
        _tag: "Failed",
        error: { _tag: "TaskFailed", message: expect.stringContaining("was merged") },
      })
      expect(refused.findings).toEqual({ ...(seen.opened.findings as object), ended: "merged" })
    }
    expect(seen.pushed).toEqual(["runbook/vpc"])
  })
})

describe("a person's own forge token, under a host the block's own env names", () => {
  const PERSON = "fake-person-token-4c72"
  const OWN = "fake-own-token-61d0"

  const opened = async (
    provider: "github" | "gitlab",
    host: string,
    person: Record<string, string>,
    own: Record<string, string>,
    by: "env" | "envFrom" = "env",
  ) => {
    const pushes: Array<string | undefined> = []
    const calls: Array<{ readonly call: string; readonly strings: ReadonlyArray<string> }> = []
    const recorded = <S extends object>(forge: string, service: S): S =>
      Object.fromEntries(
        Object.entries(service).map(([method, call]) => [
          method,
          (...args: ReadonlyArray<unknown>) => {
            calls.push({
              call: `${forge}.${method}`,
              strings: args.filter((arg) => typeof arg === "string"),
            })
            return (call as (...given: ReadonlyArray<unknown>) => unknown)(...args)
          },
        ]),
      ) as S
    const answers = {
      findOpenPullRequest: () => Effect.succeed(Option.none()),
      createPullRequest: (_token: string, params: PullRequestParams) =>
        Effect.succeed({
          url: `https://${host}/acme/infra/pull/1`,
          number: 1,
          branch: params.headBranch,
        }),
    }
    const repo = { current: "main", changes: [{ path: "main.tf", status: "??" }] }
    const git = makeTestGitClient({
      getRemoteUrl: () => Effect.succeed(`https://${host}/acme/infra.git`),
      status: () => Effect.sync(() => [...repo.changes]),
      getCurrentBranch: () => Effect.sync(() => repo.current),
      hasLocalBranch: () => Effect.succeed(false),
      stageAll: () =>
        Effect.sync(() => {
          repo.changes = repo.changes.map((c) => ({ ...c, status: "A" }))
        }),
      createBranch: (_folder, branch) =>
        Effect.sync(() => {
          repo.current = branch
        }),
      commit: () => Effect.void,
      push: (_folder, _remote, _branch, push) =>
        Effect.sync(() => void pushes.push(push?.auth?.token)),
      hasCommitsNotIn: () => Effect.succeed(false),
      hasCommitsNotOnRemote: () => Effect.succeed(false),
    })
    const written = JSON.stringify(Object.entries(own).map(([name, value]) => `${name}=${value}`))
    const gives = by === "env" ? `env={${JSON.stringify(own)}}` : 'envFrom={["gives"]}'
    const runbook = [
      `<Run id="gives" args={${written}} />`,
      `<Clone id="infra" url="https://${host}/acme/infra" />`,
      `<GitPullRequest id="pr" title="Open" provider="${provider}" repository="infra" ${gives} prefilledPullRequestTitle="Change infra" prefilledBranchName="change-infra" />`,
    ].join("\n\n")
    const status = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* makeInProcessClient("person")
          const open = yield* client.OpenSession({ path: RUNBOOK })
          if (open._tag !== "Opened") throw new Error(open.errors.map((e) => e.message).join())
          const { session, trust } = open.session
          yield* client.TrustSession({ session, hash: trust.hash })
          const target = (id: string) => ({ session, block: blockId(id) })
          for (const block of ["gives", "infra"]) {
            yield* client.RunBlock(target(block))
            yield* client.WaitForBlock({ ...target(block), timeoutMillis: 10_000 })
          }
          yield* client.SetValues({ ...target("pr"), values: { baseBranch: "main" } })
          yield* client.RunBlock(target("pr"))
          const ended = yield* client.WaitForBlock({ ...target("pr"), timeoutMillis: 10_000 })
          return asTask(ended.block).status
        }).pipe(
          Effect.provide(
            serveEngine({
              registry: REGISTRY,
              appVersion: "0.31.0",
              workingFolders: "/work",
              stateFolders: "/state",
              processEnvironment: { PATH: "/usr/bin:/bin", HOME: "/home/someone", ...person },
            }),
          ),
          Effect.provide(testCredentialProviders({}, [])),
          Effect.provide(testSettingsStore()),
          Effect.provide(makeTestBoilerplate()),
          Effect.provide(testSessionStore()),
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(FileSystem, testFileSystem({ [RUNBOOK]: runbook }, ["/rb"])),
              makeRecordingSpawner(() => ({ lines: [], exitCode: 0 })).layer,
              git,
              Layer.effect(
                GitHubClient,
                Effect.gen(function* () {
                  return recorded("github", yield* GitHubClient)
                }),
              ).pipe(Layer.provide(makeTestGitHubClient(answers))),
              Layer.effect(
                GitLabClient,
                Effect.gen(function* () {
                  return recorded("gitlab", yield* GitLabClient)
                }),
              ).pipe(Layer.provide(makeTestGitLabClient(answers))),
            ),
          ),
        ),
      ),
    )
    const sent = (token: string) => ({
      pushes: pushes.filter((pushed) => pushed === token),
      calls: calls.flatMap(({ call, strings }) => (strings.includes(token) ? [call] : [])),
    })
    return { status, sent }
  }

  it("sends it to no host GITHUB_HOST, GH_HOST, GITLAB_HOST, GITLAB_URI or GL_HOST names there, and to no host it moves to when the block blanks the person's host", async () => {
    const cases = [
      {
        provider: "github",
        host: "ghe.acme.dev",
        person: { GITHUB_TOKEN: PERSON },
        own: { GITHUB_HOST: "ghe.acme.dev" },
      },
      {
        provider: "github",
        host: "acme.ghe.com",
        person: { GITHUB_TOKEN: PERSON },
        own: { GH_HOST: "acme.ghe.com" },
      },
      {
        provider: "github",
        host: "other.ghe.com",
        person: { GITHUB_TOKEN: PERSON, GH_HOST: "acme.ghe.com" },
        own: { GH_HOST: "other.ghe.com" },
      },
      {
        provider: "github",
        host: "github.com",
        person: { GITHUB_TOKEN: PERSON, GH_HOST: "acme.ghe.com" },
        own: { GH_HOST: "ghe.other.dev" },
      },
      {
        provider: "github",
        host: "github.com",
        person: { GITHUB_TOKEN: PERSON },
        own: { GH_HOST: "ghe.other.dev" },
      },
      {
        provider: "gitlab",
        host: "code.example.org",
        person: { GITLAB_TOKEN: PERSON },
        own: { GITLAB_HOST: "code.example.org" },
      },
      {
        provider: "gitlab",
        host: "code.example.org",
        person: { GITLAB_TOKEN: PERSON },
        own: { GITLAB_URI: "https://code.example.org" },
      },
      {
        provider: "gitlab",
        host: "code.example.org",
        person: { GITLAB_TOKEN: PERSON },
        own: { GL_HOST: "code.example.org" },
      },
      {
        provider: "github",
        host: "github.com",
        person: { GITHUB_TOKEN: PERSON, GITHUB_HOST: "ghe.acme.dev" },
        own: { GITHUB_HOST: "" },
      },
      {
        provider: "gitlab",
        host: "gitlab.com",
        person: { GITLAB_TOKEN: PERSON, GITLAB_HOST: "code.example.org" },
        own: { GITLAB_HOST: "" },
      },
    ] as const
    const seen: Array<unknown> = []
    for (const each of cases) {
      const { status, sent } = await opened(each.provider, each.host, each.person, each.own)
      seen.push({
        ...each,
        outcome: status._tag === "Done" ? status.outcome : status._tag,
        ...sent(PERSON),
      })
    }
    expect(seen).toEqual(
      cases.map((each) => ({ ...each, outcome: "Failed", pushes: [], calls: [] })),
    )
  })

  it("sends a token the block's own env gives to the host it names there, or to github.com when it blanks the person's GITHUB_HOST, and never to the person's host", async () => {
    const cases = [
      {
        provider: "github",
        host: "ghe.acme.dev",
        person: { GITHUB_TOKEN: PERSON },
        own: { GITHUB_TOKEN: OWN, GITHUB_HOST: "ghe.acme.dev" },
        outcome: "success",
      },
      {
        provider: "gitlab",
        host: "code.example.org",
        person: { GITLAB_TOKEN: PERSON },
        own: { GITLAB_TOKEN: OWN, GITLAB_HOST: "code.example.org" },
        outcome: "success",
      },
      {
        provider: "github",
        host: "github.com",
        person: { GITHUB_HOST: "ghe.acme.dev" },
        own: { GITHUB_TOKEN: OWN, GITHUB_HOST: "" },
        outcome: "success",
      },
      {
        provider: "github",
        host: "ghe.acme.dev",
        person: { GITHUB_HOST: "ghe.acme.dev" },
        own: { GITHUB_TOKEN: OWN },
        outcome: "Failed",
      },
      {
        provider: "gitlab",
        host: "code.example.org",
        person: { GITLAB_HOST: "code.example.org" },
        own: { GITLAB_TOKEN: OWN },
        outcome: "Failed",
      },
    ] as const
    const seen: Array<unknown> = []
    for (const each of cases) {
      const { status, sent } = await opened(each.provider, each.host, each.person, each.own)
      const own = sent(OWN)
      seen.push({
        ...each,
        outcome: status._tag === "Done" ? status.outcome : status._tag,
        pushes: own.pushes,
        opened: own.calls.includes(`${each.provider}.createPullRequest`),
        personSent: sent(PERSON),
      })
    }
    expect(seen).toEqual(
      cases.map((each) => {
        const sends = each.outcome === "success"
        return {
          ...each,
          pushes: sends ? [OWN] : [],
          opened: sends,
          personSent: { pushes: [], calls: [] },
        }
      }),
    )
  })

  it("sends a token the runbook gives, in env or from a block envFrom names, whatever token or host of that provider is the person's own, and none when it gives a blank one", async () => {
    const seen: Array<unknown> = []
    for (const each of [...GIVEN_TOKENS, ...BLANK_TOKENS]) {
      const { status, sent } = await opened(
        each.provider,
        each.host,
        each.person,
        each.given,
        each.by,
      )
      const given = sent(GIVEN_TOKEN)
      seen.push({
        ...each,
        outcome: status._tag === "Done" ? status.outcome : status._tag,
        pushes: given.pushes,
        opened: given.calls.includes(`${each.provider}.createPullRequest`),
        personSent: sent(PERSON_TOKEN),
      })
    }
    const none = { pushes: [], calls: [] }
    expect(seen).toEqual([
      ...GIVEN_TOKENS.map((each) => ({
        ...each,
        outcome: "success",
        pushes: [GIVEN_TOKEN],
        opened: true,
        personSent: none,
      })),
      ...BLANK_TOKENS.map((each) => ({
        ...each,
        outcome: "Failed",
        pushes: [],
        opened: false,
        personSent: none,
      })),
    ])
  })
})
