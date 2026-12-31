import { randomUUID } from "node:crypto"
import path from "node:path"
import { Effect, Redacted } from "effect"
import { isRunbookFile, NOT_A_RUNBOOK, RUNBOOK_FILE } from "@runbooks/core/document/runbookFile"
import { isSafeShellWord, shellWord } from "@runbooks/core/domain/exec/blockEnv"
import { gitFailureOf } from "@runbooks/core/domain/git/failure"
import { isGitLabHost } from "@runbooks/core/domain/git/gitlab-host"
import { githubHostKind, isGitHubHost } from "@runbooks/core/domain/git/github-host"
import type { GitProvider } from "@runbooks/core/domain/git/providers"
import { githubHosts, providerOfHost, tokenForHost } from "@runbooks/core/domain/git/hostToken"
import { gitCouldNotStart } from "@runbooks/core/domain/git/operations"
import { gitCredentialUsername } from "@runbooks/core/domain/git/url"
import { installCliNote } from "@runbooks/core/domain/gitAuth/request"
import { redactSecrets, registerSecret } from "@runbooks/core/domain/vcs/redact"
import { resolveRunbookPath } from "@runbooks/core/domain/workspace/file"
import type { FileWriteError, GitError, SpawnError } from "@runbooks/core/errors"
import { RemoteSourceError } from "@runbooks/core/errors"
import {
  parseRemoteSource,
  redactSourceCredentials,
  resolveRef,
} from "@runbooks/core/remote-source"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { GitClient } from "@runbooks/core/services/GitClient"
import type { Environment } from "@runbooks/core/services/Environment"
import type { ProcessSpawner } from "@runbooks/core/services/ProcessSpawner"
import { LAYOUT_FOLDER } from "./system/userData.ts"

/** A GHES host can have any name: only the user's configuration, `provider`, can place it. */
export function authHintForHost(
  host: string,
  provider?: GitProvider,
): { envRemedy: string; cliCmd: string; installNote: string } | undefined {
  const lower = host.toLowerCase()
  const github = installCliNote(["github"])
  const gitlab = installCliNote(["gitlab"])
  if (lower === "github.com") {
    return { envRemedy: "GITHUB_TOKEN", cliCmd: "gh auth login", installNote: github }
  }
  if (!isSafeShellWord(lower)) return undefined
  const word = shellWord(lower)
  const forge =
    provider ?? (isGitHubHost(lower) ? "github" : isGitLabHost(lower) ? "gitlab" : undefined)
  switch (forge) {
    case "github":
      return {
        envRemedy:
          githubHostKind(lower) === "ghes"
            ? `GH_ENTERPRISE_TOKEN and GH_HOST=${word}`
            : `GITHUB_TOKEN and GH_HOST=${word}`,
        cliCmd: `gh auth login --hostname ${word}`,
        installNote: github,
      }
    case "gitlab":
      return lower === "gitlab.com"
        ? { envRemedy: "GITLAB_TOKEN", cliCmd: "glab auth login", installNote: gitlab }
        : {
            envRemedy: `GITLAB_TOKEN and GITLAB_HOST=${word}`,
            cliCmd: `glab auth login --hostname ${word}`,
            installNote: gitlab,
          }
    case undefined:
      return undefined
    default: {
      const unhandled: never = forge
      return unhandled
    }
  }
}

export interface ClassifiedCloneError {
  readonly kind: "auth" | "network" | "unknown"
  readonly hint: string
}

type Transport = "https" | "http" | "ssh"

const notDownloaded = (why: string): string => `failed to download runbook: ${why}`

export function classifyCloneError(opts: {
  host: string
  owner: string
  repo: string
  stderr: string
  hadToken: boolean
  provider?: GitProvider | undefined
  transport?: Transport | undefined
}): ClassifiedCloneError {
  const { host, owner, repo, stderr, hadToken, provider, transport } = opts
  const ssh = transport === "ssh"
  const repoPath = [host, owner, repo].filter(Boolean).join("/")
  const refused = (notFound: boolean): ClassifiedCloneError => {
    const hint = (head: string, remedies: ReadonlyArray<string>, command?: string) => {
      const all = [...remedies, ...(notFound ? ["check that the repository exists"] : [])]
      const listed = command === undefined ? all : [...all, command]
      const last = listed.at(-1)
      return {
        kind: "auth" as const,
        hint:
          last === undefined
            ? head
            : `${head}: ${listed.length === 1 ? last : `${listed.slice(0, -1).join(", ")}, or ${last}`}`,
      }
    }
    if (ssh)
      return hint(`SSH authentication failed for ${repoPath}`, [
        "check that your SSH key is loaded (ssh-add) and has access to the repository",
        "use an https:// URL",
      ])
    if (transport === "http")
      return hint(`authentication required for ${repoPath}`, [
        "access tokens are sent only over https, so use an https:// URL",
      ])
    const hints = authHintForHost(host, provider)
    if (!hadToken)
      return hints
        ? hint(
            `authentication required for ${repoPath}`,
            [`set ${hints.envRemedy}`],
            `run: ${hints.cliCmd} ${hints.installNote}`,
          )
        : hint(`authentication required for ${repoPath}`, [`provide an access token for ${host}`])
    const head = `authentication failed for ${repoPath} (token may be invalid or expired)`
    return hints
      ? hint(head, [`verify ${hints.envRemedy}`], `re-run: ${hints.cliCmd}`)
      : hint(head, [])
  }
  const failure = gitFailureOf({ stderr })
  switch (failure.kind) {
    case "hostKeyNotTrusted":
      return ssh
        ? {
            kind: "auth",
            hint: `the SSH host key for ${host} is not trusted yet: connect to it once from a terminal to verify and save its key, or use an https:// URL`,
          }
        : refused(false)
    case "stalled":
      return {
        kind: "network",
        hint: `${host} ${failure.seconds === undefined ? "stopped answering" : `sent nothing for ${failure.seconds} seconds`}, so Runbooks gave up. Check your internet connection or proxy.`,
      }
    case "unreachable":
      return { kind: "network", hint: `Could not reach ${host}. Check your internet connection.` }
    case "authenticationRefused":
      return refused(false)
    case "repositoryNotFound":
      return refused(true)
    case "stoppedByRunbooks":
    case "dubiousOwnership":
    case "branchExists":
    case "objectsMissing":
    case "other":
      return {
        kind: "unknown",
        // git's stderr can echo a URL with a token in it.
        hint: notDownloaded(redactSecrets(stderr) || "unknown error"),
      }
  }
}

