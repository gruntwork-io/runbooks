/**
 * The Files panel's Repository context, as today's
 * (web/src/components/artifacts/workspace/Workspace.tsx): the repository
 * the panel shows, what it has checked out, or with two or more, the
 * dropdown of them (checkout.tsx), its folder, which a button copies, and
 * its tabs: All files, the repository as it is on disk, and Changed
 * files, with their count, what changed since the commit.
 */
import type { EngineClient, Repository, SessionId } from "@runbooks/core/protocol"
import { changedKey } from "./allFiles.ts"
import { AllFilesTab } from "./allFilesTab.tsx"
import { ChangedFiles } from "./changedFiles.tsx"
import { CheckoutLine, RepositoryChoice } from "./checkout.tsx"
import { FolderPath } from "./copy.tsx"
import type { ChangesRead, InfoRead, RepositoriesRead } from "./repositories.ts"

/** A repository's tab: All files, or Changed files. */
export type Tab = "all" | "changed"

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

export function RepositoryView({
  engine,
  session,
  repositories,
  infos,
  shown,
  tab,
  onTab,
  onChoose,
}: {
  readonly engine: EngineClient
  readonly session: SessionId
  /** The session's repositories, and what each has checked out. */
  readonly repositories: ReadonlyArray<Repository>
  readonly infos: ReadonlyMap<string, InfoRead>
  readonly shown: Shown
  readonly tab: Tab
  readonly onTab: (tab: Tab) => void
  /** Shows another of the session's repositories. */
  readonly onChoose: (block: Repository["block"]) => void
}) {
  const { repository, changes } = shown
  return (
    <section className="files-repository" data-testid="filetree-repository">
      {repositories.length > 1 ? (
        <RepositoryChoice
          repositories={repositories}
          infos={infos}
          shown={repository}
          onChoose={onChoose}
        />
      ) : (
        <CheckoutLine folder={repository.folder} info={infos.get(repository.block)} />
      )}
      <FolderPath folder={repository.folder} />
      <div className="files-tabs" role="group" aria-label="Repository files">
        <button type="button" aria-pressed={tab === "all"} onClick={() => onTab("all")}>
          All files
        </button>
        <button type="button" aria-pressed={tab === "changed"} onClick={() => onTab("changed")}>
          <Counted label="Changed files" count={changedCount(changes)} />
        </button>
      </div>
      {tab === "all" ? (
        // Keyed by the repository: another one's tab starts as it would.
        <AllFilesTab
          key={`${repository.block}:${repository.folder}`}
          engine={engine}
          session={session}
          repository={repository}
          changed={changes._tag === "Read" ? changedKey(changes.changes) : changes._tag}
        />
      ) : changes._tag === "Reading" ? (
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
