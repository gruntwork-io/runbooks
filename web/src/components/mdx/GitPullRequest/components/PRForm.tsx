import { useState } from "react"
import { Loader2, CircleHelp } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { MarkdownEditor } from "./MarkdownEditor"
import { LabelSelector } from "./LabelSelector"
import { InfoTooltip } from "./InfoTooltip"
import { CollapsibleToggle } from "./CollapsibleToggle"
import { ChangedFiles } from "./ChangedFiles"
import type { GitFileChangesContextType } from "@/contexts/WorkspaceGitDataContext.types"
import type { PRProviderConfig } from "../providers"
import type { GitLabel, PRBlockStatus, ChangeSummary } from "../types"

const INPUT_CLASS =
  "w-full px-3 py-2 text-sm border border-input rounded-md bg-card focus:outline-none focus:ring-2 focus:ring-ring focus:border-ring disabled:bg-muted disabled:text-muted-foreground placeholder:text-muted-foreground"

interface PRFormProps {
  /** The change-request noun (Pull Request / Merge Request) for all copy. */
  noun: PRProviderConfig["noun"]
  /** Provider display name (GitHub / GitLab) for repository-scoped copy. */
  providerLabel: string
  prTitle: string
  setPRTitle: (v: string) => void
  prDescription: string
  setPRDescription: (v: string) => void
  branchName: string
  setBranchName: (v: string) => void
  commitMessage: string
  setCommitMessage: (v: string) => void
  defaultCommitMessage: string
  selectedLabels: string[]
  setSelectedLabels: (labels: string[]) => void
  availableLabels: GitLabel[]
  labelsLoading: boolean
  changeSummary: ChangeSummary | null
  /** The clone's changes, which the pull request commits. */
  changes: GitFileChangesContextType
  /** Whether the list of changed files starts open. */
  changedFilesExpanded: boolean
  /** Commits the branch already has that the base branch lacks; null when unknown. */
  commitsAhead: number | null
  /** Re-query commitsAhead, resolving with the fresh count. */
  refreshCommitsAhead: () => Promise<number | null>
  status: PRBlockStatus
  disabled: boolean
  onSubmit: () => void
  onCancel: () => void
}

