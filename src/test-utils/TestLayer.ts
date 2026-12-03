import { Effect, Layer } from "effect"
import { makeTestFileSystem } from "./TestFileSystem.ts"
import { makeTestSpawner } from "./TestSpawner.ts"
import type { SpawnExpectation } from "./TestSpawner.ts"
import { makeTestEnvironment } from "./TestEnvironment.ts"
import { AwsClient } from "../services/AwsClient.ts"
import type { AwsClientShape } from "../services/AwsClient.ts"
import { GitHubClient } from "../services/GitHubClient.ts"
import type { GitHubClientShape } from "../services/GitHubClient.ts"
import { GitLabClient } from "../services/GitLabClient.ts"
import type { GitLabClientShape } from "../services/GitLabClient.ts"
import { GitClient } from "../services/GitClient.ts"
import type { GitClientShape } from "../services/GitClient.ts"
import { GoogleClient } from "../services/GoogleClient.ts"
import type { GoogleClientShape } from "../services/GoogleClient.ts"
import { BoilerplateRenderer } from "../services/BoilerplateRenderer.ts"
import type { BoilerplateRendererShape } from "../services/BoilerplateRenderer.ts"
import {
  AwsAuthError,
  AwsConfigError,
  AwsSsoError,
  GitHubApiError,
  GitLabApiError,
  GitError,
  GoogleAuthError,
  GoogleConfigError,
  GoogleOAuthError,
} from "../errors/index.ts"

// ---------------------------------------------------------------------------
// Stub helpers
// ---------------------------------------------------------------------------

const notConfigured = (service: string, method: string) =>
  `TestLayer: ${service}.${method} not configured`

const makeStubAwsClient = (overrides: Partial<AwsClientShape> = {}): AwsClientShape => ({
  validateCredentials: (_creds, _region) =>
    Effect.fail(new AwsAuthError({ message: notConfigured("AwsClient", "validateCredentials") })),
  listProfiles: () =>
    Effect.fail(new AwsConfigError({ message: notConfigured("AwsClient", "listProfiles") })),
  authenticateProfile: (_profileName) =>
    Effect.fail(new AwsAuthError({ message: notConfigured("AwsClient", "authenticateProfile") })),
  startSsoDeviceAuth: (_startUrl, _region) =>
    Effect.fail(new AwsSsoError({ message: notConfigured("AwsClient", "startSsoDeviceAuth") })),
  pollSsoToken: (_params) =>
    Effect.fail(new AwsSsoError({ message: notConfigured("AwsClient", "pollSsoToken") })),
  completeSsoAuth: (_params) =>
    Effect.fail(new AwsSsoError({ message: notConfigured("AwsClient", "completeSsoAuth") })),
  listSsoAccounts: (_accessToken, _region) =>
    Effect.fail(new AwsSsoError({ message: notConfigured("AwsClient", "listSsoAccounts") })),
  listSsoRoles: (_accessToken, _accountId, _region) =>
    Effect.fail(new AwsSsoError({ message: notConfigured("AwsClient", "listSsoRoles") })),
  checkRegion: (_region, _creds) =>
    Effect.fail(new AwsAuthError({ message: notConfigured("AwsClient", "checkRegion") })),
  sendSigned: (_creds, _signing, _request) =>
    Effect.fail(new AwsAuthError({ message: notConfigured("AwsClient", "sendSigned") })),
  ...overrides,
})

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
  findOpenPullRequest: (_token, _params) =>
    Effect.fail(
      new GitHubApiError({
        status: 0,
        message: notConfigured("GitHubClient", "findOpenPullRequest"),
      }),
    ),
  addLabels: (_token, _owner, _repo, _prNumber, _labels) =>
    Effect.fail(
      new GitHubApiError({ status: 0, message: notConfigured("GitHubClient", "addLabels") }),
    ),
  getPullRequestMergeFacts: () =>
    Effect.fail(
      new GitHubApiError({
        status: 0,
        message: notConfigured("GitHubClient", "getPullRequestMergeFacts"),
      }),
    ),
  getRepoMergeMethods: () =>
    Effect.fail(
      new GitHubApiError({
        status: 0,
        message: notConfigured("GitHubClient", "getRepoMergeMethods"),
      }),
    ),
  mergePullRequest: () =>
    Effect.fail(
      new GitHubApiError({ status: 0, message: notConfigured("GitHubClient", "mergePullRequest") }),
    ),
  ...overrides,
})

