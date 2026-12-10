import { Check, CheckCircle, Copy, FolderOpen, Info } from "lucide-react"
import type { ReactNode } from "react"
import { type BlockStatus, foldedFindings } from "@runbooks/blocks-core/status"
import { parseGitRemoteUrl, gitRemoteOwnerRepo } from "@runbooks/core/domain/git/remote-url"
import { type FieldView, markedOneLine } from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import { useCopyToClipboard } from "@runbooks/ui/clipboard"
import type { Lookup } from "@runbooks/ui/lookup"
import type { Forge } from "./browse.ts"
import { Destination } from "./Destination.tsx"
import { previewOf } from "./cloneFolder.ts"
import type { CloneFindings } from "./findings.ts"
import { RepositoryBrowser } from "./RepositoryBrowser.tsx"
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
                  disabled={status?._tag === "Running"}
                  onUseHttps={(url) => set({ gitUrl: url })}
                />
                <RepositoryBrowser
                  key={`${forge.forge} ${forge.host}`}
                  forge={forge.forge}
                  lookup={lookup}
                  disabled={status?._tag === "Running"}
                  seed={seedOf(textOf("gitUrl", "default"), forge.host)}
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

const placeholderOf = (forge: Forge, host: string): string =>
  forge === "gitlab" ? `https://${host}/group/project.git` : `https://${host}/org/repo.git`

const seedOf = (url: string | undefined, host: string): string | undefined => {
  if (url === undefined || parseGitRemoteUrl(url)?.host !== host) return undefined
  const named = gitRemoteOwnerRepo(url)
  return named === undefined ? undefined : `${named.owner}/${named.repo}`
}

function SshUrlNote({
  forge,
  host,
  url,
  disabled,
  onUseHttps,
}: {
  readonly forge: Forge
  readonly host: string
  readonly url: string
  readonly disabled: boolean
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
          className="h-6 px-2 text-xs"
          onClick={() => onUseHttps(ssh.httpsUrl ?? "")}
          disabled={disabled}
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
  const { result, copy } = useCopyToClipboard()
  const copied = result?._tag === "Copied"
  const CopyIcon = copied ? Check : Copy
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
        <button
          type="button"
          aria-label="Copy full path"
          title={copied ? "Copied!" : `Copy full path: ${marked}`}
          onClick={() => copy(found.path)}
          className="shrink-0 cursor-pointer rounded p-1 text-success-muted-foreground hover:bg-success/10"
        >
          <CopyIcon aria-hidden="true" className="size-3.5" />
        </button>
      </p>
      {result?._tag === "NotCopied" ? (
        <p className="m-0 text-xs text-destructive">{`The clipboard took nothing: ${result.reason}`}</p>
      ) : null}
    </div>
  )
}
