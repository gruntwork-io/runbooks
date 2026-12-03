import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { z } from "zod"
import { useApi } from "@/contexts/ApiContext"
import { useRunbookContext } from "@/contexts/useRunbook"
import { useSessionHistory } from "@/contexts/useSessionHistory"
import { parseSavedPullRequest } from "@/lib/sessionHistory"
import { normalizeBlockId } from "@/lib/utils"
import { revealOutput, revealOutputs } from "@/lib/outputValues"
import { cleanIpcErrorMessage } from "@/lib/ipcError"
import { deriveProviderFromAuth } from "@/components/mdx/_shared/lib/gitProvider"
import {
  DEFAULT_GITHUB_HOST,
  tryNormalizeGitHubHost,
} from "@/components/mdx/_shared/lib/githubHost"
import { normalizeInstanceBaseUrl } from "@/components/mdx/GitAuth/utils"
import type { LogEntry } from "@/hooks/useApiExec"
import type {
  GitCloneStatus,
  CloneResult,
  GitHubOrg,
  GitHubRepo,
  GitHubRef,
  GitLabNamespace,
  GitLabProjectList,
  GitLabRef,
  LocalRepoInfo,
} from "../types"
import type { GitCloneRequest } from "../../../../../../electron/shared/channels.ts"

const CloneLogEventSchema = z.object({
  line: z.string(),
  timestamp: z.string().optional(),
  replace: z.boolean().optional(),
  cloneId: z.string().optional(),
})

const DEFAULT_GITLAB_HOST = "gitlab.com"

function createLogEntry(line: string, timestamp?: string): LogEntry {
  return {
    line,
    timestamp: timestamp ?? new Date().toISOString(),
  }
}

/** A repository the block had ready when the session was last open. */
interface RestoredClone {
  result: CloneResult
  outputs: Record<string, string>
}

interface UseGitCloneOptions {
  id: string
  /** The linked auth block's id (see linkedAuthId), if any. */
  authId?: string | undefined
  /**
   * The repository to start from, from the session's history. The block shows
   * it and publishes its outputs at once, then checks that it is still a
   * repository on disk, and starts over if it is not.
   */
  restored?: RestoredClone | undefined
  /** Called when the block publishes a repository's outputs, from a clone or a local checkout. */
  onReady?: ((result: CloneResult, outputs: Record<string, string>) => void) | undefined
  /** Called when the restored repository turned out to be gone, and the block started over. */
  onRestoreLost?: (() => void) | undefined
}

