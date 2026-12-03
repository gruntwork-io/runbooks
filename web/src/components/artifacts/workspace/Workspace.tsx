/**
 * @fileoverview Workspace Component
 *
 * Main container for the files workspace with two-tier navigation:
 *
 * Top tier (context): Switches between "Repository" and "Generated files"
 *   - Only shown when both a worktree and generated files exist
 *
 * Second tier (sub-tabs): "All files" and "Changed files" within Repository context
 *   - Shown when a git worktree is registered
 *
 * When nothing is available, shows an empty state message.
 * When only one source exists, the context bar is hidden.
 */

import { useState, useMemo, useEffect, useRef } from "react"
import { ChevronLeft, FolderOpen } from "lucide-react"
import { cn } from "@/lib/utils"
import { ContextSwitcher } from "./ContextSwitcher"
import { RepositoryTabs } from "./RepositoryTabs"
import { RepositoryMetadataBar } from "./RepositoryMetadataBar"
import { GeneratedFilesMetadataBar } from "./GeneratedFilesMetadataBar"
import { RepositoryFileBrowser } from "./RepositoryFileBrowser"
import { ChangedFilesView } from "./ChangedFilesView"
import { CodeFileCollection } from "../code/CodeFileCollection"
import { useGitWorkTree } from "@/contexts/useGitWorkTree"
import { useWorkspaceReveal } from "@/contexts/WorkspaceRevealContext"
import { useBlockWrites, type BlockWrite } from "@/contexts/BlockWritesContext"
import { useGitFileTree } from "@/hooks/useGitFileTree"
import { useGitFileChanges } from "@/hooks/useGitFileChanges"
import type { FileTreeNode } from "../code/FileTree"
import type { WorkspaceTab, WorkspaceContext } from "@/types/workspace"
import { ChangeProportionBar } from "./ChangeProportionBar"
import type {
  GeneratedFilesReviewContextType,
  TruncationInfo,
} from "@/contexts/GeneratedFilesContext.types"

interface WorkspaceProps {
  /** Generated files tree (from GeneratedFilesContext) */
  generatedFiles: FileTreeNode[]
  /** Truncation metadata from the backend (when file tree exceeds limits) */
  truncationInfo?: TruncationInfo | null | undefined
  /** Which generated files changed since the user reviewed them (from GeneratedFilesContext) */
  review?: GeneratedFilesReviewContextType | undefined
  /** Additional CSS classes */
  className?: string | undefined
  /** Callback to hide the workspace */
  onHide?: (() => void) | undefined
  /** Whether to hide content (for animations) */
  hideContent?: boolean | undefined
  /** Absolute path to generated files output */
  absoluteOutputPath?: string | undefined
  /** Relative path to generated files output */
  relativeOutputPath?: string | undefined
}