export function PRForm({
  noun,
  providerLabel,
  prTitle,
  setPRTitle,
  prDescription,
  setPRDescription,
  branchName,
  setBranchName,
  commitMessage,
  setCommitMessage,
  defaultCommitMessage,
  selectedLabels,
  setSelectedLabels,
  availableLabels,
  labelsLoading,
  changeSummary,
  changes,
  changedFilesExpanded,
  commitsAhead,
  refreshCommitsAhead,
  status,
  disabled,
  onSubmit,
  onCancel,
}: PRFormProps) {
  const [commitMessageExpanded, setCommitMessageExpanded] = useState(false)
  const [whatFilesExpanded, setWhatFilesExpanded] = useState(changedFilesExpanded)
  const [showNoChangesConfirm, setShowNoChangesConfirm] = useState(false)
  const [checkingCommits, setCheckingCommits] = useState(false)

  const isCreating = status === "creating"
  const isFormDisabled = disabled || isCreating
  const hasChanges = changeSummary !== null && changeSummary.fileCount > 0
  const commitCount = commitsAhead ?? 0

  const handleSubmitClick = async () => {
    if (hasChanges) {
      onSubmit()
      return
    }
    // The count shown may predate a commit made since, so ask again before warning.
    setCheckingCommits(true)
    const fresh = await refreshCommitsAhead()
    setCheckingCommits(false)
    if ((fresh ?? 0) > 0) {
      onSubmit()
    } else {
      setShowNoChangesConfirm(true)
    }
  }

  const commitsSentence = (
    <>
      <span className="font-medium">{commitCount}</span> {commitCount === 1 ? "commit" : "commits"}{" "}
      already on this branch that the base branch does not have
    </>
  )

  return (
    <div className="space-y-3">
      {/* Separator */}
      <div className="border-b border-border" />

      {/* Title */}
      <div>
        <label className="text-sm font-medium text-foreground mb-1 block">
          {noun.abbrev} Title <span className="text-destructive">*</span>
        </label>
        <input
          type="text"
          value={prTitle}
          onChange={(e) => setPRTitle(e.target.value)}
          placeholder={`Enter ${noun.lower} title`}
          disabled={isFormDisabled}
          className={INPUT_CLASS}
        />
      </div>

      {/* Description */}
      <div>
        <label className="text-sm font-medium text-foreground mb-1 block">
          {noun.abbrev} Description
        </label>
        <MarkdownEditor
          value={prDescription}
          onChange={setPRDescription}
          disabled={isFormDisabled}
          placeholder="Describe the changes..."
        />
      </div>

      {/* Labels — hidden when repo has none */}
      {(labelsLoading || availableLabels.length > 0) && (
        <div>
          <label className="text-sm font-medium text-foreground mb-1 flex items-center gap-1.5">
            Labels
            <InfoTooltip>
              Labels to apply to the {noun.lower}. These must already exist in the {providerLabel}{" "}
              repository.
            </InfoTooltip>
          </label>
          <LabelSelector
            selectedLabels={selectedLabels}
            onLabelsChange={setSelectedLabels}
            availableLabels={availableLabels}
            loading={labelsLoading}
            disabled={isFormDisabled}
          />
        </div>
      )}

      {/* Customize commit (collapsible) */}
      <CollapsibleToggle
        expanded={commitMessageExpanded}
        onToggle={() => setCommitMessageExpanded(!commitMessageExpanded)}
        label="Customize commit"
        disabled={isFormDisabled}
      >
        <div className="mt-1.5 ml-2 pl-3 border-l-2 border-border space-y-3">
          {/* Branch Name */}
          <div>
            <label className="text-sm font-medium text-foreground mb-1 flex items-center gap-1.5">
              Branch name
              <InfoTooltip>
                The name of the new git branch that will be created for this {noun.lower}. Changes
                are committed to this branch and pushed to the remote before the {noun.singular} is
                opened.
              </InfoTooltip>
            </label>
            <input
              type="text"
              value={branchName}
              onChange={(e) => setBranchName(e.target.value)}
              placeholder="runbook/..."
              disabled={isFormDisabled}
              className={INPUT_CLASS}
            />
          </div>

          {/* Commit Message */}
          <div>
            <label className="text-sm font-medium text-foreground mb-1 flex items-center gap-1.5">
              Commit message
              <InfoTooltip>
                The message used for the git commit. This appears in the commit history of the{" "}
                {noun.lower}.
              </InfoTooltip>
            </label>
            <input
              type="text"
              value={commitMessage}
              onChange={(e) => setCommitMessage(e.target.value)}
              placeholder={defaultCommitMessage}
              disabled={isFormDisabled}
              className={INPUT_CLASS}
            />
          </div>
        </div>
      </CollapsibleToggle>

      {/* What files will be committed? (collapsible) */}
      <CollapsibleToggle
        expanded={whatFilesExpanded}
        onToggle={() => setWhatFilesExpanded(!whatFilesExpanded)}
        label="What files will be committed?"
        icon={<CircleHelp className="size-3.5" />}
      >
        <div className="mt-1.5 ml-5 text-xs text-muted-foreground leading-relaxed">
          {hasChanges ? (
            <>
              <p className="m-0">
                This {noun.lower} will commit{" "}
                <span className="font-medium">{changeSummary.fileCount}</span>{" "}
                {changeSummary.fileCount === 1 ? "file" : "files"}
                {(changeSummary.additions > 0 || changeSummary.deletions > 0) && (
                  <>
                    {" "}
                    (
                    {changeSummary.additions > 0 && (
                      <span className="text-success font-medium">+{changeSummary.additions}</span>
                    )}
                    {changeSummary.additions > 0 && changeSummary.deletions > 0 && ", "}
                    {changeSummary.deletions > 0 && (
                      <span className="text-destructive font-medium">
                        &minus;{changeSummary.deletions}
                      </span>
                    )}
                    )
                  </>
                )}
                . Review them before creating the {noun.lower}.
                {commitCount > 0 && <> It will also include the {commitsSentence}.</>}
              </p>
              <ChangedFiles changes={changes} />
            </>
          ) : commitCount > 0 ? (
            <p className="m-0">
              There are no uncommitted file changes. This {noun.lower} will include the{" "}
              {commitsSentence}.
            </p>
          ) : (
            <p className="m-0">
              No file changes detected yet. Run a command that modifies files in the cloned
              repository, and they show here.
            </p>
          )}
        </div>
      </CollapsibleToggle>

      {/* Action buttons */}
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          disabled={isFormDisabled || checkingCommits || !prTitle.trim() || !branchName.trim()}
          onClick={() => void handleSubmitClick()}
        >
          {isCreating ? (
            <>
              <Loader2 className="size-4 mr-1 animate-spin" />
              Creating {noun.singular}...
            </>
          ) : (
            `Create ${noun.singular}`
          )}
        </Button>
        {isCreating && (
          <Button
            variant="outline"
            size="sm"
            onClick={onCancel}
            className="text-destructive hover:text-destructive hover:bg-destructive-muted"
          >
            Cancel
          </Button>
        )}
      </div>

      {/* No file changes confirmation dialog */}
      <AlertDialog open={showNoChangesConfirm} onOpenChange={setShowNoChangesConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>No file changes detected</AlertDialogTitle>
            <AlertDialogDescription>
              There are no modified files in the workspace and no commits that the base branch does
              not have, so there may be nothing to put in the {noun.lower}. Are you sure you want to
              continue?
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={onSubmit}>Create Anyway</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
