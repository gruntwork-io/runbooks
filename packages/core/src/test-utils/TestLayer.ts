import { Effect, Layer } from "effect"
import { makeTestFileSystem } from "./TestFileSystem.ts"
import { NO_GIT_CONFIG, NO_GITLINKS, makeTestSpawner } from "./TestSpawner.ts"
import type { SpawnExpectation } from "./TestSpawner.ts"
import { makeTestEnvironment } from "./TestEnvironment.ts"
import { GitHubClient } from "../services/GitHubClient.ts"
import type { GitHubClientShape } from "../services/GitHubClient.ts"
import { GitLabClient } from "../services/GitLabClient.ts"
import type { GitLabClientShape } from "../services/GitLabClient.ts"
import { GitClient } from "../services/GitClient.ts"
import { gitCliClient } from "../domain/git/gitCliClient.ts"
import type { Environment } from "../services/Environment.ts"
import type { FileSystem } from "../services/FileSystem.ts"
import type { ProcessSpawner } from "../services/ProcessSpawner.ts"
import type { GitClientShape } from "../services/GitClient.ts"
import { BoilerplateRenderer } from "../services/BoilerplateRenderer.ts"
import type { BoilerplateRendererShape } from "../services/BoilerplateRenderer.ts"
import { GitHubApiError, GitLabApiError, GitError, SpawnError } from "../errors/index.ts"

// ---------------------------------------------------------------------------
// Stub helpers
// ---------------------------------------------------------------------------

const notConfigured = (service: string, method: string) =>
  `TestLayer: ${service}.${method} not configured`

const makeStubGitHubClient = (overrides: Partial<GitHubClientShape> = {}): GitHubClientShape => ({
  validateToken: (_token) =>
    Effect.fail(
      new GitHubApiError({ status: 0, message: notConfigured("GitHubClient", "validateToken") }),
    ),
  startOAuthDeviceFlow: (_clientId, _scopes) =>
    Effect.fail(
      new GitHubApiError({
        status: 0,
        message: notConfigured("GitHubClient", "startOAuthDeviceFlow"),
      }),
    ),
  pollOAuthToken: (_clientId, _deviceCode) =>
    Effect.fail(
      new GitHubApiError({ status: 0, message: notConfigured("GitHubClient", "pollOAuthToken") }),
    ),
  listOrgs: (_token) =>
    Effect.fail(
      new GitHubApiError({ status: 0, message: notConfigured("GitHubClient", "listOrgs") }),
    ),
  listRepos: (_token, _owner, _query) =>
    Effect.fail(
      new GitHubApiError({ status: 0, message: notConfigured("GitHubClient", "listRepos") }),
    ),
  getRepo: (_token, _owner, _repo) =>
    Effect.fail(
      new GitHubApiError({ status: 0, message: notConfigured("GitHubClient", "getRepo") }),
    ),
  listRefs: (_token, _owner, _repo, _query) =>
    Effect.fail(
      new GitHubApiError({ status: 0, message: notConfigured("GitHubClient", "listRefs") }),
    ),
  listLabels: (_token, _owner, _repo) =>
    Effect.fail(
      new GitHubApiError({ status: 0, message: notConfigured("GitHubClient", "listLabels") }),
    ),
  createPullRequest: (_token, _params) =>
    Effect.fail(
      new GitHubApiError({
        status: 0,
        message: notConfigured("GitHubClient", "createPullRequest"),
      }),
    ),
  findOpenPullRequest: (_token, _query) =>
    Effect.fail(
      new GitHubApiError({
        status: 0,
        message: notConfigured("GitHubClient", "findOpenPullRequest"),
      }),
    ),
  ...overrides,
})

const makeStubGitLabClient = (overrides: Partial<GitLabClientShape> = {}): GitLabClientShape => ({
  validateToken: (_token) =>
    Effect.fail(
      new GitLabApiError({ status: 0, message: notConfigured("GitLabClient", "validateToken") }),
    ),
  createPullRequest: (_token, _params) =>
    Effect.fail(
      new GitLabApiError({
        status: 0,
        message: notConfigured("GitLabClient", "createPullRequest"),
      }),
    ),
  findOpenPullRequest: (_token, _query) =>
    Effect.fail(
      new GitLabApiError({
        status: 0,
        message: notConfigured("GitLabClient", "findOpenPullRequest"),
      }),
    ),
  listLabels: (_token, _owner, _repo) =>
    Effect.fail(
      new GitLabApiError({ status: 0, message: notConfigured("GitLabClient", "listLabels") }),
    ),
  listNamespaces: (_token) =>
    Effect.fail(
      new GitLabApiError({ status: 0, message: notConfigured("GitLabClient", "listNamespaces") }),
    ),
  listProjects: (_token, _namespace) =>
    Effect.fail(
      new GitLabApiError({ status: 0, message: notConfigured("GitLabClient", "listProjects") }),
    ),
  listRefs: (_token, _owner, _repo, _query) =>
    Effect.fail(
      new GitLabApiError({ status: 0, message: notConfigured("GitLabClient", "listRefs") }),
    ),
  ...overrides,
})

