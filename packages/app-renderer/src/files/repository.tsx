/**
 * The Files panel's Repository context, as today's
 * (web/src/components/artifacts/workspace/Workspace.tsx): the repository
 * the panel shows, its folder, which a button copies, and its tabs, each
 * with its count: Changed files, what changed since the commit.
 */
import { ChangedFiles } from "./changedFiles.tsx"
import { FolderPath } from "./copy.tsx"
import type { ChangesRead, RepositoriesRead } from "./repositories.ts"

/** The repository shown, and what the panel has of its changes. */
export type Shown = NonNullable<Extract<RepositoriesRead, { readonly _tag: "Read" }>["shown"]>

/** A tab or context button's label and count, as today's badge: no count while it is 0. */
export function Counted({ label, count }: { readonly label: string; readonly count: number }) {
  return (
    <>
      {label}
      {count > 0 ? (
        <>
          {" "}
          <span className="files-badge">{count}</span>
        </>
      ) : null}
    </>
  )
}

const changedCount = (changes: ChangesRead) => (changes._tag === "Read" ? changes.changes.total : 0)

export function RepositoryView({ shown }: { readonly shown: Shown }) {
  const { repository, changes } = shown
  return (
    <section className="files-repository" data-testid="filetree-repository">
      <FolderPath folder={repository.folder} />
      <div className="files-tabs" role="group" aria-label="Repository files">
        <button type="button" aria-pressed>
          <Counted label="Changed files" count={changedCount(changes)} />
        </button>
      </div>
      {changes._tag === "Reading" ? (
        <p className="files-note">Reading what changed in the repository.</p>
      ) : changes._tag === "Failed" ? (
        <p className="files-note" role="alert">
          {changes.message}
        </p>
      ) : (
        // Keyed by the folder: another repository's view starts as it would.
        <ChangedFiles key={repository.folder} changes={changes.changes} />
      )}
    </section>
  )
}