export const Workspace = ({
  generatedFiles,
  truncationInfo,
  review,
  className = "",
  onHide,
  hideContent = false,
  absoluteOutputPath,
  relativeOutputPath,
}: WorkspaceProps) => {
  const [activeContext, setActiveContext] = useState<WorkspaceContext>("generated")
  const [activeTab, setActiveTab] = useState<WorkspaceTab>("all")
  const hasAutoSwitched = useRef(false)
  const prevTotalChanges = useRef(0)

  // Git worktree data
  const { workTrees, activeWorkTree, activeWorkTreeId, setActiveWorkTree } = useGitWorkTree()
  const {
    tree: workspaceTree,
    isLoading: treeLoading,
    error: treeError,
    refetch: refetchTree,
    fetchSubtree,
  } = useGitFileTree()
  const {
    changes,
    totalChanges,
    tooManyChanges,
    isLoading: changesLoading,
    fetchFileDiff,
  } = useGitFileChanges()

  // Determine what's available
  const hasGeneratedFiles = generatedFiles.length > 0
  const hasWorkTree = workTrees.length > 0
  const hasNothing = !hasGeneratedFiles && !hasWorkTree
  const hasBothContexts = hasGeneratedFiles && hasWorkTree

  // Calculate generated file count
  const generatedFileCount = useMemo(() => countFiles(generatedFiles), [generatedFiles])

  // Auto-switch to repository context when first worktree is registered
  useEffect(() => {
    if (hasWorkTree && !hasAutoSwitched.current) {
      hasAutoSwitched.current = true
      setActiveContext("repository")
      setActiveTab("all")
    }
  }, [hasWorkTree])

  // Auto-switch to Changed files tab when changes first appear.
  // (WorkspaceGitDataProvider refreshes the file tree when the count changes.)
  useEffect(() => {
    if (prevTotalChanges.current === 0 && totalChanges > 0 && hasWorkTree) {
      setActiveContext("repository")
      setActiveTab("changed")
    }
    prevTotalChanges.current = totalChanges
  }, [totalChanges, hasWorkTree])

  // The blocks that wrote files still changed in this clone, and the one the
  // Changed files tab shows the files of, when the user picked one.
  const { writes } = useBlockWrites()
  const writers = useMemo(() => {
    const changed = new Set(changes.map((c) => c.path))
    return writes.filter(
      (w) => w.worktreePath === activeWorkTree?.localPath && w.paths.some((p) => changed.has(p)),
    )
  }, [writes, changes, activeWorkTree?.localPath])
  const [writtenBy, setWrittenBy] = useState<string | null>(null)
  const writer = writers.find((w) => w.blockId === writtenBy)
  // When the chosen block's files stop differing, the tab goes back to every
  // file for good. A block that just moved its folder has a new record and
  // drops out only until the changes refresh, so it keeps the choice.
  const record = writes.find((w) => w.blockId === writtenBy)
  const [shownRecord, setShownRecord] = useState<BlockWrite | undefined>(undefined)
  if (writer && shownRecord !== record) setShownRecord(record)
  if (writtenBy !== null && !writer && record !== undefined && record === shownRecord) {
    setWrittenBy(null)
    setShownRecord(undefined)
  }
  const shownChanges = useMemo(
    () => (writer ? changes.filter((c) => writer.paths.includes(c.path)) : changes),
    [changes, writer],
  )

  // A block that shows its files brings up their clone's changed files.
  const { reveal, shown: revealShown, markShown } = useWorkspaceReveal()
  const revealed = reveal && workTrees.find((wt) => wt.localPath === reveal.worktreePath)
  const [prevRevealId, setPrevRevealId] = useState(reveal?.id)
  if (reveal?.id !== prevRevealId) {
    setPrevRevealId(reveal?.id)
    if (revealed) {
      setActiveContext("repository")
      setActiveTab("changed")
      // Another block's files are left out, so show every block's.
      if (writtenBy !== null && writtenBy !== reveal?.blockId) setWrittenBy(null)
    }
  }
  useEffect(() => {
    if (revealed && revealed.id !== activeWorkTreeId) setActiveWorkTree(revealed.id)
    // Switches once for each request, so the user can switch away again.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal?.id])

  // Ensure active context is valid. Adjusted during render; each branch's
  // update makes its own condition false, so this settles in one pass.
  if (activeContext === "repository" && !hasWorkTree && hasGeneratedFiles) {
    setActiveContext("generated")
  } else if (activeContext === "generated" && !hasGeneratedFiles && hasWorkTree) {
    setActiveContext("repository")
    setActiveTab("all")
  }

  // Determine the effective view: what's actually showing
  const isRepositoryView = activeContext === "repository" || (!hasBothContexts && hasWorkTree)
  const isGeneratedView = activeContext === "generated" || (!hasBothContexts && hasGeneratedFiles)

  // Tab counts for badges
  const tabCounts = useMemo(
    () => ({
      changed: totalChanges,
    }),
    [totalChanges],
  )

  // Change stats for the metadata bar
  const changeStats = useMemo(() => {
    const added = shownChanges.filter((c) => c.changeType === "added").length
    const modified = shownChanges.filter((c) => c.changeType === "modified").length
    const deleted = shownChanges.filter((c) => c.changeType === "deleted").length
    const totalAdditions = shownChanges.reduce((sum, c) => sum + c.additions, 0)
    const totalDeletions = shownChanges.reduce((sum, c) => sum + c.deletions, 0)
    return { added, modified, deleted, totalAdditions, totalDeletions, total: shownChanges.length }
  }, [shownChanges])

  // Git info for metadata bar
  const gitInfo = activeWorkTree?.gitInfo ?? null

  // Empty state: nothing to show
  if (hasNothing) {
    return (
      <div className={cn("w-full h-full flex flex-col", className)}>
        <div className="flex items-center justify-between py-2 px-3">
          <h2 className="text-lg font-semibold text-foreground">Files</h2>
          {onHide && (
            <button
              onClick={onHide}
              className="hidden lg:block p-2 border border-border rounded-lg hover:bg-accent transition-all duration-200 cursor-pointer"
              title="Hide files workspace"
            >
              <ChevronLeft className="w-4 h-4 text-muted-foreground" />
            </button>
          )}
        </div>
        <div className="flex-1 flex items-center justify-center">
          <div className="text-center px-8">
            <FolderOpen className="w-16 h-16 mx-auto mb-3 text-muted-foreground" />
            <p className="text-sm text-muted-foreground">
              Files generated by blocks and cloned repositories will appear here.
            </p>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className={cn("w-full h-full flex flex-col", className)}>
      {/* Header with title and hide button */}
      <div className="flex items-center justify-between py-2 px-3">
        <h2 className="text-lg font-semibold text-foreground">Files</h2>

        {onHide && (
          <button
            onClick={onHide}
            className="hidden lg:block p-2 border border-border rounded-lg hover:bg-accent transition-all duration-200 cursor-pointer"
            title="Hide files workspace"
          >
            <ChevronLeft className="w-4 h-4 text-muted-foreground" />
          </button>
        )}
      </div>

      {/* Top-level context bar - only when both repository and generated files exist */}
      {hasBothContexts && (
        <ContextSwitcher
          activeContext={activeContext}
          onContextChange={setActiveContext}
          generatedCount={generatedFileCount}
          generatedHasChanges={(review?.changes.size ?? 0) > 0}
          className="px-3"
        />
      )}

      {/* Repository context */}
      {isRepositoryView && (
        <>
          <RepositoryMetadataBar
            gitInfo={gitInfo}
            localPath={activeWorkTree?.localPath}
            workTrees={workTrees}
            activeWorkTreeId={activeWorkTreeId}
            onWorktreeSelect={setActiveWorkTree}
            className="px-3"
          />

          {/* Sub-tabs: All files / Changed files — flush against the content border */}
          <div className="flex items-end px-3 border-b border-border">
            <RepositoryTabs
              activeTab={activeTab}
              onTabChange={setActiveTab}
              tabCounts={tabCounts}
              className="mb-[-1px]"
            />
          </div>

          {/* Change stats (shown under Changed files tab) */}
          {activeTab === "changed" && changeStats.total > 0 && (
            <div className="flex items-center gap-3 px-3 py-1.5 bg-muted border-b border-border text-sm">
              <span className="text-muted-foreground">
                <span className="font-medium">{changeStats.total}</span> changed{" "}
                {changeStats.total === 1 ? "file" : "files"}
              </span>
              <span className="text-muted-foreground">|</span>
              <span className="text-success font-medium">+{changeStats.totalAdditions}</span>
              <span className="text-destructive font-medium">-{changeStats.totalDeletions}</span>
              <ChangeProportionBar
                additions={changeStats.totalAdditions}
                deletions={changeStats.totalDeletions}
              />
              {writers.length > 0 && (
                <label className="ml-auto flex items-center gap-1.5 text-muted-foreground">
                  Written by
                  <select
                    value={writer?.blockId ?? ""}
                    onChange={(e) => setWrittenBy(e.target.value || null)}
                    className="max-w-72 truncate rounded border border-border bg-background px-1.5 py-0.5 text-foreground cursor-pointer"
                  >
                    <option value="">Any block</option>
                    {writers.map((w) => (
                      <option key={w.blockId} value={w.blockId}>
                        {writerName(w, writers)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          )}
        </>
      )}

      {/* Generated files context */}
      {isGeneratedView && (
        <GeneratedFilesMetadataBar
          absolutePath={absoluteOutputPath}
          relativePath={relativeOutputPath}
          fileCount={generatedFileCount}
          changedCount={review?.changes.size ?? 0}
          onDismissAll={review?.dismissAll}
          className="px-3"
        />
      )}

      {/* Content area */}
      <div className="flex-1 flex flex-col overflow-hidden">
        {isGeneratedView && (
          <div data-testid="filetree-generated" className="h-full">
            <CodeFileCollection
              data={generatedFiles}
              className="h-full"
              hideContent={hideContent}
              truncationInfo={truncationInfo}
              review={review}
            />
          </div>
        )}

        {isRepositoryView && activeTab === "all" && (
          <div data-testid="filetree-all" className="h-full">
            <RepositoryFileBrowser
              tree={workspaceTree}
              isLoading={treeLoading}
              error={treeError}
              onRetry={refetchTree}
              onLazyExpand={fetchSubtree}
              className="h-full"
            />
          </div>
        )}

        {isRepositoryView && activeTab === "changed" && (
          <div data-testid="filetree-changed" className="h-full">
            <ChangedFilesView
              changes={shownChanges}
              reveal={
                !revealShown && reveal?.worktreePath === activeWorkTree?.localPath ? reveal : null
              }
              onRevealShown={markShown}
              tooManyChanges={tooManyChanges}
              totalChanges={totalChanges}
              isLoading={changesLoading}
              onLoadDiff={fetchFileDiff}
              className="h-full"
            />
          </div>
        )}
      </div>
    </div>
  )
}

/** A block's label, with its id when another block has the same label, such as two blocks of one module. */
function writerName(write: BlockWrite, writers: readonly BlockWrite[]): string {
  const shared = writers.some((w) => w.blockId !== write.blockId && w.label === write.label)
  return shared ? `${write.label} (${write.blockId})` : write.label
}

/**
 * Count total files in a file tree
 */
function countFiles(nodes: FileTreeNode[]): number {
  let count = 0
  for (const node of nodes) {
    if (node.type === "file") {
      count++
    }
    if (node.children) {
      count += countFiles(node.children)
    }
  }
  return count
}