const makeStubGitClient = (overrides: Partial<GitClientShape> = {}): GitClientShape => ({
  cloneSimple: (_url, _dest, _options) =>
    Effect.fail(
      new GitError({
        command: "clone",
        stderr: notConfigured("GitClient", "cloneSimple"),
        exitCode: 1,
      }),
    ),
  environment: (_inherited, _options) => Effect.die(notConfigured("GitClient", "environment")),
  environmentIn: (_checkout, _inherited) =>
    Effect.fail(
      new GitError({
        command: "config --list",
        stderr: notConfigured("GitClient", "environmentIn"),
        exitCode: 1,
      }),
    ),
  start: (_args, _env) =>
    Effect.fail(new SpawnError({ command: "git", cause: notConfigured("GitClient", "start") })),
  configValue: (_key) =>
    Effect.fail(
      new GitError({
        command: "config --get",
        stderr: notConfigured("GitClient", "configValue"),
        exitCode: 1,
      }),
    ),
  listRemoteRefs: (_url, _auth) =>
    Effect.fail(
      new GitError({
        command: "ls-remote",
        stderr: notConfigured("GitClient", "listRemoteRefs"),
        exitCode: 1,
      }),
    ),
  push: (_repoPath, _remote, _branch, _options) =>
    Effect.fail(
      new GitError({ command: "push", stderr: notConfigured("GitClient", "push"), exitCode: 1 }),
    ),
  deleteBranch: (_repoPath, _branch) =>
    Effect.fail(
      new GitError({
        command: "branch -d",
        stderr: notConfigured("GitClient", "deleteBranch"),
        exitCode: 1,
      }),
    ),
  getCurrentBranch: (_repoPath) =>
    Effect.fail(
      new GitError({
        command: "branch",
        stderr: notConfigured("GitClient", "getCurrentBranch"),
        exitCode: 1,
      }),
    ),
  getRepoRoot: (_repoPath) =>
    Effect.fail(
      new GitError({
        command: "rev-parse",
        stderr: notConfigured("GitClient", "getRepoRoot"),
        exitCode: 1,
      }),
    ),
  getRemoteUrl: (_repoPath) =>
    Effect.fail(
      new GitError({
        command: "remote",
        stderr: notConfigured("GitClient", "getRemoteUrl"),
        exitCode: 1,
      }),
    ),
  hasLocalBranch: (_repoPath, _branch) =>
    Effect.fail(
      new GitError({
        command: "rev-parse",
        stderr: notConfigured("GitClient", "hasLocalBranch"),
        exitCode: 1,
      }),
    ),
  getInfo: (_repoPath) =>
    Effect.fail(
      new GitError({ command: "info", stderr: notConfigured("GitClient", "getInfo"), exitCode: 1 }),
    ),
  diff: (_repoPath, _paths) =>
    Effect.fail(
      new GitError({ command: "diff", stderr: notConfigured("GitClient", "diff"), exitCode: 1 }),
    ),
  diffCounts: (_repoPath, _paths) =>
    Effect.fail(
      new GitError({
        command: "diff",
        stderr: notConfigured("GitClient", "diffCounts"),
        exitCode: 1,
      }),
    ),
  status: (_repoPath) =>
    Effect.fail(
      new GitError({
        command: "status",
        stderr: notConfigured("GitClient", "status"),
        exitCode: 1,
      }),
    ),
  hasCommits: (_repoPath) =>
    Effect.fail(
      new GitError({
        command: "log",
        stderr: notConfigured("GitClient", "hasCommits"),
        exitCode: 1,
      }),
    ),
  hasCommitsNotIn: (_repoPath, _ref) =>
    Effect.fail(
      new GitError({
        command: "rev-list",
        stderr: notConfigured("GitClient", "hasCommitsNotIn"),
        exitCode: 1,
      }),
    ),
  countCommitsNotIn: (_repoPath, _ref) =>
    Effect.fail(
      new GitError({
        command: "rev-list",
        stderr: notConfigured("GitClient", "countCommitsNotIn"),
        exitCode: 1,
      }),
    ),
  hasCommitsNotOnRemote: (_repoPath, _remote) =>
    Effect.fail(
      new GitError({
        command: "rev-list",
        stderr: notConfigured("GitClient", "hasCommitsNotOnRemote"),
        exitCode: 1,
      }),
    ),
  checkIgnored: (_repoPath, _paths) =>
    Effect.fail(
      new GitError({
        command: "check-ignore",
        stderr: notConfigured("GitClient", "checkIgnored"),
        exitCode: 1,
      }),
    ),
  createBranch: (_repoPath, _branch) =>
    Effect.fail(
      new GitError({
        command: "checkout -b",
        stderr: notConfigured("GitClient", "createBranch"),
        exitCode: 1,
      }),
    ),
  stageAll: (_repoPath) =>
    Effect.fail(
      new GitError({ command: "add", stderr: notConfigured("GitClient", "stageAll"), exitCode: 1 }),
    ),
  commit: (_repoPath, _message, _options) =>
    Effect.fail(
      new GitError({
        command: "commit",
        stderr: notConfigured("GitClient", "commit"),
        exitCode: 1,
      }),
    ),
  ...overrides,
})