export function useGitClone({ id, authId, restored, onReady, onRestoreLost }: UseGitCloneOptions) {
  const api = useApi()
  const history = useSessionHistory()
  const { registerOutputs, blockOutputs: allOutputs } = useRunbookContext()

  // State
  const [cloneStatus, setCloneStatus] = useState<GitCloneStatus>(restored ? "success" : "pending")
  // A cancelled clone still being stopped in main; cloneStatus stays 'running'.
  const [cancelling, setCancelling] = useState(false)
  const [logs, setLogs] = useState<LogEntry[]>([])
  const [cloneResult, setCloneResult] = useState<CloneResult | null>(restored?.result ?? null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  // Why the repository the session's history had is not shown: it is gone.
  const [restoreError, setRestoreError] = useState<string | null>(null)
  // The restored repository is on another branch or tag than the session saved.
  const [refMismatch, setRefMismatch] = useState<{ saved: string; current: string } | null>(null)
  const [hasGitHubToken, setHasGitHubToken] = useState(false)
  const [tokenChecked, setTokenChecked] = useState(false)
  const [workingDir, setWorkingDir] = useState<string | null>(null)

  // Local-checkout preview: what `git:local-repo` reports about the directory
  // currently typed/picked, before the user confirms it.
  const [localPreview, setLocalPreview] = useState<LocalRepoInfo | null>(null)
  const [localPreviewStatus, setLocalPreviewStatus] = useState<
    "idle" | "checking" | "valid" | "invalid"
  >("idle")
  const [localPreviewError, setLocalPreviewError] = useState<string | null>(null)

  // Seeding an empty repo's default branch: status of that one action, plus
  // the outputs held back until it succeeds. A repo with no commits has no
  // branch for a pull request to target, so the block withholds its outputs
  // (and its worktree registration) rather than letting downstream blocks run
  // toward a failure that only surfaces after their work is already pushed.
  const [seedStatus, setSeedStatus] = useState<"idle" | "running" | "fail">("idle")
  const [seedError, setSeedError] = useState<string | null>(null)
  const pendingOutputsRef = useRef<Record<string, string> | null>(null)

  // Guards against a slow preview for an earlier path landing after a newer one.
  const previewSeqRef = useRef(0)

  // Ref to the progress listener unsubscriber so cancel() can clean up
  const unsubLogRef = useRef<(() => void) | null>(null)

  // The current clone run. clone(), cancel() and reset() bump it, so a run
  // that was cancelled (or superseded) can't apply its late result or
  // clean-up, and neither can a default-branch seed started for it.
  const cloneRunRef = useRef(0)
  // Backend id of the clone in flight, so cancel() can stop git itself.
  const cloneIdRef = useRef<string | null>(null)

  const onReadyRef = useRef(onReady)
  const onRestoreLostRef = useRef(onRestoreLost)
  useEffect(() => {
    onReadyRef.current = onReady
    onRestoreLostRef.current = onRestoreLost
  })

  // Hand downstream blocks the repository: its outputs, and the block's caller
  // the news that it is ready.
  const publish = useCallback(
    (result: CloneResult, outputs: Record<string, string>) => {
      registerOutputs(id, outputs)
      onReadyRef.current?.(result, outputs)
    },
    [id, registerOutputs],
  )

  // A restored repository is shown and published at once, and then checked:
  // the session's history says it was there when the session was last open,
  // not that it still is. Restoring publishes nothing new, so onReady stays
  // out of it. A repository someone moved to another branch since is left
  // alone, and the block says so.
  const [restoredAtMount] = useState(restored)
  useEffect(() => {
    if (restoredAtMount === undefined) return
    registerOutputs(id, restoredAtMount.outputs)
    const runId = cloneRunRef.current
    void api
      .invoke("git:local-repo", { path: restoredAtMount.result.absolutePath })
      .then((check) => {
        // The user has moved on (Clone again) since: the check is moot.
        if (runId !== cloneRunRef.current) return
        if (check.status === "success") {
          const saved = restoredAtMount.result.ref
          const current = check.ref ?? ""
          // A pull request block in the session moved it to its branch: that's
          // where the runbook left it, not a change made outside it.
          const openedBranches = history.savedOfKind("pull-request").flatMap((payload) => {
            const request = parseSavedPullRequest(payload)
            return request?.status === "created" ? [request.result.branchName] : []
          })
          if (saved && current !== saved && !openedBranches.includes(current)) {
            setRefMismatch({ saved, current })
          }
          return
        }
        cloneRunRef.current++
        setCloneStatus("ready")
        setCloneResult(null)
        registerOutputs(id, {})
        setRestoreError(
          `The repository at ${restoredAtMount.result.absolutePath} is gone: ${check.error ?? "it is no longer a git repository"}.`,
        )
        onRestoreLostRef.current?.()
      })
      // An IPC failure says nothing about the repository: keep showing it.
      .catch(() => {})
  }, [api, history, id, registerOutputs, restoredAtMount])

  // Check if the auth dependency is met. The linked block is met once it has
  // emitted a token (GITHUB_TOKEN or GITLAB_TOKEN) or the __AUTHENTICATED
  // marker (env-prefilled credentials stored server-side).
  const gitHubAuthMet = useMemo((): boolean => {
    if (!authId) return true // No dependency
    const outputs = allOutputs[normalizeBlockId(authId)]?.values
    if (!outputs) return false
    // A token counts only if it isn't empty, which needs its real value
    const values: Partial<Record<string, string>> = revealOutputs(outputs)
    if (values.GITHUB_TOKEN && values.GITHUB_TOKEN !== "") return true
    if (values.GITLAB_TOKEN && values.GITLAB_TOKEN !== "") return true
    if (values.__AUTHENTICATED === "true") return true
    return false
  }, [authId, allOutputs])

  // Provider of the linked auth block, derived from its outputs. Passed to the
  // clone so the backend resolves the matching session token (and oauth2 vs
  // x-access-token username) by PROVIDER rather than parsing the remote host —
  // the only thing that works for self-hosted GitHub/GitLab instances.
  const authProvider = useMemo(
    () => deriveProviderFromAuth(authId, allOutputs),
    [authId, allOutputs],
  )

  // The GitHub host of the linked auth block (its GITHUB_HOST output):
  // github.com, a *.ghe.com tenant, or a GHES host. The repo browser lists and
  // builds clone URLs against it. Defaults to github.com.
  const githubHost = useMemo((): string => {
    if (!authId) return DEFAULT_GITHUB_HOST
    const host = tryNormalizeGitHubHost(
      revealOutput(allOutputs[normalizeBlockId(authId)]?.values?.GITHUB_HOST),
    )
    return host ?? DEFAULT_GITHUB_HOST
  }, [authId, allOutputs])

  // The GitLab instance of the linked auth block (its GITLAB_HOST output,
  // host and port only). Defaults to gitlab.com.
  const gitlabHost = useMemo((): string => {
    if (!authId) return DEFAULT_GITLAB_HOST
    const origin = normalizeInstanceBaseUrl(
      revealOutput(allOutputs[normalizeBlockId(authId)]?.values?.GITLAB_HOST),
    )
    return origin ? new URL(origin).host : DEFAULT_GITLAB_HOST
  }, [authId, allOutputs])

  // Fetch session working directory for path preview
  const fetchWorkingDir = useCallback(async () => {
    try {
      const data = await api.invoke("session:get")
      if (data.workingDir) {
        setWorkingDir(data.workingDir)
      }
    } catch {
      // Non-critical — path preview just won't show
    }
  }, [api])

  // Detect if a GitHub token is available in the session
  const checkGitHubToken = useCallback(async () => {
    // Fetch working dir in parallel
    void fetchWorkingDir()

    try {
      const orgs = await api.invoke("github:orgs", { host: githubHost })
      // If we got orgs back (even just the user), we have a token
      setHasGitHubToken(Array.isArray(orgs) && orgs.length > 0)
    } catch {
      setHasGitHubToken(false)
    } finally {
      setTokenChecked(true)
      // Only leave the initial state: the check can finish after the user has
      // already started a clone, which must stay running (or done).
      setCloneStatus((prev) => (prev === "pending" ? "ready" : prev))
    }
  }, [api, fetchWorkingDir, githubHost])

  // The GitHub browser fetchers reject on failure so the browser can show why
  // a list is empty, rather than an expired token or a 403 reading as "none".
  const fetchOrgs = useCallback(async (): Promise<GitHubOrg[]> => {
    return api.invoke("github:orgs", { host: githubHost })
  }, [api, githubHost])

  const fetchRepos = useCallback(
    async (owner: string): Promise<GitHubRepo[]> => {
      return api.invoke("github:repos", { org: owner, host: githubHost })
    },
    [api, githubHost],
  )

  const fetchRefs = useCallback(
    async (owner: string, repo: string): Promise<GitHubRef[]> => {
      const refs = await api.invoke("github:refs", { owner, repo, host: githubHost })
      return refs.map((r) => ({ name: r.ref, type: r.type }))
    },
    [api, githubHost],
  )

  // The GitLab browser fetchers, against the linked block's instance. They
  // reject on failure, like the GitHub ones.
  const fetchGitLabNamespaces = useCallback(async (): Promise<GitLabNamespace[]> => {
    return api.invoke("gitlab:namespaces", { host: gitlabHost })
  }, [api, gitlabHost])

  const fetchGitLabProjects = useCallback(
    async (namespace: GitLabNamespace, search?: string): Promise<GitLabProjectList> => {
      return api.invoke("gitlab:projects", {
        namespace: { id: namespace.id, kind: namespace.kind },
        ...(search ? { search } : {}),
        host: gitlabHost,
      })
    },
    [api, gitlabHost],
  )

  const fetchGitLabRefs = useCallback(
    async (projectPath: string): Promise<GitLabRef[]> => {
      const refs = await api.invoke("gitlab:refs", { project: projectPath, host: gitlabHost })
      return refs.map((r) => ({ name: r.ref, type: r.type }))
    },
    [api, gitlabHost],
  )

  // Execute the clone operation. Returns 'directory_exists' if the destination
  // already exists and force was not set, so the caller can prompt the user.
  const clone = useCallback(
    async (
      url: string,
      ref: string,
      repoPath: string,
      localPath: string,
      force?: boolean,
    ): Promise<"directory_exists" | void> => {
      const runId = ++cloneRunRef.current
      const cloneId = crypto.randomUUID()
      cloneIdRef.current = cloneId
      setCloneStatus("running")
      setCancelling(false)
      setLogs([])
      setCloneResult(null)
      setErrorMessage(null)
      setRestoreError(null)

      let unsubLog: (() => void) | null = null

      try {
        const body: GitCloneRequest = { url, cloneId }
        if (ref) body.ref = ref
        if (repoPath) body.repo_path = repoPath
        if (localPath) body.localPath = localPath
        if (force) body.force = true
        if (authProvider) body.provider = authProvider

        // Subscribe to streaming events before starting the clone.
        // Store in ref so cancel() can unsubscribe.
        unsubLog = api.on("git:clone-progress", (data) => {
          const parsed = CloneLogEventSchema.safeParse(data)
          // The channel is shared, so skip another clone's lines. Main echoes
          // the cloneId sent below on every event.
          if (parsed.success && parsed.data.cloneId === cloneId) {
            const newEntry = createLogEntry(parsed.data.line, parsed.data.timestamp)
            setLogs((prev) => {
              if (parsed.data.replace && prev.length > 0) {
                return [...prev.slice(0, -1), newEntry]
              }
              return [...prev, newEntry]
            })
          }
        })
        unsubLogRef.current = unsubLog

        const result = await api.invoke("git:clone", body)
        // Cancelled while git ran: the block has moved on without this result.
        if (runId !== cloneRunRef.current) return

        if (result.error === "directory_exists") {
          setCloneStatus("ready")
          return "directory_exists"
        }

        if (result.status === "success") {
          const cloned = result as unknown as CloneResult
          if (result.outputs) {
            // Hold the outputs back for an empty repo — publishing clone_path
            // would let downstream blocks start work this repo can't yet accept
            // a pull request for.
            if (result.hasCommits === false) {
              pendingOutputsRef.current = result.outputs
            } else {
              publish(cloned, result.outputs)
            }
          }
          setCloneResult(cloned)
          setCloneStatus("success")
        } else {
          setErrorMessage(result.error || "Clone failed")
          setCloneStatus("fail")
        }
      } catch (error) {
        if (runId !== cloneRunRef.current) return
        const msg =
          error instanceof Error
            ? cleanIpcErrorMessage(error.message)
            : "An unexpected error occurred"
        setErrorMessage(msg)
        setCloneStatus("fail")
        setLogs((prev) => [...prev, createLogEntry(`Error: ${msg}`)])
      } finally {
        // Clean up progress listener after a short delay to allow
        // late-arriving IPC events to be delivered.
        if (unsubLog) {
          const unsub = unsubLog
          setTimeout(() => unsub(), 200)
        }
        // A cancelled run must not clear the refs of the retry that replaced it,
        // or a second Cancel could no longer reach that retry.
        if (unsubLogRef.current === unsubLog) unsubLogRef.current = null
        if (cloneIdRef.current === cloneId) cloneIdRef.current = null
      }
    },
    [api, publish, authProvider],
  )

  // Open the native folder picker and return the chosen directory, if any.
  // Kept in the hook so every IPC call this block makes goes through useApi().
  const browseForRepoDir = useCallback(async (): Promise<string | null> => {
    try {
      const result = await api.invoke("native:show-open-dialog", {
        properties: ["openDirectory"],
      })
      return result?.filePaths?.[0] ?? null
    } catch {
      // Dialog dismissed or unavailable.
      return null
    }
  }, [api])

  // Inspect a local checkout WITHOUT registering it, to drive the inline
  // "is this a git repo?" preview as the user types or browses.
  const previewLocalRepo = useCallback(
    async (repoDir: string) => {
      const seq = ++previewSeqRef.current
      if (!repoDir.trim()) {
        setLocalPreview(null)
        setLocalPreviewStatus("idle")
        setLocalPreviewError(null)
        return
      }

      setLocalPreviewStatus("checking")
      try {
        const result = await api.invoke("git:local-repo", { path: repoDir.trim() })
        if (seq !== previewSeqRef.current) return // superseded by a newer path
        if (result.status === "success") {
          setLocalPreview(result as LocalRepoInfo)
          setLocalPreviewStatus("valid")
          setLocalPreviewError(null)
        } else {
          setLocalPreview(null)
          setLocalPreviewStatus("invalid")
          setLocalPreviewError(result.error ?? "Not a git repository")
        }
      } catch (error) {
        if (seq !== previewSeqRef.current) return
        setLocalPreview(null)
        setLocalPreviewStatus("invalid")
        setLocalPreviewError(
          error instanceof Error
            ? cleanIpcErrorMessage(error.message)
            : "Failed to inspect directory",
        )
      }
    },
    [api],
  )

  // Confirm a local checkout: register it as a session worktree and emit the
  // same outputs a clone would, so downstream blocks can't tell the difference.
  // Returns the repo metadata so the caller can register the worktree in the
  // renderer's GitWorkTree context.
  const selectLocalRepo = useCallback(
    async (repoDir: string): Promise<LocalRepoInfo | null> => {
      setCloneStatus("running")
      setErrorMessage(null)
      setRestoreError(null)
      setCloneResult(null)

      try {
        const result = await api.invoke("git:local-repo", {
          path: repoDir.trim(),
          register: true,
          ...(authProvider ? { provider: authProvider } : {}),
        })

        if (result.status !== "success") {
          setErrorMessage(result.error ?? "Failed to use local checkout")
          setCloneStatus("fail")
          return null
        }

        const selected: CloneResult = {
          fileCount: result.fileCount ?? 0,
          absolutePath: result.absolutePath ?? "",
          relativePath: result.relativePath ?? "",
          ref: result.ref,
          hasCommits: result.hasCommits,
        }
        if (result.outputs) {
          if (result.hasCommits === false) {
            pendingOutputsRef.current = result.outputs
          } else {
            publish(selected, result.outputs)
          }
        }
        setCloneResult(selected)
        setCloneStatus("success")
        return result as LocalRepoInfo
      } catch (error) {
        const msg =
          error instanceof Error
            ? cleanIpcErrorMessage(error.message)
            : "An unexpected error occurred"
        setErrorMessage(msg)
        setCloneStatus("fail")
        return null
      }
    },
    [api, publish, authProvider],
  )

  // Seed an empty repo's default branch with an empty initial commit, then
  // release everything that was held back so the block behaves exactly as it
  // would have if the repo had arrived with commits.
  const initDefaultBranch = useCallback(
    async (branch: string) => {
      if (!cloneResult?.absolutePath) return
      // 'Clone again' (or another clone) while this runs moves the block on to
      // another repo, whose held-back outputs this seed must not release.
      const runId = cloneRunRef.current
      setSeedStatus("running")
      setSeedError(null)

      try {
        const result = await api.invoke("git:init-default-branch", {
          worktreePath: cloneResult.absolutePath,
          branch,
          ...(authProvider ? { provider: authProvider } : {}),
        })
        if (runId !== cloneRunRef.current) return

        if ("error" in result) {
          setSeedError(result.error)
          setSeedStatus("fail")
          return
        }

        // The seeded branch is now the repo's only ref, so it is what a pull
        // request should target.
        const seeded: CloneResult = { ...cloneResult, hasCommits: true, ref: result.branch }
        if (pendingOutputsRef.current) {
          publish(seeded, pendingOutputsRef.current)
          pendingOutputsRef.current = null
        }
        setCloneResult(seeded)
        setSeedStatus("idle")
      } catch (error) {
        if (runId !== cloneRunRef.current) return
        setSeedError(
          error instanceof Error
            ? cleanIpcErrorMessage(error.message)
            : "Failed to create the default branch",
        )
        setSeedStatus("fail")
      }
    },
    [api, cloneResult, publish, authProvider],
  )

  // Cancel an in-progress clone: stop git in the main process, and detach
  // this run so its late result can't land on the block afterwards.
  const cancel = useCallback(() => {
    const runId = ++cloneRunRef.current
    if (unsubLogRef.current) {
      unsubLogRef.current()
      unsubLogRef.current = null
    }
    const cloneId = cloneIdRef.current
    cloneIdRef.current = null
    const cancelled = () => {
      // A clone or reset since then owns the block.
      if (runId !== cloneRunRef.current) return
      setCancelling(false)
      setLogs((prev) => [...prev, createLogEntry("Clone cancelled by user")])
      setCloneStatus("ready")
    }
    if (!cloneId) {
      cancelled()
      return
    }
    // The block stays busy until main replies, which it does once git has
    // exited and the checkout it made is removed (or after a few seconds), so
    // Clone and Delete & Clone never start while that is still going on. A
    // failed cancel call ends it too: this run is detached either way.
    setCancelling(true)
    api
      .invoke("git:clone-cancel", { cloneId })
      .catch(() => {})
      .finally(cancelled)
  }, [api])

  // Start over ('Clone again' / 'Stop using this repo'). The previous
  // repo's outputs are withdrawn, so downstream blocks wait for the next one
  // instead of carrying on against a repo the user moved away from. A seed
  // still in flight for that repo goes stale too.
  const reset = useCallback(() => {
    cloneRunRef.current++
    setCloneStatus("ready")
    setCancelling(false)
    setLogs([])
    setCloneResult(null)
    setErrorMessage(null)
    setRestoreError(null)
    setRefMismatch(null)
    pendingOutputsRef.current = null
    registerOutputs(id, {})
    setSeedStatus("idle")
    setSeedError(null)
  }, [id, registerOutputs])

  // The local checkout's own metadata survives a reset — the preview is
  // re-run from the form's current path when the user returns to it.
  const resetLocalPreview = useCallback(() => {
    previewSeqRef.current++
    setLocalPreview(null)
    setLocalPreviewStatus("idle")
    setLocalPreviewError(null)
  }, [])

  return {
    // State
    cloneStatus,
    cancelling,
    logs,
    cloneResult,
    errorMessage,
    restoreError,
    refMismatch,
    hasGitHubToken,
    tokenChecked,
    gitHubAuthMet,
    githubHost,
    gitlabHost,
    authProvider,
    workingDir,
    localPreview,
    localPreviewStatus,
    localPreviewError,
    seedStatus,
    seedError,

    // Actions
    clone,
    initDefaultBranch,
    browseForRepoDir,
    previewLocalRepo,
    selectLocalRepo,
    resetLocalPreview,
    cancel,
    reset,
    checkGitHubToken,
    fetchOrgs,
    fetchRepos,
    fetchRefs,
    fetchGitLabNamespaces,
    fetchGitLabProjects,
    fetchGitLabRefs,
  }
}
