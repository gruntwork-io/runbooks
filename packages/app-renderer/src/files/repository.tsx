import type { EngineClient, Repository, SessionId } from "@runbooks/core/protocol"
import { changedKey } from "./allFiles.ts"
import { AllFilesTab } from "./allFilesTab.tsx"
import { ChangedFiles } from "./changedFiles.tsx"
import { CheckoutLine, RepositoryChoice } from "./checkout.tsx"
import { FolderPath } from "./copy.tsx"
import { PendingTab, useKeptCountWithin, useKeptWithin, usePendingSummary } from "./pending.tsx"
import { heldTitle } from "./pendingText.ts"
import type { ChangesRead, InfoRead, RepositoriesRead } from "./repositories.ts"

export type Tab = "all" | "changed" | "pending"

export type Shown = NonNullable<Extract<RepositoriesRead, { readonly _tag: "Read" }>["shown"]>

export function Counted({
  label,
  count,
  tone,
  title,
}: {
  readonly label: string
  readonly count: number
  readonly tone?: "held" | undefined
  readonly title?: string | undefined
}) {
  return (
    <>
      {label}
      {count > 0 ? (
        <>
          {" "}
          <span className="files-badge" data-tone={tone} title={title}>
            {count}
          </span>
        </>
      ) : null}
    </>
  )
}

export function PendingLabel() {
  const summary = usePendingSummary()
  const title = heldTitle(summary)
  return (
    <Counted
      label="Pending"
      count={summary.count}
      tone={title === undefined ? undefined : "held"}
      title={title}
    />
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
  roots,
}: {
  readonly engine: EngineClient
  readonly session: SessionId
  readonly repositories: ReadonlyArray<Repository>
  readonly infos: ReadonlyMap<string, InfoRead>
  readonly shown: Shown
  readonly tab: Tab
  readonly onTab: (tab: Tab) => void
  readonly onChoose: (block: Repository["block"]) => void
  readonly roots: ReadonlyArray<string>
}) {
  const { repository, changes } = shown
  const kept = useKeptWithin(repository.folder)
  const keptCount = useKeptCountWithin(repository.folder)
  return (
    <section className="files-repository files-with-tree" data-testid="filetree-repository">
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
        <button type="button" aria-pressed={tab === "pending"} onClick={() => onTab("pending")}>
          <PendingLabel />
        </button>
      </div>
      {tab === "pending" ? (
        <PendingTab roots={roots} />
      ) : tab === "all" ? (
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
        <ChangedFiles
          key={repository.folder}
          changes={changes.changes}
          kept={kept}
          keptCount={keptCount}
        />
      )}
    </section>
  )
}