const makeStubBoilerplate = (
  overrides: Partial<BoilerplateRendererShape> = {},
): BoilerplateRendererShape => ({
  renderFile: (templateContent, _variables) => Effect.succeed(templateContent),
  renderFileStrict: (templateContent, _variables) => Effect.succeed(templateContent),
  renderPreview: (templateContent, _variables, _bounds) =>
    Effect.succeed({ text: templateContent, length: templateContent.length }),
  renderTemplate: (_templateDir, _outputDir, _variables) => Effect.void,
  ...overrides,
})

// ---------------------------------------------------------------------------
// Public layer factories
// ---------------------------------------------------------------------------

export const makeTestGitHubClient = (overrides: Partial<GitHubClientShape> = {}) =>
  Layer.succeed(GitHubClient, makeStubGitHubClient(overrides))

export const makeTestGitLabClient = (overrides: Partial<GitLabClientShape> = {}) =>
  Layer.succeed(GitLabClient, makeStubGitLabClient(overrides))

export const makeTestGitClient = (overrides: Partial<GitClientShape> = {}) =>
  Layer.succeed(GitClient, makeStubGitClient(overrides))

export const makeTestBoilerplate = (overrides: Partial<BoilerplateRendererShape> = {}) =>
  Layer.succeed(BoilerplateRenderer, makeStubBoilerplate(overrides))

// ---------------------------------------------------------------------------
// Combined test layer
// ---------------------------------------------------------------------------

export interface TestLayerOptions {
  readonly files?: Record<string, string>
  readonly commands?: SpawnExpectation[]
  readonly env?: Record<string, string>
  readonly github?: Partial<GitHubClientShape>
  readonly gitlab?: Partial<GitLabClientShape>
  readonly git?: Partial<GitClientShape>
  readonly boilerplate?: Partial<BoilerplateRendererShape>
}

export const makeTestLayer = (options: TestLayerOptions = {}) =>
  Layer.mergeAll(
    makeTestFileSystem(options.files),
    // A test's own commands first, so one can answer git's config read itself.
    makeTestSpawner([...(options.commands ?? []), NO_GIT_CONFIG, NO_GITLINKS]),
    makeTestEnvironment(options.env),
    makeTestGitHubClient(options.github),
    makeTestGitLabClient(options.gitlab),
    makeTestGitClient(options.git),
    makeTestBoilerplate(options.boilerplate),
  )

/**
 * The real GitClient (`gitCliClient`) over `spawner`, a test's own git, with
 * `environment` as what git inherits (none when not given) and an empty
 * in-memory file system unless `files` is given.
 */
export const gitClientOver = (
  spawner: Layer.Layer<ProcessSpawner>,
  options: {
    readonly environment?: Layer.Layer<Environment>
    readonly files?: Layer.Layer<FileSystem>
  } = {},
): Layer.Layer<GitClient> =>
  gitCliClient.pipe(
    Layer.provide(
      Layer.mergeAll(
        spawner,
        options.environment ?? makeTestEnvironment(),
        options.files ?? makeTestFileSystem(),
      ),
    ),
  )
