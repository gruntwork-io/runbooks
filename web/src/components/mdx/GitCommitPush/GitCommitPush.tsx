import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"
import {
  AlertTriangle,
  CheckCircle,
  ExternalLink,
  GitCommit,
  ListChecks,
  Loader2,
  XCircle,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  BlockIdLabel,
  InlineMarkdown,
  UnmetDependenciesWarning,
  ViewLogs,
  ViewOutputs,
} from "@/components/mdx/_shared"
import { ErrorDisplay } from "@/components/mdx/_shared/components/ErrorDisplay"
import { BlockLink } from "@/components/mdx/_shared/components/BlockLink"
import { ProgressStep } from "@/components/mdx/_shared/components/ProgressStep"
import { useClone } from "@/components/mdx/_shared/hooks/useClone"
import { useTemplateDependencies } from "@/components/mdx/_shared/hooks/useTemplateDependencies"
import { deriveProviderFromRepoUrl } from "@/components/mdx/_shared/lib/gitProvider"
import {
  ChangedFilesView,
  type FileSelection,
} from "@/components/artifacts/workspace/ChangedFilesView"
import { CollapsibleToggle } from "@/components/mdx/GitPullRequest/components/CollapsibleToggle"
import { MergeControl } from "@/components/mdx/GitPullRequest/components/MergeControl"
import { usePrMerge } from "@/components/mdx/GitPullRequest/hooks/usePrMerge"
import {
  knownMergeConditions,
  mergeConditionsError,
  pullRequestRepo,
  unmetMergeCondition,
} from "@/components/mdx/GitPullRequest/mergeConditions"
import { useCommitsAhead } from "@/components/mdx/GitPullRequest/hooks/useCommitsAhead"
import { useAgentBlock } from "@/contexts/useAgentBridge"
import { BlockRunsContext, type BlockRunStatus } from "@/contexts/BlockRunsContext.types"
import { useComponentIdRegistry } from "@/contexts/ComponentIdRegistry"
import { useErrorReporting } from "@/contexts/useErrorReporting"
import { useGitWorkTree } from "@/contexts/useGitWorkTree"
import { useRunbookContext } from "@/contexts/useRunbook"
import { useCloneChanges } from "@/hooks/useGitFileChanges"
import {
  extractTemplateDependenciesFromString,
  requireAllOutputs,
} from "@/lib/extractTemplateDependencies"
import { resolveTemplateReferences } from "@/lib/templateUtils"
import { normalizeBlockId } from "@/lib/utils"
import type { AppError } from "@/types/error"
import { SavedPushSchema, useCommitPush, type SavedPush } from "./hooks/useCommitPush"
import { useSessionHistory } from "@/contexts/useSessionHistory"
import { usePullRequestTarget } from "./hooks/usePullRequestTarget"
import { startsSelected, suggestCommitMessage } from "./selection"
import type { GitCommitPushProps } from "./types"

const BLOCK = "<GitCommitPush>"

/**
 * Commits the files the user chooses from a clone's changes, then pushes:
 * onto a pull request's branch, or the branch the clone is on.
 */
