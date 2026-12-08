/**
 * GitClone's view: its markdown, then, once a run is done, today's green
 * summary (CloneResult.tsx). A clone's has a check and "Clone complete", a
 * folder and how many files it downloaded, and the local path in the
 * session's working folder. A local checkout's has a check and "Using local
 * checkout", a folder and how many files it tracks, its remote and its
 * repository path. The path is shown as `session/target-repo`, the whole
 * path on hover, with a button that copies the whole path, as a terminal
 * or an editor wants it. The path and the remote are drawn as the frame
 * draws one line (`ViewProps.oneLine`), and said in each tooltip with
 * their invisible characters, tabs and line breaks marked
 * (`markedOneLine`), so none reorders what the person reads.
 * It draws the summary from what the run found (`CloneFindings`), which a
 * run that is Use existing's doesn't give, so that one draws only the
 * markdown. Today's "Clone again" and "Stop using this repo" are the
 * frame's button below the summary, the words the block names for its
 * reset (`TaskLabels.reset`). The frame's task view below draws the form,
 * the buttons, the log and the outputs. As the block
 * folds them (`folds`), the frame draws no form while the summary shows,
 * and the outputs start folded, as today's.
 *
 * Under the form's Local Path it draws, as today's does, where the clone
 * will go before any run: `session/<Local Path, or the repository's name>`
 * (`Destination`), once the window has read the session's folder.
 *
 * Under the form's Git URL it draws, once its block's credential names a
 * forge to browse (its lookup's Source), today's repository browser
 * (`RepositoryBrowser`) and, for an SSH URL on that forge's host, the note
 * that the URL uses SSH keys, not the sign-in (`SshUrlNote`); and it puts
 * that forge's instance in the URL's empty box, as today's does. None while
 * the block waits for its credential, which has no account to list, or in
 * instruction mode, which asks for no trust and so lists nothing.
 */
import { Check, CheckCircle, Copy, FolderOpen, Info } from "lucide-react"
import type { ReactNode } from "react"
import { type BlockStatus, findingsOfPass } from "@runbooks/blocks-core/status"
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
  /** What its latest clone found, once it has ended (`CloneFindings`). */
  readonly findings?: CloneFindings
  /** The frame's drawing of one line of text (`ViewProps.oneLine`). */
  readonly oneLine: (text: string) => ReactNode
  /** Whether the window is in instruction mode: `ViewProps.instructionMode`. */
  readonly instructionMode: boolean
  /** The session's folder, once the window has read it (`ViewProps.sessionFolder`). */
  readonly sessionFolder?: string
  /** Sets the form's Git URL and Ref (`ViewProps.act`). */
  readonly act: (request: {
    readonly _tag: "SetValues"
    readonly values: Readonly<Record<string, string>>
  }) => void
  /** Asks the block's lookup (`ViewProps.lookup`). */
  readonly lookup: Lookup
  /** Draws in the block's own form (`ViewProps.slot`). */
  readonly slot: (
    field: string,
    content: { readonly node?: ReactNode; readonly placeholder?: string },
  ) => ReactNode
  /** The form's fields, as the engine has them (`ViewProps.fields`). */
  readonly fields?: ReadonlyArray<FieldView>
  readonly children?: ReactNode
}) {
  // The frame folds the form on the same question (`TaskBlock.folds`).
  const found = findingsOfPass(status, findings)
  // Which forge its credential is for, once the block can ask: its lookup is refused while it waits for the credential.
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
  // Where the clone goes, as the form says it: none until the form's two fields are read.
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

/**
 * What the text field `name` holds as its readers get it, once the form has
 * it: its typed value, or what a template in it comes to, and `""` for a
 * field that holds nothing yet. None until the form is read, and while the
 * field waits for an output.
 */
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

/** What the Git URL's empty box suggests, on the forge's instance, as today's. */
const placeholderOf = (forge: Forge, host: string): string =>
  forge === "gitlab" ? `https://${host}/group/project.git` : `https://${host}/org/repo.git`

/**
 * The repository the runbook's own URL names on the forge's `host`, as
 * `owner/repository`, for the browser to start on; none for another host's
 * URL, whose path means nothing there, or a path with no owner.
 */
const seedOf = (url: string | undefined, host: string): string | undefined => {
  if (url === undefined || parseGitRemoteUrl(url)?.host !== host) return undefined
  const named = gitRemoteOwnerRepo(url)
  return named === undefined ? undefined : `${named.owner}/${named.repo}`
}

/**
 * Today's note under the Git URL (SshUrlNote.tsx): an SSH URL on the
 * forge's host uses the person's SSH keys, not the sign-in, which the clone
 * sends a token only over HTTPS. The button puts the same repository's HTTPS
 * URL in the Git URL, where there is one.
 */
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

/** Today's words for the files: what a clone downloaded, or a checkout tracks. */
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
