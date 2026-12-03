import {
  CheckCircle,
  XCircle,
  Loader2,
  AlertTriangle,
  Trash2,
  GitPullRequest as GitPullRequestIcon,
} from "lucide-react"
import { useState, useEffect, useMemo, useCallback, useRef } from "react"
import {
  ViewLogs,
  ViewOutputs,
  InlineMarkdown,
  BlockIdLabel,
  UnmetDependenciesWarning,
} from "@/components/mdx/_shared"
import { useComponentIdRegistry } from "@/contexts/ComponentIdRegistry"
import { stringParam, useAgentBlock } from "@/contexts/useAgentBridge"
import { maskOutputs } from "@/lib/outputValues"
import type { BlockComponentType } from "@/contexts/ComponentIdRegistry"
import { useErrorReporting } from "@/contexts/useErrorReporting"
import { useRunbookContext, useAllOutputs, useOutputs } from "@/contexts/useRunbook"
import { resolveTemplateReferences, type TemplateContext } from "@/lib/templateUtils"
import {
  extractTemplateDependenciesFromString,
  requireAllOutputs,
} from "@/lib/extractTemplateDependencies"
import { useTemplateDependencies } from "@/components/mdx/_shared/hooks/useTemplateDependencies"
import {
  deriveProviderFromAuth,
  linkedAuthId,
  deriveProviderFromRepoUrl,
  hostFromRepoUrl,
} from "@/components/mdx/_shared/lib/gitProvider"
import { useCloneChanges } from "@/hooks/useGitFileChanges"
import { useClone } from "@/components/mdx/_shared/hooks/useClone"
import { useSessionHistory } from "@/contexts/useSessionHistory"
import {
  parseSavedForm,
  parseSavedPullRequest,
  type SavedForm,
  type SavedPullRequest,
} from "@/lib/sessionHistory"
import { PR_PROVIDERS } from "./providers"
import { useGitPullRequest } from "./hooks/useGitPullRequest"
import { usePrMerge } from "./hooks/usePrMerge"
import { useCommitsAhead } from "./hooks/useCommitsAhead"
import { PRForm } from "./components/PRForm"
import { PRResultDisplay } from "./components/PRResult"
import { WrongProviderError } from "./components/WrongProviderError"
import { ErrorDisplay } from "@/components/mdx/_shared/components/ErrorDisplay"
import { DuplicateIdError } from "@/components/mdx/_shared/components/DuplicateIdError"
import { BlockLink } from "@/components/mdx/_shared/components/BlockLink"
import { AutoCollapse, CollapseButton } from "@/components/mdx/_shared/components/AutoCollapse"
import { ProgressStep } from "@/components/mdx/_shared/components/ProgressStep"
import { useInstructionMode } from "@/contexts/useInstructionMode"
import { GitPullRequestInstruction } from "./GitPullRequestInstruction"
import type { AppError } from "@/types/error"
import type { GitPullRequestProps, PRBlockStatus } from "./types"
import {
  knownMergeConditions,
  mergeConditionsError,
  pullRequestRepo,
  unmetMergeCondition,
} from "./mergeConditions"

type GitPullRequestInternalProps = GitPullRequestProps & { __registryType?: BlockComponentType }

const STATUS_CONFIG: Record<
  PRBlockStatus,
  { bg: string; icon: typeof GitPullRequestIcon; iconColor: string }
> = {
  success: {
    bg: "bg-success-muted border-success/30",
    icon: CheckCircle,
    iconColor: "text-success",
  },
  fail: {
    bg: "bg-destructive-muted border-destructive/30",
    icon: XCircle,
    iconColor: "text-destructive",
  },
  creating: { bg: "bg-info-muted border-info/40", icon: Loader2, iconColor: "text-info" },
  pushing: { bg: "bg-info-muted border-info/40", icon: Loader2, iconColor: "text-info" },
  pending: {
    bg: "bg-muted border-border",
    icon: GitPullRequestIcon,
    iconColor: "text-muted-foreground",
  },
  ready: {
    bg: "bg-muted border-border",
    icon: GitPullRequestIcon,
    iconColor: "text-muted-foreground",
  },
}

/** Resolve template expressions and process escape sequences (\n → newline). */
function resolveAndUnescape(template: string, ctx: TemplateContext): string {
  return resolveTemplateReferences(template, ctx).replace(/\\n/g, "\n")
}

