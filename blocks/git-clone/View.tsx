import type { GitProvider } from "@runbooks/core/domain/git/providers"
import { CheckCircle, FolderOpen, Info } from "lucide-react"
import type { ReactNode } from "react"
import { type BlockStatus, foldedFindings } from "@runbooks/blocks-core/status"
import { parseGitRemoteUrl, gitRemoteOwnerRepo } from "@runbooks/core/domain/git/remote-url"
import { type FieldView, markedOneLine } from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import { CopyPath } from "@runbooks/ui/copy-path"
import type { Lookup } from "@runbooks/ui/lookup"
import { Destination } from "./Destination.tsx"
import { previewOf } from "./cloneFolder.ts"
import { type CloneFindings, earlierChangesSaid } from "./findings.ts"
import { RepositoryBrowser } from "./RepositoryBrowser.tsx"
import { gitCloneShape } from "./shape.ts"
import { sshRemoteForSignIn, sshSignInNote } from "./sshUrl.ts"
import { useListing } from "./useListing.ts"

export function GitCloneView({
  status,
  findings,
  oneLine,
  instructionMode,
  sessionFolder,
  act,
  lookup,
  slot,
  fields,
  locked = false,
  children,
}: {
  readonly status: BlockStatus | undefined
  readonly findings?: CloneFindings
  readonly oneLine: (text: string) => ReactNode
  readonly instructionMode: boolean
  readonly sessionFolder?: string
  readonly act: (request: {
    readonly _tag: "SetValues"
    readonly values: Readonly<Record<string, string>>
  }) => void
  readonly lookup: Lookup
  readonly slot: (
    field: string,
    content: { readonly node?: ReactNode; readonly placeholder?: string },
  ) => ReactNode
  readonly fields?: ReadonlyArray<FieldView>
  readonly locked?: boolean
  readonly children?: ReactNode
}) {
  const found = foldedFindings(status, findings)
  const source = useListing(
    lookup,
    status?._tag === "Blocked" || instructionMode ? undefined : { _tag: "Source" },
  )
  const forge =
    source._tag === "Listed" && source.value._tag === "Forge"
      ? { forge: source.value.forge, host: source.value.host }
      : undefined
  const textOf = (name: string, from: "value" | "default"): string | undefined => {
    const shown = fields?.find((each) => each.name === name)
    if (shown?.type !== "string") return undefined
    const held = from === "value" ? shown.value : undefined
    const written =
      from === "value" ? (held?._tag === "Shown" ? held.value : undefined) : shown.default
    return typeof written === "string" ? written : undefined
  }
  const set = (values: Readonly<Record<string, string>>) => act({ _tag: "SetValues", values })
  const [localPath, gitUrl] = [enteredText(fields, "localPath"), enteredText(fields, "gitUrl")]
  const destination =
    sessionFolder === undefined || localPath === undefined || gitUrl === undefined
      ? undefined
      : previewOf(localPath, gitUrl, sessionFolder)
  return (
    <>
      {children}
      {found === undefined ? null : <RunSummary found={found} oneLine={oneLine} />}
      {destination === undefined
        ? null
        : slot("localPath", { node: <Destination preview={destination} oneLine={oneLine} /> })}
      {forge === undefined
        ? null
        : slot("gitUrl", {
            placeholder: placeholderOf(forge.forge, forge.host),
            node: (
              <>
                <SshUrlNote
                  forge={forge.forge}
                  host={forge.host}
                  url={textOf("gitUrl", "value") ?? ""}
                  locked={locked}
                  onUseHttps={(url) => set({ gitUrl: url })}
                />
                <RepositoryBrowser
                  key={`${forge.forge} ${forge.host}`}
                  forge={forge.forge}
                  lookup={lookup}
                  locked={locked}
                  seed={seedOf(textOf("gitUrl", "default"), forge.host)}
                  named={seedOf(gitUrl, forge.host)}
                  enteredRef={enteredText(fields, "ref")}
                  onRepository={(url) => set({ gitUrl: url })}
                  onRef={(ref) => set({ ref })}
                />
              </>
            ),
          })}
    </>
  )
}

const enteredText = (
  fields: ReadonlyArray<FieldView> | undefined,
  name: string,
): string | undefined => {
  const field = fields?.find((each) => each.name === name)
  if (field?.type !== "string" || field.unresolved.length > 0) return undefined
  const held = field.resolvedValue ?? field.value
  if (held === undefined) return ""
  return held._tag === "Shown" && typeof held.value === "string" ? held.value : undefined
}