const makeStubGitLabClient = (overrides: Partial<GitLabClientShape> = {}): GitLabClientShape => ({
  validateToken: (_token) =>
    Effect.fail(
      new GitLabApiError({ status: 0, message: notConfigured("GitLabClient", "validateToken") }),
    ),
  createMergeRequest: (_token, _params) =>
    Effect.fail(
      new GitLabApiError({
        status: 0,
        message: notConfigured("GitLabClient", "createMergeRequest"),
      }),
    ),
  findOpenMergeRequest: (_token, _params) =>
    Effect.fail(
      new GitLabApiError({
        status: 0,
        message: notConfigured("GitLabClient", "findOpenMergeRequest"),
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
  listRefs: (_token, _projectPath) =>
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
  getInfo: (_repoPath) =>
    Effect.fail(
      new GitError({ command: "info", stderr: notConfigured("GitClient", "getInfo"), exitCode: 1 }),
    ),
  diff: (_repoPath, _filePath) =>
    Effect.fail(
      new GitError({ command: "diff", stderr: notConfigured("GitClient", "diff"), exitCode: 1 }),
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
  stagePaths: (_repoPath, _paths) =>
    Effect.fail(
      new GitError({
        command: "add",
        stderr: notConfigured("GitClient", "stagePaths"),
        exitCode: 1,
      }),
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

const makeStubGoogleClient = (overrides: Partial<GoogleClientShape> = {}): GoogleClientShape => ({
  validateServiceAccountKey: (_keyJson, _projectIdOverride) =>
    Effect.fail(
      new GoogleAuthError({ message: notConfigured("GoogleClient", "validateServiceAccountKey") }),
    ),
  validateAccessToken: (_accessToken, _projectIdOverride) =>
    Effect.fail(
      new GoogleAuthError({ message: notConfigured("GoogleClient", "validateAccessToken") }),
    ),
  validateAdcDocument: (_adcJson, _projectIdOverride) =>
    Effect.fail(
      new GoogleAuthError({ message: notConfigured("GoogleClient", "validateAdcDocument") }),
    ),
  readCredentialFile: (_filePath) =>
    Effect.fail(
      new GoogleConfigError({ message: notConfigured("GoogleClient", "readCredentialFile") }),
    ),
  readCredentialFileContents: (_filePath) =>
    Effect.fail(
      new GoogleConfigError({
        message: notConfigured("GoogleClient", "readCredentialFileContents"),
      }),
    ),
  listGcloudConfigurations: () =>
    Effect.fail(
      new GoogleConfigError({ message: notConfigured("GoogleClient", "listGcloudConfigurations") }),
    ),
  readApplicationDefaultCredentials: () =>
    Effect.fail(
      new GoogleConfigError({
        message: notConfigured("GoogleClient", "readApplicationDefaultCredentials"),
      }),
    ),
  startOAuthFlow: (_params) =>
    Effect.fail(new GoogleOAuthError({ message: notConfigured("GoogleClient", "startOAuthFlow") })),
  pollOAuthFlow: (_flowId) =>
    Effect.fail(new GoogleOAuthError({ message: notConfigured("GoogleClient", "pollOAuthFlow") })),
  // No error channel: cancelling a flow that was never started is a no-op.
  cancelOAuthFlow: (_flowId) => Effect.void,
  listProjects: (_creds, _query, _pageSize) =>
    Effect.fail(new GoogleAuthError({ message: notConfigured("GoogleClient", "listProjects") })),
  checkProject: (_projectId, _creds) =>
    Effect.fail(new GoogleAuthError({ message: notConfigured("GoogleClient", "checkProject") })),
  sendAuthorized: (_creds, _request, _quotaProjectId) =>
    Effect.fail(new GoogleAuthError({ message: notConfigured("GoogleClient", "sendAuthorized") })),
  ...overrides,
})

const makeStubBoilerplate = (
  overrides: Partial<BoilerplateRendererShape> = {},
): BoilerplateRendererShape => ({
  renderFile: (templateContent, _variables) => Effect.succeed(templateContent),
  renderFileStrict: (templateContent, _variables) => Effect.succeed(templateContent),
  renderTemplate: (_templateDir, _outputDir, _variables) => Effect.void,
  ...overrides,
})

// ---------------------------------------------------------------------------
// Public layer factories
// ---------------------------------------------------------------------------

export const makeTestAwsClient = (overrides: Partial<AwsClientShape> = {}) =>
  Layer.succeed(AwsClient, makeStubAwsClient(overrides))

export const makeTestGitHubClient = (overrides: Partial<GitHubClientShape> = {}) =>
  Layer.succeed(GitHubClient, makeStubGitHubClient(overrides))

export const makeTestGitLabClient = (overrides: Partial<GitLabClientShape> = {}) =>
  Layer.succeed(GitLabClient, makeStubGitLabClient(overrides))

export const makeTestGitClient = (overrides: Partial<GitClientShape> = {}) =>
  Layer.succeed(GitClient, makeStubGitClient(overrides))

export const makeTestGoogleClient = (overrides: Partial<GoogleClientShape> = {}) =>
  Layer.succeed(GoogleClient, makeStubGoogleClient(overrides))

export const makeTestBoilerplate = (overrides: Partial<BoilerplateRendererShape> = {}) =>
  Layer.succeed(BoilerplateRenderer, makeStubBoilerplate(overrides))

// ---------------------------------------------------------------------------
// Combined test layer
// ---------------------------------------------------------------------------

export interface TestLayerOptions {
  readonly files?: Record<string, string>
  readonly commands?: SpawnExpectation[]
  readonly env?: Record<string, string>
  readonly aws?: Partial<AwsClientShape>
  readonly github?: Partial<GitHubClientShape>
  readonly gitlab?: Partial<GitLabClientShape>
  readonly git?: Partial<GitClientShape>
  readonly google?: Partial<GoogleClientShape>
  readonly boilerplate?: Partial<BoilerplateRendererShape>
}

export const makeTestLayer = (options: TestLayerOptions = {}) =>
  Layer.mergeAll(
    makeTestFileSystem(options.files),
    makeTestSpawner(options.commands),
    makeTestEnvironment(options.env),
    makeTestAwsClient(options.aws),
    makeTestGitHubClient(options.github),
    makeTestGitLabClient(options.gitlab),
    makeTestGitClient(options.git),
    makeTestGoogleClient(options.google),
    makeTestBoilerplate(options.boilerplate),
  )
