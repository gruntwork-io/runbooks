import { useState } from "react"
import { CheckCircle, ExternalLink, Loader2, XCircle, CircleHelp } from "lucide-react"
import { Button } from "@/components/ui/button"
import { CollapsibleToggle } from "./CollapsibleToggle"
import { ChangedFiles } from "./ChangedFiles"
import { MergeControl } from "./MergeControl"
import type { PrMerge } from "../hooks/usePrMerge"
import type { GitFileChangesContextType } from "@/contexts/WorkspaceGitDataContext.types"
import type { PRProviderConfig } from "../providers"
import type { PRResult, PRBlockStatus, ChangeSummary } from "../types"

interface PRResultDisplayProps {
  /** The change-request noun (Pull Request / Merge Request) for all copy. */
  noun: PRProviderConfig["noun"]
  /** Display ref symbol: GitHub `#`, GitLab `!`. */
  refSymbol: PRProviderConfig["refSymbol"]
  result: PRResult
  status: PRBlockStatus
  pushError: string | null
  changeSummary: ChangeSummary | null
  /** The clone's uncommitted changes. */
  changes: GitFileChangesContextType
  /** Whether the list of changed files starts open. */
  changedFilesExpanded: boolean
  /** The Merge button's state, when the block has `allowPullRequestMerge`. */
  merge?: PrMerge
  /** Why one of the block's merge conditions keeps Merge disabled. */
  mergeBlockedBy?: string
  onPush: () => void
  onCreateAnother: () => void
}

export function PRResultDisplay({
  noun,
  refSymbol,
  result,
  status,
  pushError,
  changeSummary,
  changes,
  changedFilesExpanded,
  merge,
  mergeBlockedBy,
  onPush,
  onCreateAnother,
}: PRResultDisplayProps) {
  const isPushing = status === "pushing"
  // A merged branch takes no more pushes.
  const merged = merge?.state?.state === "merged"
  const [whatFilesExpanded, setWhatFilesExpanded] = useState(changedFilesExpanded)

  return (
    <div className="space-y-3">
      {/* Success panel */}
      <div className="bg-success-muted border border-success/30 rounded-md p-4 space-y-2">
        <div className="flex items-center gap-2 text-success font-medium">
          <CheckCircle className="size-5 text-success" />
          {noun.abbrev} {refSymbol}
          {result.prNumber} {result.alreadyOpen ? "updated" : "opened successfully"}
        </div>
        {result.alreadyOpen && (
          <p className="text-sm text-success m-0">
            A {noun.lower} from this branch was already open, so the commits were pushed to it
            instead of opening a new one. Its title, description and labels were left as they are.
          </p>
        )}

        <div className="space-y-1">
          <a
            href={result.prUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 text-sm text-primary hover:text-primary/80 hover:underline"
          >
            {/* One long word: let it break so a deep URL wraps inside the panel. */}
            <span className="break-all">{result.prUrl}</span>
            <ExternalLink className="size-3.5 shrink-0" />
          </a>
          <div className="text-xs text-success">
            Branch:{" "}
            <code className="bg-success-muted px-1 py-0.5 rounded font-mono">
              {result.branchName}
            </code>
          </div>
        </div>
        {merge ? (
          <div className="pt-2">
            <MergeControl
              merge={merge}
              {...(mergeBlockedBy ? { blockedBy: mergeBlockedBy } : {})}
            />
          </div>
        ) : (
          // Merge is off for this pull request, such as one the clone no longer holds: say why.
          mergeBlockedBy && <p className="pt-2 text-xs text-muted-foreground">{mergeBlockedBy}</p>
        )}
      </div>

      {/* Push error */}
      {pushError && (
        <div className="p-3 bg-destructive-muted border border-destructive/30 rounded-md flex items-start gap-2">
          <XCircle className="size-4 text-destructive mt-0.5 shrink-0" />
          <div className="min-w-0">
            <p className="text-sm font-medium text-destructive m-0">Push failed</p>
            <p className="text-xs text-destructive m-0 mt-0.5 font-mono">{pushError}</p>
          </div>
        </div>
      )}

      {/* Git Push button + "create another" link */}
      <div className="flex items-center gap-3">
        <Button size="sm" variant="outline" onClick={onPush} disabled={isPushing || merged}>
          {isPushing ? (
            <>
              <Loader2 className="size-4 mr-1 animate-spin" />
              Pushing...
            </>
          ) : (
            "Git Push"
          )}
        </Button>
        <button
          type="button"
          onClick={onCreateAnother}
          disabled={isPushing}
          className="text-xs text-muted-foreground hover:text-foreground underline underline-offset-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
        >
          or create another {noun.abbrev}
        </button>
      </div>

      {/* What will Git Push commit? (collapsible) */}
      {!merged && (
        <CollapsibleToggle
          expanded={whatFilesExpanded}
          onToggle={() => setWhatFilesExpanded(!whatFilesExpanded)}
          label="What will Git Push commit?"
          icon={<CircleHelp className="size-3.5" />}
        >
          <div className="mt-1.5 ml-5 text-xs text-muted-foreground leading-relaxed">
            {changeSummary && changeSummary.fileCount > 0 ? (
              <>
                <p className="m-0">
                  Git Push will commit and push{" "}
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
                  )}{" "}
                  to the{" "}
                  <code className="bg-muted px-1 py-0.5 rounded font-mono">
                    {result.branchName}
                  </code>{" "}
                  branch:
                </p>
                <ChangedFiles changes={changes} />
              </>
            ) : (
              <p className="m-0">
                No new file changes detected. If you make additional changes to the cloned
                repository, use Git Push to add them to the existing {noun.lower} on the{" "}
                <code className="bg-muted px-1 py-0.5 rounded font-mono">{result.branchName}</code>{" "}
                branch.
              </p>
            )}
          </div>
        </CollapsibleToggle>
      )}
    </div>
  )
}