const EXAMPLE_PATHS: Readonly<Record<GitProvider, string>> = {
  github: "org/repo",
  gitlab: "group/project",
}

const placeholderOf = (forge: GitProvider, host: string): string =>
  `https://${host}/${EXAMPLE_PATHS[forge]}.git`

const seedOf = (url: string | undefined, host: string): string | undefined => {
  if (url === undefined || parseGitRemoteUrl(url)?.host !== host) return undefined
  const named = gitRemoteOwnerRepo(url)
  return named === undefined ? undefined : `${named.owner}/${named.repo}`
}

function SshUrlNote({
  forge,
  host,
  url,
  locked,
  onUseHttps,
}: {
  readonly forge: GitProvider
  readonly host: string
  readonly url: string
  readonly locked: boolean
  readonly onUseHttps: (url: string) => void
}) {
  const ssh = sshRemoteForSignIn(url, host)
  if (ssh === undefined) return null
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <Info aria-hidden="true" className="size-3.5 shrink-0" />
      <span>{sshSignInNote(forge)}</span>
      {ssh.httpsUrl === undefined ? null : (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-6 px-2 text-xs in-data-gray:cursor-not-allowed in-data-gray:opacity-50 in-data-gray:hover:bg-background in-data-gray:hover:text-muted-foreground in-data-gray:active:translate-y-0 in-data-gray:active:shadow-none dark:in-data-gray:hover:bg-input/30"
          onClick={() => (locked ? undefined : onUseHttps(ssh.httpsUrl ?? ""))}
          aria-disabled={locked || undefined}
        >
          Use HTTPS URL
        </Button>
      )}
    </div>
  )
}

const filesSaid = (files: number, tracked: boolean): string => {
  const noun = files === 1 ? "file" : "files"
  return tracked ? `${files} tracked ${noun}` : `Downloaded ${files} ${noun}`
}

function RunSummary({
  found,
  oneLine,
}: {
  readonly found: CloneFindings
  readonly oneLine: (text: string) => ReactNode
}) {
  const marked = markedOneLine(found.path)
  const checkout = found.local
  const remote = checkout?.remote === "" ? undefined : checkout?.remote
  return (
    <div
      role="status"
      className="mb-3 flex flex-col gap-2 rounded-md border border-success/30 bg-success-muted p-4"
    >
      <p className="m-0 flex items-center gap-2 font-medium text-success-muted-foreground">
        <CheckCircle aria-hidden="true" className="size-5" />
        {checkout === undefined ? "Clone complete" : "Using local checkout"}
      </p>
      {found.files === undefined ? null : (
        <p className="m-0 flex items-center gap-2 text-success-muted-foreground">
          <FolderOpen aria-hidden="true" className="size-4" />
          {filesSaid(found.files, checkout !== undefined)}
        </p>
      )}
      {found.earlier === undefined ? null : (
        <p className="m-0 flex items-center gap-2 text-success-muted-foreground">
          <FolderOpen aria-hidden="true" className="size-4 shrink-0" />
          {earlierChangesSaid(found.earlier)}
        </p>
      )}
      {remote === undefined ? null : (
        <p className="m-0 text-sm text-success-muted-foreground">
          Remote:{" "}
          <code title={markedOneLine(remote)} className="font-mono [overflow-wrap:anywhere]">
            {oneLine(remote)}
          </code>
        </p>
      )}
      <p className="m-0 flex items-center gap-1.5">
        <span className="shrink-0 text-sm font-medium text-success-muted-foreground">
          {checkout === undefined ? "Local path:" : "Repository path:"}
        </span>
        <code
          title={marked}
          className="rounded bg-success-muted px-1.5 py-0.5 font-mono text-sm [overflow-wrap:anywhere] text-success-muted-foreground"
        >
          {oneLine(
            found.inWorkingFolder === undefined ? found.path : `session/${found.inWorkingFolder}`,
          )}
        </code>
        <CopyPath
          path={found.path}
          shown={marked}
          label="Copy full path"
          className="shrink-0 cursor-pointer rounded p-1 text-success-muted-foreground hover:bg-success/10"
          iconClassName="size-3.5"
        />
      </p>
    </div>
  )
}

GitCloneView.shapes = [gitCloneShape] as const