function GitPullRequestInteractive({
  id,
  title,
  description,
  prefilledPullRequestTitle = "",
  prefilledPullRequestDescription = "",
  prefilledPullRequestLabels = [],
  prefilledBranchName = "",
  prefilledCommitMessage = "",
  inputsId,
  githubAuthId,
  gitAuthId,
  provider: propProvider,
  gitCloneId,
  allowPullRequestMerge = false,
  allowPullRequestMergeConditions = [],
  changedFilesExpanded = false,
  __registryType = "GitPullRequest",
  autoCollapse,
}: GitPullRequestInternalProps) {
  // Validate required props
  const validationError = useMemo((): AppError | null => {
    if (!id) {
      return {
        message: `The <${__registryType}> component requires a non-empty 'id' prop.`,
        details: "Please provide a unique 'id' for this component instance.",
      }
    }
    return null
  }, [id, __registryType])

  const blockRef = useRef<HTMLDivElement>(null)
  const { reportError, clearError } = useErrorReporting()
  const clone = useClone(gitCloneId, {
    id,
    block: `<${__registryType}>`,
    holds: "the changes",
    activeWithoutClone: true,
  })
  const activeWorkTree = clone.workTree
  const treeVersion = clone.treeVersion

  // Runbook context for metadata
  const { runbookName } = useRunbookContext()
  const rawOutputs = useAllOutputs()

  // Resolve the effective provider. A locked wrapper passes `provider`; otherwise
  // derive it from the linked auth block (its GIT_PROVIDER output), then from the
  // cloned repo's host as a last resort, defaulting to github. `cfg` drives every
  // provider-specific channel, token var, logo, and label.
  const authId = linkedAuthId({ gitAuthId, githubAuthId })
  const authDerivedProvider = deriveProviderFromAuth(authId, rawOutputs)
  const repoUrlDerivedProvider = deriveProviderFromRepoUrl(activeWorkTree?.gitInfo?.repoUrl)
  const effectiveProvider =
    propProvider ?? authDerivedProvider ?? repoUrlDerivedProvider ?? "github"
  const cfg = PR_PROVIDERS[effectiveProvider]

  // Registered with its clone and provider, so a block below can work on its pull request.
  const { isDuplicate, isNormalizedCollision, collidingId } = useComponentIdRegistry(
    id,
    __registryType,
    blockRef,
    undefined,
    { cloneId: clone.cloneId, provider: effectiveProvider },
  )

  // Provider-aware display defaults
  const titleText = title ?? cfg.defaultTitle
  const descriptionText = description ?? `Open a ${cfg.noun.lower} with your changes`

  // Extract and check template dependencies from the functional props, which
  // gate the block: prefilledPullRequestTitle, prefilledPullRequestDescription,
  // prefilledBranchName, prefilledCommitMessage. The display props (title,
  // description) resolve too, but never block. These props resolve
  // client-side, which can't evaluate a `hasKey` guard, so every output they
  // reference is required.
  const blockingDeps = useMemo(
    () =>
      requireAllOutputs(
        extractTemplateDependenciesFromString(
          prefilledPullRequestTitle,
          prefilledPullRequestDescription,
          prefilledBranchName,
          prefilledCommitMessage,
        ),
      ),
    [
      prefilledPullRequestTitle,
      prefilledPullRequestDescription,
      prefilledBranchName,
      prefilledCommitMessage,
    ],
  )

  const {
    unmetInputDeps,
    unmetOutputDeps,
    hasAllDependencies: hasAllBlockingDependencies,
    inputs,
    outputs,
  } = useTemplateDependencies(blockingDeps, inputsId)

  // Template context for resolving expressions (blocking + display props)
  const templateCtx = useMemo(() => ({ inputs, outputs }), [inputs, outputs])

  // The request the block opened, and the form fields the user edited, from
  // the session's history
  const history = useSessionHistory()
  const [restoredRequest] = useState(() => {
    const saved = parseSavedPullRequest(history.saved(id, "pull-request"))
    return saved?.status === "created" ? saved : undefined
  })
  const [savedFields] = useState(() => parseSavedForm(history.saved(id, "inputs"))?.values ?? {})
  const savedText = (name: string) => {
    const value = savedFields[name]
    return typeof value === "string" ? value : undefined
  }

  const {
    status,
    logs,
    prResult,
    prOutputs,
    errorMessage,
    errorCode,
    conflictBranchName,
    pushError,
    labels,
    labelsLoading,
    authMet,
    wrongProvider,
    createPullRequest,
    pushChanges,
    deleteBranch,
    fetchLabels,
    cancel,
    reset,
  } = useGitPullRequest({
    id,
    cfg,
    authId,
    authDerivedProvider,
    restored: restoredRequest && {
      result: restoredRequest.result,
      outputs: restoredRequest.outputs,
    },
  })

  // Keep the opened request in the session's history, and record nothing when
  // it is what the history already has.
  const lastSavedRequestRef = useRef(restoredRequest && JSON.stringify(restoredRequest))
  useEffect(() => {
    if (status !== "success" || !prResult || !prOutputs) return
    const saved = parseSavedPullRequest({ status: "created", result: prResult, outputs: prOutputs })
    const json = JSON.stringify(saved)
    if (json === lastSavedRequestRef.current) return
    lastSavedRequestRef.current = json
    history.record(id, "pull-request", saved)
  }, [history, id, status, prResult, prOutputs])

  // The clone's changes against the base branch, for the summary and the file list
  const cloneChanges = useCloneChanges(activeWorkTree?.localPath)
  const workspaceChanges = cloneChanges.changes

  const changeSummary = useMemo(() => {
    if (!workspaceChanges || workspaceChanges.length === 0) return null
    return {
      fileCount: workspaceChanges.length,
      additions: workspaceChanges.reduce((sum, c) => sum + c.additions, 0),
      deletions: workspaceChanges.reduce((sum, c) => sum + c.deletions, 0),
    }
  }, [workspaceChanges])

  // A branch that earlier steps committed to (and maybe pushed) has something
  // to open a PR/MR from even with a clean working tree.
  const commitsAhead = useCommitsAhead(
    activeWorkTree?.localPath,
    activeWorkTree?.gitInfo.ref,
    `${treeVersion}:${workspaceChanges?.length ?? 0}`,
  )

  // Resolve prefilled values with template expressions ({{ .inputs.X }} and {{ .outputs.X.Y }})
  const resolvedTitle = useMemo(
    () =>
      prefilledPullRequestTitle ? resolveAndUnescape(prefilledPullRequestTitle, templateCtx) : "",
    [prefilledPullRequestTitle, templateCtx],
  )
  const resolvedDescription = useMemo(
    () =>
      prefilledPullRequestDescription
        ? resolveAndUnescape(prefilledPullRequestDescription, templateCtx)
        : "",
    [prefilledPullRequestDescription, templateCtx],
  )
  const resolvedBranchName = useMemo(
    () => (prefilledBranchName ? resolveAndUnescape(prefilledBranchName, templateCtx) : ""),
    [prefilledBranchName, templateCtx],
  )
  const resolvedCommitMessage = useMemo(
    () => (prefilledCommitMessage ? resolveAndUnescape(prefilledCommitMessage, templateCtx) : ""),
    [prefilledCommitMessage, templateCtx],
  )

  // Resolve display props (title and description support template expressions too)
  const resolvedDisplayTitle = useMemo(
    () => (titleText ? resolveTemplateReferences(titleText, templateCtx) : titleText),
    [titleText, templateCtx],
  )
  const resolvedDisplayDescription = useMemo(
    () =>
      descriptionText ? resolveTemplateReferences(descriptionText, templateCtx) : descriptionText,
    [descriptionText, templateCtx],
  )

  // Prefer an author-provided commit message; otherwise include the runbook name.
  const defaultCommitMessage =
    resolvedCommitMessage ||
    (runbookName ? `Changes from runbook "${runbookName}"` : "Changes from runbook")

  // Form state. A field the user edited starts from what they typed.
  const [prTitle, setPRTitle] = useState(savedText("title") ?? resolvedTitle)
  const [prDescription, setPRDescription] = useState(
    savedText("description") ?? resolvedDescription,
  )
  const [branchName, setBranchName] = useState(
    () =>
      savedText("branchName") ?? (resolvedBranchName || `runbook/${Math.floor(Date.now() / 1000)}`),
  )
  const [commitMessage, setCommitMessage] = useState(
    savedText("commitMessage") ?? defaultCommitMessage,
  )
  const [selectedLabels, setSelectedLabels] = useState<string[]>(() => {
    const saved = savedFields.labels
    return Array.isArray(saved) && saved.every((label) => typeof label === "string")
      ? saved
      : prefilledPullRequestLabels
  })

  // Track if user has manually edited each field
  const [userEditedTitle, setUserEditedTitle] = useState(savedText("title") !== undefined)
  const [userEditedDescription, setUserEditedDescription] = useState(
    savedText("description") !== undefined,
  )
  const [userEditedBranch, setUserEditedBranch] = useState(savedText("branchName") !== undefined)
  const [userEditedCommitMessage, setUserEditedCommitMessage] = useState(
    savedText("commitMessage") !== undefined,
  )

  // The fields the user edited, as the session's history keeps them
  const editedFieldsRef = useRef<Record<string, unknown>>(savedFields)
  const recordEdit = useCallback(
    (fields: Record<string, unknown>) => {
      editedFieldsRef.current = { ...editedFieldsRef.current, ...fields }
      history.record(id, "inputs", {
        values: editedFieldsRef.current,
        submitted: false,
      } satisfies SavedForm)
    },
    [history, id],
  )

  // Update form state during render when resolved values change, unless the
  // user has edited the field
  const [prevResolved, setPrevResolved] = useState({
    title: resolvedTitle,
    description: resolvedDescription,
    branchName: resolvedBranchName,
    commitMessage: defaultCommitMessage,
  })
  if (
    prevResolved.title !== resolvedTitle ||
    prevResolved.description !== resolvedDescription ||
    prevResolved.branchName !== resolvedBranchName ||
    prevResolved.commitMessage !== defaultCommitMessage
  ) {
    if (prevResolved.title !== resolvedTitle && !userEditedTitle && resolvedTitle) {
      setPRTitle(resolvedTitle)
    }
    if (
      prevResolved.description !== resolvedDescription &&
      !userEditedDescription &&
      resolvedDescription
    ) {
      setPRDescription(resolvedDescription)
    }
    if (prevResolved.branchName !== resolvedBranchName && !userEditedBranch && resolvedBranchName) {
      setBranchName(resolvedBranchName)
    }
    if (prevResolved.commitMessage !== defaultCommitMessage && !userEditedCommitMessage) {
      setCommitMessage(defaultCommitMessage)
    }
    setPrevResolved({
      title: resolvedTitle,
      description: resolvedDescription,
      branchName: resolvedBranchName,
      commitMessage: defaultCommitMessage,
    })
  }

  // Determine effective status (override pending → ready when deps met)
  const effectiveStatus: PRBlockStatus = useMemo(() => {
    if (status === "pending" && authMet && activeWorkTree && !wrongProvider) {
      return "ready"
    }
    return status
  }, [status, authMet, activeWorkTree, wrongProvider])

  // Fetch labels when ready. Pass the repo's host so a self-hosted GitLab's or
  // GitHub Enterprise repo's labels are fetched from its own instance, not
  // gitlab.com / github.com.
  useEffect(() => {
    if (
      effectiveStatus === "ready" &&
      activeWorkTree?.gitInfo?.repoOwner &&
      activeWorkTree?.gitInfo?.repoName
    ) {
      void fetchLabels(
        activeWorkTree.gitInfo.repoOwner,
        activeWorkTree.gitInfo.repoName,
        hostFromRepoUrl(activeWorkTree?.gitInfo?.repoUrl),
      )
    }
  }, [
    effectiveStatus,
    activeWorkTree?.gitInfo?.repoOwner,
    activeWorkTree?.gitInfo?.repoName,
    activeWorkTree?.gitInfo?.repoUrl,
    fetchLabels,
  ])

  // Report configuration errors
  useEffect(() => {
    if (isDuplicate) {
      reportError({
        componentId: id,
        componentType: __registryType,
        severity: "error",
        message: `Duplicate ${__registryType} block ID: "${id}"`,
      })
    } else if (isNormalizedCollision) {
      reportError({
        componentId: id,
        componentType: __registryType,
        severity: "error",
        message: `${__registryType} ID "${id}" collides with "${collidingId}" after normalization`,
      })
    } else {
      clearError(id)
    }
  }, [id, isDuplicate, isNormalizedCollision, collidingId, reportError, clearError, __registryType])

  const handleCreatePR = useCallback(() => {
    if (!activeWorkTree) return
    void createPullRequest({
      owner: activeWorkTree.gitInfo.repoOwner,
      repo: activeWorkTree.gitInfo.repoName,
      // The ref the worktree was cloned at is the base/target branch.
      baseBranch: activeWorkTree.gitInfo.ref,
      headBranch: branchName.trim(),
      title: prTitle.trim(),
      body: prDescription,
      commitMessage: commitMessage.trim() || defaultCommitMessage,
      labels: selectedLabels,
      worktreePath: activeWorkTree.localPath,
    })
  }, [
    activeWorkTree,
    prTitle,
    prDescription,
    selectedLabels,
    branchName,
    commitMessage,
    defaultCommitMessage,
    createPullRequest,
  ])

  const handlePush = useCallback(() => {
    if (!activeWorkTree || !prResult) return
    void pushChanges(
      activeWorkTree.localPath,
      prResult.branchName,
      commitMessage.trim() || defaultCommitMessage,
    )
  }, [activeWorkTree, prResult, pushChanges, commitMessage, defaultCommitMessage])

  const handleCreateAnother = useCallback(() => {
    reset()
    setPRTitle(resolvedTitle)
    setPRDescription(resolvedDescription)
    setBranchName(
      userEditedBranch && resolvedBranchName
        ? resolvedBranchName
        : `runbook/${Math.floor(Date.now() / 1000)}`,
    )
    setCommitMessage(defaultCommitMessage)
    setSelectedLabels(prefilledPullRequestLabels)
    setUserEditedTitle(false)
    setUserEditedDescription(false)
    setUserEditedBranch(false)
    setUserEditedCommitMessage(false)
    // The next request starts from a blank form, and from no request.
    editedFieldsRef.current = {}
    history.record(id, "inputs", { values: {}, submitted: false } satisfies SavedForm)
    const none: SavedPullRequest = { status: "none" }
    lastSavedRequestRef.current = JSON.stringify(none)
    history.record(id, "pull-request", none)
  }, [
    history,
    id,
    reset,
    resolvedTitle,
    resolvedDescription,
    resolvedBranchName,
    userEditedBranch,
    prefilledPullRequestLabels,
    defaultCommitMessage,
  ])

  const [deletingBranch, setDeletingBranch] = useState(false)
  const handleDeleteBranch = useCallback(async () => {
    if (!activeWorkTree || !conflictBranchName) return
    setDeletingBranch(true)
    const deleted = await deleteBranch(activeWorkTree.localPath, conflictBranchName)
    setDeletingBranch(false)
    // The button promises a retry: once the conflicting branch is gone, run
    // the create again.
    if (deleted) handleCreatePR()
  }, [activeWorkTree, conflictBranchName, deleteBranch, handleCreatePR])

  const {
    bg: statusClasses,
    icon: IconComponent,
    iconColor: iconClasses,
  } = STATUS_CONFIG[effectiveStatus]
  const isSpinning = effectiveStatus === "creating" || effectiveStatus === "pushing"
  const isFormDisabled = wrongProvider || !authMet || !activeWorkTree || !hasAllBlockingDependencies

  // Block outputs for ViewOutputs: what MAIN actually registered (git:outputs),
  // so the panel can't show names downstream blocks can't reference. Gated on
  // prResult so "create another" hides the previous PR's outputs.
  // The Merge button asks GitHub about the block's pull request once it's open.
  const mergeEnabled = allowPullRequestMerge && effectiveProvider === "github"
  // The pull request's own repository, from its URL, so a clone that changed
  // since it opened (Clone again, a restored session) can't redirect the merge.
  const prRepo = prResult ? pullRequestRepo(prResult.prUrl) : undefined
  const prOnClone =
    !!prRepo &&
    !!activeWorkTree &&
    prRepo.owner.toLowerCase() === activeWorkTree.gitInfo.repoOwner.toLowerCase() &&
    prRepo.repo.toLowerCase() === activeWorkTree.gitInfo.repoName.toLowerCase()
  const prRef =
    mergeEnabled && prResult && prRepo && prOnClone && activeWorkTree
      ? {
          worktreePath: activeWorkTree.localPath,
          owner: prRepo.owner,
          repo: prRepo.repo,
          number: prResult.prNumber,
        }
      : undefined
  const prMerge = usePrMerge(prRef)
  // Commits on the clone's branch that the pull request's branch doesn't have yet.
  const unpushed = useCommitsAhead(
    mergeEnabled ? activeWorkTree?.localPath : undefined,
    prResult?.branchName,
    `${treeVersion}:${workspaceChanges?.length ?? 0}:${status}`,
  )
  const mergeBlockedBy =
    mergeEnabled && prResult && activeWorkTree && !prOnClone
      ? "The clone isn't the repository this pull request is in anymore, so it can't be merged from here. Open it on GitHub."
      : unmetMergeCondition(knownMergeConditions(allowPullRequestMergeConditions), {
          uncommittedFiles: cloneChanges.totalChanges,
          unpushedCommits: unpushed.count,
          checking: cloneChanges.isLoading,
        })

  // A push moves the pull request's head, so what GitHub said about the old one no longer holds.
  const lastStatus = useRef(status)
  useEffect(() => {
    const was = lastStatus.current
    lastStatus.current = status
    if (was === "pushing" && status === "success" && !pushError) prMerge.refresh(true)
  }, [status, pushError, prMerge])

  const registeredOutputs = useOutputs(id)
  const outputValues = useMemo(() => {
    if (!prResult || !registeredOutputs?.length) return null
    return Object.fromEntries(registeredOutputs.map((o) => [o.name, o.value]))
  }, [prResult, registeredOutputs])

  // What an AI agent sees of this block and does to it, through the app's MCP
  // server: the same fields and Create handler as the block's form.
  const agentBlockedBy = (): string[] => [
    ...(validationError ? [validationError.message] : []),
    ...(isDuplicate || isNormalizedCollision ? [`Duplicate block id "${id}"`] : []),
    ...(unmetInputDeps.length > 0 ? [`Inputs without a value: ${unmetInputDeps.join(", ")}`] : []),
    ...unmetOutputDeps.map(
      (dep) => `Waiting for outputs of "${dep.blockId}": ${dep.outputNames.join(", ")}`,
    ),
    ...(!authMet ? ["The auth block it uses hasn't signed in"] : []),
    ...(!activeWorkTree
      ? ["No repository yet: a GitClone block has to clone one or use a local checkout first"]
      : []),
    ...(wrongProvider ? ["The repository is on a different provider than this block"] : []),
  ]
  const agentFields = {
    title: prTitle,
    description: prDescription,
    branch: branchName,
    commitMessage: commitMessage || defaultCommitMessage,
    labels: selectedLabels,
  }
  const agentSetFields = (params: Record<string, unknown>) => {
    const newTitle = stringParam(params, "title")
    const body = typeof params.description === "string" ? params.description : undefined
    const branch = stringParam(params, "branch")
    const message = stringParam(params, "commit_message")
    const newLabels = Array.isArray(params.labels)
      ? params.labels.filter((l): l is string => typeof l === "string")
      : undefined
    if (newTitle !== undefined) {
      setPRTitle(newTitle)
      setUserEditedTitle(true)
    }
    if (body !== undefined) {
      setPRDescription(body)
      setUserEditedDescription(true)
    }
    if (branch !== undefined) {
      setBranchName(branch)
      setUserEditedBranch(true)
    }
    if (message !== undefined) {
      setCommitMessage(message)
      setUserEditedCommitMessage(true)
    }
    if (newLabels !== undefined) setSelectedLabels(newLabels)
    return {
      title: newTitle ?? prTitle,
      body: body ?? prDescription,
      branch: branch ?? branchName,
      message: message ?? (commitMessage || defaultCommitMessage),
      labels: newLabels ?? selectedLabels,
    }
  }
  const agentCreate = (fields: ReturnType<typeof agentSetFields>) => {
    if (!activeWorkTree) return
    void createPullRequest({
      owner: activeWorkTree.gitInfo.repoOwner,
      repo: activeWorkTree.gitInfo.repoName,
      baseBranch: activeWorkTree.gitInfo.ref,
      headBranch: fields.branch.trim(),
      title: fields.title.trim(),
      body: fields.body,
      commitMessage: fields.message.trim() || defaultCommitMessage,
      labels: fields.labels,
      worktreePath: activeWorkTree.localPath,
    })
  }
  const prFieldParams = {
    title: { type: "string" as const, description: "Pull request title" },
    description: { type: "string" as const, description: "Pull request description (Markdown)" },
    branch: { type: "string" as const, description: "Branch to push the changes to" },
    commit_message: { type: "string" as const, description: "Commit message" },
    labels: { type: "string[]" as const, description: "Labels to add" },
  }
  useAgentBlock(id, {
    type: __registryType,
    title: resolvedTitle,
    status: () =>
      effectiveStatus === "success"
        ? "success"
        : effectiveStatus === "creating" || effectiveStatus === "pushing"
          ? "running"
          : effectiveStatus === "fail"
            ? "fail"
            : "pending",
    blockedBy: agentBlockedBy,
    detail: (logOffset, logLimit) => {
      const page = logs.slice(logOffset, logOffset + logLimit).map((entry) => entry.line)
      return {
        logs: page,
        logOffset,
        logTotal: logs.length,
        nextLogOffset: Math.min(logOffset, logs.length) + page.length,
        outputs: outputValues ? maskOutputs(outputValues) : {},
        ...(errorMessage || pushError ? { error: errorMessage ?? pushError ?? undefined } : {}),
        state: {
          ...agentFields,
          baseBranch: activeWorkTree?.gitInfo.ref,
          repository: activeWorkTree?.gitInfo.repoUrl,
          url: prResult?.prUrl,
          number: prResult?.prNumber,
          alreadyOpen: prResult?.alreadyOpen,
          branchConflict: conflictBranchName ?? undefined,
          changedFiles: changeSummary ?? undefined,
        },
      }
    },
    actions: () => {
      const blocked = agentBlockedBy()
      const busy = effectiveStatus === "creating" || effectiveStatus === "pushing"
      const created = prResult !== null && prResult !== undefined
      return [
        {
          name: "set_fields",
          description:
            "Fill in the pull request form: title, description, branch, commit message, labels.",
          params: prFieldParams,
          changes: false,
          ...(created
            ? { unavailable: "Already created. Use create_another to start a new one." }
            : {}),
        },
        {
          name: "create",
          description:
            "Commit the changes in the repository to a new branch, push it, and open the pull request, as the block's Create button does. Takes the form's fields, with any given here.",
          params: prFieldParams,
          changes: true,
          ...(created
            ? { unavailable: "Already created. Use push to add new changes, or create_another." }
            : busy
              ? { unavailable: "Busy." }
              : blocked.length > 0
                ? { unavailable: blocked.join("; ") }
                : {}),
        },
        {
          name: "push",
          description:
            "Commit and push new changes to the pull request's branch, as the block's Push does.",
          changes: true,
          ...(created && !busy ? {} : { unavailable: "No pull request to push to." }),
        },
        {
          name: "delete_branch_and_retry",
          description:
            "Delete the local branch that is in the way, then create again, as the block's button does.",
          changes: true,
          ...(conflictBranchName ? {} : { unavailable: "No branch is in the way." }),
        },
        {
          name: "create_another",
          description: "Start a new pull request from a blank form.",
          changes: false,
          ...(created ? {} : { unavailable: "No pull request yet." }),
        },
        {
          name: "cancel",
          description: "Stop creating the pull request.",
          changes: false,
          ...(busy ? {} : { unavailable: "Nothing is running." }),
        },
      ]
    },
    run: () => {
      const blocked = agentBlockedBy()
      if (blocked.length > 0) return { started: false, reason: blocked.join("; ") }
      if (prResult) return { started: false, reason: "Already created." }
      agentCreate(agentSetFields({}))
      return { started: true }
    },
    cancel: () => {
      cancel()
      return true
    },
    act: (action, params) => {
      switch (action) {
        case "set_fields":
          agentSetFields(params)
          return { ok: true }
        case "create":
          agentCreate(agentSetFields(params))
          return { ok: true, note: "Creating; wait_for_block, then get_block's state.url." }
        case "push":
          handlePush()
          return { ok: true }
        case "delete_branch_and_retry":
          void handleDeleteBranch()
          return { ok: true }
        case "create_another":
          handleCreateAnother()
          return { ok: true }
        case "cancel":
          cancel()
          return { ok: true }
        default:
          return { ok: false, reason: `Unknown action "${action}"` }
      }
    },
  })

  const configError: AppError | null =
    validationError ??
    clone.error ??
    (allowPullRequestMerge && effectiveProvider !== "github"
      ? {
          message: `The <${__registryType}> block's allowPullRequestMerge works with GitHub only.`,
          details: `Remove allowPullRequestMerge, and merge the ${cfg.noun.lower} on ${cfg.label}.`,
        }
      : null) ??
    mergeConditionsError(__registryType, allowPullRequestMerge, allowPullRequestMergeConditions)

  // Early return for configuration errors (e.g. missing id prop)
  // Kept on the page in the block's place, so the clones above it can still be found.
  if (configError) {
    return (
      <div ref={blockRef}>
        <ErrorDisplay error={configError} />
      </div>
    )
  }

  if (isDuplicate || isNormalizedCollision) {
    return (
      <DuplicateIdError
        id={id}
        isNormalizedCollision={isNormalizedCollision}
        collidingId={collidingId}
        componentName={__registryType}
        showUniquenessHint
        className="runbook-block"
      />
    )
  }

  const done = effectiveStatus === "success"
  return (
    <AutoCollapse enabled={autoCollapse} done={done}>
      <div
        ref={blockRef}
        data-fold="path"
        data-testid={id}
        className={`runbook-block relative rounded-sm border ${statusClasses} mb-5 p-4`}
      >
        <ProgressStep done={done} />

        {/* ID label */}
        <div data-fold="keep" className="absolute top-3 right-3 z-20 flex items-center gap-1">
          <BlockIdLabel id={id} size="large" />
          <CollapseButton />
        </div>

        {/* Main container with left icon column */}
        <div data-fold="path" className="flex @container">
          <div
            data-fold="keep"
            className="border-r border-border pr-2 mr-4 flex flex-col items-center"
          >
            <IconComponent
              className={`size-6 ${iconClasses} ${isSpinning ? "animate-spin" : ""}`}
            />
          </div>

          <div data-fold="path" className="flex-1 min-w-0 space-y-2">
            {/* Title and description */}
            <div
              data-fold="title"
              className="flex items-center gap-1 text-md font-bold text-foreground"
            >
              <cfg.Logo className="size-6 text-foreground" />
              <InlineMarkdown>{resolvedDisplayTitle}</InlineMarkdown>
            </div>
            <div className="text-md text-muted-foreground mb-3">
              <InlineMarkdown>{resolvedDisplayDescription}</InlineMarkdown>
            </div>

            {/* Wrong-auth-block error (blocking, both providers) */}
            {wrongProvider && authDerivedProvider && (
              <WrongProviderError cfg={cfg} authDerivedProvider={authDerivedProvider} />
            )}

            {/* Dependency warnings */}
            {!wrongProvider && !authMet && authId !== undefined && (
              <div className="mb-4 p-3 bg-warning-muted border border-warning/30 rounded-md flex items-start gap-2">
                <AlertTriangle className="size-4 text-warning mt-0.5 shrink-0" />
                <div>
                  <p className="text-sm font-medium text-warning-foreground m-0">
                    Waiting for {cfg.label} authentication
                  </p>
                  <p className="text-xs text-warning-foreground m-0 mt-0.5">
                    Complete the <BlockLink blockId={authId} /> {cfg.label} authentication block
                    above.
                  </p>
                </div>
              </div>
            )}

            {!wrongProvider && !activeWorkTree && authMet && (
              <div className="mb-4 p-3 bg-warning-muted border border-warning/30 rounded-md flex items-start gap-2">
                <AlertTriangle className="size-4 text-warning mt-0.5 shrink-0" />
                <div>
                  <p className="text-sm font-medium text-warning-foreground m-0">
                    Waiting for the clone
                  </p>
                  <p className="text-xs text-warning-foreground m-0 mt-0.5">
                    Clone the repository in the{" "}
                    {clone.cloneId ? <BlockLink blockId={clone.cloneId} /> : "GitClone"} block
                    above.
                  </p>
                </div>
              </div>
            )}

            {/* Template dependency warnings (blocking only) */}
            {!hasAllBlockingDependencies && (
              <div className="mb-4">
                <UnmetDependenciesWarning
                  blockType={cfg.noun.lower}
                  unmetInputDeps={unmetInputDeps}
                  unmetOutputDeps={unmetOutputDeps}
                />
              </div>
            )}

            {/* Error message */}
            {errorMessage && effectiveStatus === "fail" && (
              <div className="p-3 bg-destructive-muted border border-destructive/30 rounded-md flex items-start gap-2">
                <XCircle className="size-4 text-destructive mt-0.5 shrink-0" />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-destructive m-0">
                    {cfg.noun.singular} creation failed
                  </p>
                  <p className="text-xs text-destructive m-0 mt-0.5 font-mono">{errorMessage}</p>
                  {errorCode === "branch_exists" && conflictBranchName && (
                    <button
                      type="button"
                      onClick={handleDeleteBranch}
                      disabled={deletingBranch}
                      className="mt-2 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-destructive bg-destructive-muted hover:bg-destructive-muted/80 border border-destructive/30 rounded-md cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      <Trash2 className="size-3" />
                      {deletingBranch
                        ? "Deleting..."
                        : `Delete branch "${conflictBranchName}" and retry`}
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Success state */}
            {(effectiveStatus === "success" || effectiveStatus === "pushing") && prResult ? (
              <PRResultDisplay
                noun={cfg.noun}
                refSymbol={cfg.refSymbol}
                result={prResult}
                status={effectiveStatus}
                pushError={pushError}
                changeSummary={changeSummary}
                changes={cloneChanges}
                {...(prRef ? { merge: prMerge } : {})}
                {...(mergeBlockedBy ? { mergeBlockedBy } : {})}
                changedFilesExpanded={changedFilesExpanded}
                onPush={handlePush}
                onCreateAnother={handleCreateAnother}
              />
            ) : (
              /* Form state */
              <PRForm
                noun={cfg.noun}
                providerLabel={cfg.label}
                prTitle={prTitle}
                setPRTitle={(v) => {
                  setPRTitle(v)
                  setUserEditedTitle(true)
                  recordEdit({ title: v })
                }}
                prDescription={prDescription}
                setPRDescription={(v) => {
                  setPRDescription(v)
                  setUserEditedDescription(true)
                  recordEdit({ description: v })
                }}
                branchName={branchName}
                setBranchName={(v) => {
                  setBranchName(v)
                  setUserEditedBranch(true)
                  recordEdit({ branchName: v })
                }}
                commitMessage={commitMessage}
                setCommitMessage={(v) => {
                  setCommitMessage(v)
                  setUserEditedCommitMessage(true)
                  recordEdit({ commitMessage: v })
                }}
                defaultCommitMessage={defaultCommitMessage}
                selectedLabels={selectedLabels}
                setSelectedLabels={(next) => {
                  setSelectedLabels(next)
                  recordEdit({ labels: next })
                }}
                availableLabels={labels}
                labelsLoading={labelsLoading}
                status={effectiveStatus}
                disabled={isFormDisabled}
                changeSummary={changeSummary}
                changes={cloneChanges}
                changedFilesExpanded={changedFilesExpanded}
                commitsAhead={commitsAhead.count}
                refreshCommitsAhead={commitsAhead.refresh}
                onSubmit={handleCreatePR}
                onCancel={cancel}
              />
            )}
          </div>
        </div>

        {/* View Logs */}
        {logs.length > 0 && (
          <div className="mt-4 space-y-2">
            <ViewLogs
              logs={logs}
              status={
                isSpinning
                  ? "running"
                  : effectiveStatus === "success"
                    ? "success"
                    : effectiveStatus === "fail"
                      ? "fail"
                      : "pending"
              }
              autoOpen={isSpinning}
              blockId={id}
            />
          </div>
        )}

        {/* View Outputs */}
        {outputValues && (
          <div className="mt-2">
            <ViewOutputs outputs={outputValues} autoOpen={effectiveStatus === "success"} />
          </div>
        )}
      </div>
    </AutoCollapse>
  )
}

/**
 * GitPullRequest entry point. Branches on instruction mode before any PR/MR
 * hooks run: in instruction mode it renders a copyable `gh pr create` /
 * `glab mr create` command (no push, no PR/MR); otherwise the interactive UI.
 * Branching here keeps `useGitPullRequest` IPC out of the instruction path.
 */
function GitPullRequest(props: GitPullRequestInternalProps) {
  const { enabled: instructionMode } = useInstructionMode()
  if (instructionMode) {
    return <GitPullRequestInstruction {...props} />
  }
  return <GitPullRequestInteractive {...props} />
}

GitPullRequest.displayName = "GitPullRequest"

export { GitPullRequest }
export default GitPullRequest