function GitCommitPush({
  id,
  title = "Commit and push",
  description,
  pullRequestId,
  gitCloneId,
  commitMessage: commitMessageProp,
  selectedPaths,
  changedFilesExpanded = false,
  allowPullRequestMerge = false,
  allowPullRequestMergeConditions = [],
}: GitCommitPushProps) {
  const blockRef = useRef<HTMLDivElement>(null)
  const { isDuplicate, isNormalizedCollision, collidingId } = useComponentIdRegistry(
    id,
    "GitCommitPush",
    blockRef,
  )
  const { reportError, clearError } = useErrorReporting()
  const { registerOutputs } = useRunbookContext()
  const { workTrees, activeWorkTree, invalidateGitFileTree } = useGitWorkTree()

  // Where the commit goes: the pull request's clone and branch, or a clone's own branch.
  const target = usePullRequestTarget(pullRequestId, BLOCK)
  const clone = useClone(gitCloneId, {
    id,
    block: BLOCK,
    holds: "the changes to commit",
    activeWithoutClone: true,
  })
  const prCloneId = target.place?.cloneId
  const workTree = pullRequestId
    ? prCloneId
      ? workTrees.find((tree) => normalizeBlockId(tree.id) === normalizeBlockId(prCloneId))
      : target.place
        ? (activeWorkTree ?? undefined)
        : undefined
    : clone.workTree
  const cloneId = pullRequestId ? prCloneId : clone.cloneId
  const provider =
    target.place?.provider ?? deriveProviderFromRepoUrl(workTree?.gitInfo?.repoUrl) ?? "github"

  // Template expressions in the message and paths wait for what they name.
  const dependencies = useMemo(
    () =>
      requireAllOutputs(
        extractTemplateDependenciesFromString(commitMessageProp ?? "", ...(selectedPaths ?? [])),
      ),
    [commitMessageProp, selectedPaths],
  )
  const { unmetInputDeps, unmetOutputDeps, hasAllDependencies, inputs, outputs } =
    useTemplateDependencies(dependencies)
  const templateCtx = useMemo(() => ({ inputs, outputs }), [inputs, outputs])
  const resolvedPaths = useMemo(
    () => selectedPaths?.map((p) => resolveTemplateReferences(p, templateCtx)),
    [selectedPaths, templateCtx],
  )
  const resolvedMessage = commitMessageProp
    ? resolveTemplateReferences(commitMessageProp, templateCtx)
    : undefined

  // The clone's changes, and the ones the user has chosen
  const changes = useCloneChanges(workTree?.localPath)
  const [choices, setChoices] = useState<ReadonlyMap<string, boolean>>(new Map())
  const isSelected = useCallback(
    (path: string) => choices.get(path) ?? startsSelected(resolvedPaths, path),
    [choices, resolvedPaths],
  )
  const chosen = useMemo(
    () => changes.changes.filter((c) => isSelected(c.path)),
    [changes.changes, isSelected],
  )

  // The message follows the chosen files until the user edits it.
  const [typedMessage, setTypedMessage] = useState<string>()
  const message = typedMessage ?? resolvedMessage ?? suggestCommitMessage(chosen)

  // The last push, from the session's history, so a resumed session has its outputs.
  const history = useSessionHistory()
  const [restored] = useState(() => {
    const parsed = SavedPushSchema.safeParse(history.saved(id, "run"))
    return parsed.success ? parsed.data : undefined
  })
  const commitPush = useCommitPush(
    restored && {
      branch: restored.branch,
      commitSha: restored.commitSha,
      committed: restored.committed,
    },
  )
  const pushed = commitPush.pushed
  useEffect(() => {
    if (!restored) return
    registerOutputs(id, {
      BRANCH: restored.branch,
      ...(restored.commitSha ? { COMMIT_SHA: restored.commitSha } : {}),
      ...(restored.prUrl ? { PR_URL: restored.prUrl } : {}),
    })
  }, [restored, registerOutputs, id])

  // Merging the pull request, when the runbook allows it
  const mergeEnabled = allowPullRequestMerge && provider === "github" && !!pullRequestId
  // The pull request's own repository, from its URL, so a clone that changed
  // since it opened can't redirect the merge.
  const prRepo = target.pr ? pullRequestRepo(target.pr.url) : undefined
  const prOnClone =
    !!prRepo &&
    !!workTree &&
    prRepo.owner.toLowerCase() === workTree.gitInfo.repoOwner.toLowerCase() &&
    prRepo.repo.toLowerCase() === workTree.gitInfo.repoName.toLowerCase()
  // Asked of GitHub for any GitHub pull request, so a merge made elsewhere stops pushes too.
  const watchesPr = provider === "github" && !!pullRequestId
  const prRef =
    watchesPr && target.pr && prRepo && prOnClone && workTree
      ? {
          worktreePath: workTree.localPath,
          owner: prRepo.owner,
          repo: prRepo.repo,
          number: target.pr.number,
        }
      : undefined
  const prMerge = usePrMerge(prRef)
  const merged = prMerge.state?.state === "merged"
  // Commits on the clone's branch that the pull request's branch doesn't have yet.
  const unpushed = useCommitsAhead(
    mergeEnabled ? workTree?.localPath : undefined,
    target.pr?.branch,
    `${changes.totalChanges}:${pushed?.commitSha ?? ""}`,
  )
  const mergeBlockedBy =
    mergeEnabled && target.pr && workTree && !prOnClone
      ? "The clone isn't the repository this pull request is in anymore, so it can't be merged from here. Open it on GitHub."
      : unmetMergeCondition(knownMergeConditions(allowPullRequestMergeConditions), {
          uncommittedFiles: changes.totalChanges,
          unpushedCommits: unpushed.count,
          checking: changes.isLoading,
        })

  useEffect(() => {
    if (isDuplicate) {
      reportError({
        componentId: id,
        componentType: "GitCommitPush",
        severity: "error",
        message: `Duplicate GitCommitPush block ID: "${id}"`,
      })
    } else if (isNormalizedCollision) {
      reportError({
        componentId: id,
        componentType: "GitCommitPush",
        severity: "error",
        message: `GitCommitPush ID "${id}" collides with "${collidingId}" after normalization`,
      })
    } else {
      clearError(id)
    }
  }, [id, isDuplicate, isNormalizedCollision, collidingId, reportError, clearError])

  const handlePush = useCallback(async () => {
    if (!workTree) return
    const done = await commitPush.run({
      worktreePath: workTree.localPath,
      ...(target.pr ? { branchName: target.pr.branch } : {}),
      commitMessage: message.trim(),
      paths: chosen.map((c) => c.path),
      provider,
    })
    invalidateGitFileTree()
    if (!done) return
    // The push moved the pull request's head, so Merge waits for GitHub's answer about it.
    prMerge.refresh(true)
    registerOutputs(id, {
      BRANCH: done.branch,
      ...(done.commitSha ? { COMMIT_SHA: done.commitSha } : {}),
      ...(target.pr ? { PR_URL: target.pr.url } : {}),
    })
    history.record(id, "run", {
      kind: "pushed",
      branch: done.branch,
      committed: done.committed,
      ...(done.commitSha ? { commitSha: done.commitSha } : {}),
      ...(target.pr ? { prUrl: target.pr.url } : {}),
    } satisfies SavedPush)
    // The next commit starts from the files that change after this one.
    setChoices(new Map())
    setTypedMessage(undefined)
  }, [
    workTree,
    commitPush,
    target.pr,
    message,
    chosen,
    provider,
    invalidateGitFileTree,
    prMerge,
    registerOutputs,
    history,
    id,
  ])

  const selection: FileSelection = useMemo(
    () => ({
      isSelected,
      setSelected: (paths, selected) =>
        setChoices((prev) => {
          const next = new Map(prev)
          for (const path of paths) next.set(path, selected)
          return next
        }),
      disabled: commitPush.running,
    }),
    [isSelected, commitPush.running],
  )
  const [filesExpanded, setFilesExpanded] = useState(changedFilesExpanded)

  const configError: AppError | null =
    (!id
      ? {
          message: `The ${BLOCK} component requires a non-empty 'id' prop.`,
          details: "Please provide a unique 'id' for this component instance.",
        }
      : null) ??
    (pullRequestId && gitCloneId
      ? {
          message: `The ${BLOCK} block takes pullRequestId or gitCloneId, not both.`,
          details: "With pullRequestId it works in the pull request's clone, so remove gitCloneId.",
        }
      : null) ??
    target.error ??
    (pullRequestId ? null : clone.error) ??
    (allowPullRequestMerge && !pullRequestId
      ? {
          message: `The ${BLOCK} block's allowPullRequestMerge needs pullRequestId.`,
          details: "Set pullRequestId to the pull request block whose pull request it may merge.",
        }
      : null) ??
    (allowPullRequestMerge && target.place && target.place.provider !== "github"
      ? {
          message: `The ${BLOCK} block's allowPullRequestMerge works with GitHub only.`,
          details: "Remove allowPullRequestMerge, and merge the merge request on GitLab.",
        }
      : null) ??
    mergeConditionsError("GitCommitPush", allowPullRequestMerge, allowPullRequestMergeConditions)

  // What an AI agent sees of this block and does to it, through the app's MCP
  // server: the same file choices, message and Push button as the block's own.
  const agentBlockedBy = (): string[] => [
    ...(configError ? [configError.message] : []),
    ...(isDuplicate || isNormalizedCollision ? [`Duplicate block id "${id}"`] : []),
    ...(!workTree ? ["No repository yet: the clone it works in hasn't cloned"] : []),
    ...(workTree && pullRequestId && !target.pr ? ["The pull request isn't open yet"] : []),
    ...(unmetInputDeps.length > 0 ? [`Inputs without a value: ${unmetInputDeps.join(", ")}`] : []),
    ...unmetOutputDeps.map(
      (dep) => `Waiting for outputs of "${dep.blockId}": ${dep.outputNames.join(", ")}`,
    ),
    ...(merged ? ["The pull request is merged"] : []),
  ]
  // Blocks that name this one in `dependsOn`, such as a <Finish>, wait until
  // it's done: its pull request merged, when the block can merge it, or else
  // its files pushed.
  const blockRuns = useContext(BlockRunsContext)
  // Done once merged, when the block can merge; else once pushed. A merge
  // settles it even after a failed push, since the branch takes no more.
  const finished = mergeEnabled ? merged : pushed !== undefined || merged
  const runStatus: BlockRunStatus = commitPush.running
    ? "running"
    : finished
      ? "success"
      : commitPush.error
        ? "fail"
        : "pending"
  const registerRun = blockRuns?.registerBlock
  const reportRun = blockRuns?.reportRun
  useEffect(() => registerRun?.(id, { stop: () => {} }), [registerRun, id])
  useEffect(() => {
    reportRun?.({ blockId: id, status: runStatus, exclusive: false })
  }, [reportRun, id, runStatus])

  useAgentBlock(id, {
    type: "GitCommitPush",
    title,
    status: () => runStatus,
    blockedBy: agentBlockedBy,
    detail: (logOffset, logLimit) => {
      const page = commitPush.logs.slice(logOffset, logOffset + logLimit).map((entry) => entry.line)
      return {
        logs: page,
        logOffset,
        logTotal: commitPush.logs.length,
        nextLogOffset: Math.min(logOffset, commitPush.logs.length) + page.length,
        ...(commitPush.error ? { error: commitPush.error } : {}),
        state: {
          message,
          branch: target.pr?.branch ?? workTree?.gitInfo.ref,
          pullRequest: target.pr?.url,
          files: changes.changes.map((c) => ({ path: c.path, selected: isSelected(c.path) })),
          pushed,
        },
      }
    },
    actions: () => {
      const blocked = agentBlockedBy()
      return [
        {
          name: "set_fields",
          description:
            "Choose the files to commit (paths, from state.files) and the commit message.",
          params: {
            paths: { type: "string[]" as const, description: "Repo-relative paths to commit" },
            message: { type: "string" as const, description: "Commit message" },
          },
          changes: false,
          ...(commitPush.running ? { unavailable: "A push is running." } : {}),
        },
        {
          name: "push",
          description:
            "Commit the chosen files and push, as the block's button does. With no files chosen, it pushes the commits already made.",
          changes: true,
          ...(commitPush.running
            ? { unavailable: "A push is running." }
            : blocked.length > 0
              ? { unavailable: blocked.join("; ") }
              : {}),
        },
      ]
    },
    act: (action, params) => {
      switch (action) {
        case "set_fields": {
          if (Array.isArray(params.paths)) {
            const wanted = new Set(params.paths.filter((p): p is string => typeof p === "string"))
            setChoices(new Map(changes.changes.map((c) => [c.path, wanted.has(c.path)])))
          }
          if (typeof params.message === "string") setTypedMessage(params.message)
          return { ok: true }
        }
        case "push": {
          const blocked = agentBlockedBy()
          if (commitPush.running || blocked.length > 0)
            return { ok: false, reason: blocked.join("; ") || "A push is running" }
          void handlePush()
          return { ok: true, note: "Pushing; get_block shows the result." }
        }
        default:
          return { ok: false, reason: `Unknown action "${action}"` }
      }
    },
  })

  // Kept on the page in the block's place, so the clones above it can still be found.
  if (configError) {
    return (
      <div ref={blockRef}>
        <ErrorDisplay error={configError} />
      </div>
    )
  }
  if (isDuplicate || isNormalizedCollision) return null

  const waitingFor: { what: string; blockId: string | undefined; how: string } | undefined =
    !workTree
      ? { what: "the clone", blockId: cloneId, how: "Clone the repository in the" }
      : pullRequestId && !target.pr
        ? {
            what: "the pull request",
            blockId: pullRequestId,
            how: "Open the pull request in the",
          }
        : undefined
  const ready = !waitingFor && hasAllDependencies && !merged
  const nothingChanged = !changes.isLoading && !changes.tooManyChanges && changes.totalChanges === 0
  const count = chosen.length
  const buttonLabel =
    count === 0 ? "Push" : `Commit and push ${count} ${count === 1 ? "file" : "files"}`
  const done = pushed !== undefined
  const statusClasses = commitPush.error
    ? "bg-destructive-muted border-destructive/30"
    : done
      ? "bg-success-muted border-success/30"
      : "bg-muted border-border"

  return (
    <div
      ref={blockRef}
      data-testid={id}
      className={`runbook-block relative rounded-sm border ${statusClasses} mb-5 p-4`}
    >
      <ProgressStep done={finished} />
      <div className="absolute top-3 right-3 z-20 flex items-center gap-1">
        <BlockIdLabel id={id} size="large" />
      </div>

      <div className="flex @container">
        <div className="border-r border-border pr-2 mr-4 flex flex-col items-center">
          {commitPush.running ? (
            <Loader2 className="size-6 text-info animate-spin" />
          ) : done ? (
            <CheckCircle className="size-6 text-success" />
          ) : (
            <GitCommit className="size-6 text-muted-foreground" />
          )}
        </div>

        <div className="flex-1 min-w-0 space-y-3">
          <div className="flex items-center gap-1 text-md font-bold text-foreground">
            <InlineMarkdown>{title}</InlineMarkdown>
          </div>
          <div className="text-md text-muted-foreground">
            <InlineMarkdown>
              {description ??
                (pullRequestId
                  ? "Commit the files you choose to the pull request, and push them."
                  : "Commit the files you choose, and push them.")}
            </InlineMarkdown>
          </div>

          {waitingFor && (
            <div className="p-3 bg-warning-muted border border-warning/30 rounded-md flex items-start gap-2">
              <AlertTriangle className="size-4 text-warning mt-0.5 shrink-0" />
              <div>
                <p className="text-sm font-medium text-warning-foreground m-0">
                  Waiting for {waitingFor.what}
                </p>
                <p className="text-xs text-warning-foreground m-0 mt-0.5">
                  {waitingFor.how}{" "}
                  {waitingFor.blockId ? <BlockLink blockId={waitingFor.blockId} /> : "GitClone"}{" "}
                  block above.
                </p>
              </div>
            </div>
          )}

          {!hasAllDependencies && (
            <UnmetDependenciesWarning
              blockType="commit"
              unmetInputDeps={unmetInputDeps}
              unmetOutputDeps={unmetOutputDeps}
            />
          )}

          {target.pr && (
            <div
              data-testid="commit-push-pr"
              className="bg-card border border-border rounded-md p-3 space-y-2"
            >
              <a
                href={target.pr.url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-sm text-primary hover:underline"
              >
                <span>
                  {provider === "gitlab" ? "Merge request !" : "Pull request #"}
                  {target.pr.number}
                </span>
                <ExternalLink className="size-3.5 shrink-0" />
              </a>
              <div className="text-xs text-muted-foreground">
                Commits to{" "}
                <code className="bg-muted px-1 py-0.5 rounded font-mono">{target.pr.branch}</code>
              </div>
              {prRef && mergeEnabled ? (
                <MergeControl
                  merge={prMerge}
                  {...(mergeBlockedBy ? { blockedBy: mergeBlockedBy } : {})}
                />
              ) : (
                mergeBlockedBy && <p className="text-xs text-muted-foreground">{mergeBlockedBy}</p>
              )}
            </div>
          )}

          {!waitingFor && (
            <>
              {nothingChanged ? (
                !merged && (
                  <p className="text-sm text-muted-foreground m-0">
                    No files have changed since the last commit, so Push sends only the commits
                    already made.
                  </p>
                )
              ) : (
                <>
                  <CollapsibleToggle
                    expanded={filesExpanded}
                    onToggle={() => setFilesExpanded(!filesExpanded)}
                    label={
                      changes.isLoading && changes.changes.length === 0
                        ? "Checking for changes..."
                        : `${count} of ${changes.totalChanges} changed ${changes.totalChanges === 1 ? "file" : "files"} chosen`
                    }
                    icon={<ListChecks className="size-3.5" />}
                  >
                    <div
                      className="mt-2 h-80 overflow-hidden rounded-md border border-border bg-card"
                      data-testid="commit-push-files"
                    >
                      <ChangedFilesView
                        changes={changes.changes}
                        tooManyChanges={changes.tooManyChanges}
                        totalChanges={changes.totalChanges}
                        isLoading={changes.isLoading}
                        onLoadDiff={changes.fetchFileDiff}
                        letters
                        selection={selection}
                      />
                    </div>
                  </CollapsibleToggle>

                  <label className="block space-y-1">
                    <span className="text-sm font-medium text-foreground">Commit message</span>
                    <input
                      type="text"
                      value={message}
                      onChange={(e) => setTypedMessage(e.target.value)}
                      disabled={commitPush.running || count === 0}
                      placeholder={count === 0 ? "Choose files to commit" : undefined}
                      className="w-full px-3 py-2 text-sm border border-input rounded-md bg-background text-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50"
                    />
                  </label>
                </>
              )}

              <div className="flex items-center gap-3">
                <Button
                  size="sm"
                  onClick={() => void handlePush()}
                  disabled={!ready || commitPush.running || (count > 0 && message.trim() === "")}
                >
                  {commitPush.running ? (
                    <>
                      <Loader2 className="size-4 mr-1 animate-spin" />
                      Pushing...
                    </>
                  ) : (
                    buttonLabel
                  )}
                </Button>
                {!target.pr && (
                  <span className="text-xs text-muted-foreground">
                    {workTree?.gitInfo.ref ? (
                      <>
                        to{" "}
                        <code className="bg-muted px-1 py-0.5 rounded font-mono">
                          {workTree.gitInfo.ref}
                        </code>
                        , the branch the clone is on
                      </>
                    ) : (
                      "to the branch the clone is on"
                    )}
                  </span>
                )}
              </div>
              {count === 0 && !merged && !nothingChanged && (
                <p className="text-xs text-muted-foreground m-0">
                  No files chosen, so Push sends only the commits already made.
                </p>
              )}
              {merged && (
                <p className="text-xs text-muted-foreground m-0">
                  The pull request is merged, so its branch takes no more pushes.
                </p>
              )}
            </>
          )}

          {commitPush.error && (
            <div className="p-3 bg-destructive-muted border border-destructive/30 rounded-md flex items-start gap-2">
              <XCircle className="size-4 text-destructive mt-0.5 shrink-0" />
              <div className="min-w-0">
                <p className="text-sm font-medium text-destructive m-0">Push failed</p>
                <p className="text-xs text-destructive m-0 mt-0.5 font-mono">{commitPush.error}</p>
              </div>
            </div>
          )}

          {pushed && !commitPush.error && !commitPush.running && (
            <div
              data-testid="commit-push-result"
              className="flex items-center gap-2 text-sm text-success font-medium"
            >
              <CheckCircle className="size-4" />
              {pushed.committed ? "Committed and pushed" : "Pushed"} to{" "}
              <code className="font-mono text-xs">{pushed.branch}</code>
              {pushed.commitSha && (
                <code className="font-mono text-xs">{pushed.commitSha.slice(0, 7)}</code>
              )}
            </div>
          )}
        </div>
      </div>

      {commitPush.logs.length > 0 && (
        <div className="mt-4">
          <ViewLogs
            logs={commitPush.logs}
            status={
              commitPush.running
                ? "running"
                : commitPush.error
                  ? "fail"
                  : done
                    ? "success"
                    : "pending"
            }
            autoOpen={commitPush.running}
            blockId={id}
          />
        </div>
      )}
      {pushed && (
        <div className="mt-2">
          <ViewOutputs
            outputs={{
              BRANCH: pushed.branch,
              ...(pushed.commitSha ? { COMMIT_SHA: pushed.commitSha } : {}),
              ...(target.pr ? { PR_URL: target.pr.url } : {}),
            }}
          />
        </div>
      )}
    </div>
  )
}

GitCommitPush.displayName = "GitCommitPush"

export { GitCommitPush }
export default GitCommitPush