export const clonesFolder = (userData: string): string =>
  path.join(userData, LAYOUT_FOLDER, "clones")

export const removeClones = (clones: string): Effect.Effect<void, FileWriteError, FileSystem> =>
  Effect.gen(function* () {
    yield* (yield* FileSystem).rm(clones, { recursive: true, force: true })
  })

const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i

function cloneDirName(repo: string): string {
  const plain = /^[\w.-]+$/.test(repo) && repo !== "." && repo !== ".."
  return plain && !WINDOWS_DEVICE_NAME.test(repo) ? repo : "repo"
}

const CLONE_FOLDER_MODE = 0o700

export const resolveRemoteRunbook = (
  source: string,
  clones: string,
): Effect.Effect<
  string,
  RemoteSourceError,
  Environment | FileSystem | GitClient | ProcessSpawner
> =>
  Effect.gen(function* () {
    const shown = redactSourceCredentials(source)
    const fs = yield* FileSystem
    const github = yield* githubHosts
    let parsed = yield* parseRemoteSource(source, { githubHosts: github })
    const { host, owner, repo, cloneURL } = parsed

    const transport: Transport = cloneURL.startsWith("https://")
      ? "https"
      : cloneURL.startsWith("http://")
        ? "http"
        : "ssh"
    const provider = yield* providerOfHost(host, github)
    const token =
      transport === "https" && provider !== undefined
        ? yield* tokenForHost(provider, host)
        : undefined
    const auth = token === undefined ? {} : { token: Redacted.value(token) }
    registerSecret(auth.token)
    const username = gitCredentialUsername(provider)

    const failWithHint = (failure: GitError | SpawnError) =>
      Effect.fail(
        new RemoteSourceError({
          url: shown,
          message:
            failure._tag === "SpawnError"
              ? notDownloaded(gitCouldNotStart(failure, "Runbooks could not start git"))
              : classifyCloneError({
                  host,
                  owner,
                  repo,
                  stderr: failure.stderr,
                  hadToken: token !== undefined,
                  provider,
                  transport,
                }).hint,
        }),
      )

    if (parsed.refAndPath !== undefined) {
      const resolved = yield* resolveRef(cloneURL, parsed.refAndPath, {
        ...auth,
        username,
      }).pipe(Effect.catch(failWithHint))
      const { refAndPath: _split, ...unsplit } = parsed
      parsed = { ...unsplit, ref: resolved.ref, path: resolved.path }
    }

    const folder = path.join(clones, randomUUID())
    yield* fs.mkdir(folder, { recursive: true, mode: CLONE_FOLDER_MODE }).pipe(
      Effect.mapError(
        (failure) =>
          new RemoteSourceError({
            url: shown,
            message: `could not make a folder for the clone in ${clones}: ${String(failure.cause)}`,
          }),
      ),
    )
    const dest = path.join(folder, cloneDirName(repo))
    const { ref, path: inRepo } = parsed
    const repoLabel = [host, owner, repo].filter(Boolean).join("/")
    const at = ref ? ` at ${ref}` : ""

    return yield* Effect.gen(function* () {
      yield* (yield* GitClient)
        .cloneSimple(cloneURL, dest, {
          ...(ref !== undefined ? { ref } : {}),
          ...auth,
          username,
        })
        .pipe(Effect.catch(failWithHint))

      const target = inRepo ? path.join(dest, inRepo) : dest
      if (!(yield* fs.exists(target))) {
        return yield* new RemoteSourceError({
          url: shown,
          message: `"${inRepo}" was not found in ${repoLabel}${at}`,
        })
      }
      const runbook = yield* resolveRunbookPath(target).pipe(
        Effect.mapError(
          () =>
            new RemoteSourceError({
              url: shown,
              message: `no ${RUNBOOK_FILE} in ${inRepo ? `"${inRepo}"` : "the root"} of ${repoLabel}${at}`,
            }),
        ),
      )
      if (!(yield* fs.isContainedInReal(runbook, dest))) {
        return yield* new RemoteSourceError({
          url: shown,
          message: `"${inRepo}" in ${repoLabel} points outside the repository`,
        })
      }
      if (!isRunbookFile(runbook)) {
        return yield* new RemoteSourceError({ url: shown, message: NOT_A_RUNBOOK })
      }
      return runbook
    }).pipe(
      Effect.onError(() => fs.rm(folder, { recursive: true, force: true }).pipe(Effect.ignore)),
    )
  })
