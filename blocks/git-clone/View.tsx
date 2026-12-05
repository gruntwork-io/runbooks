/**
 * GitClone's view: its markdown, then, once a clone is done, today's green
 * summary (CloneResult.tsx): a check and "Clone complete", a folder and
 * how many files it downloaded, and the local path in the session's
 * working folder, as `session/target-repo`, the whole path on hover, with
 * a button that copies the whole path, as a terminal or an editor wants
 * it. The path is drawn as the frame draws one line (`ViewProps.oneLine`),
 * and said in each tooltip with its invisible characters, tabs and line
 * breaks marked (`markedOneLine`), so none reorders what the person reads.
 * It draws the summary from what the clone found (`CloneFindings`),
 * which a run that cloned nothing, a local checkout's or Use existing's,
 * doesn't give, so those draw only the markdown. The frame's task view
 * below draws the form, the buttons, the log and the outputs. As the block
 * folds them (`folds`), the frame draws no form while the summary shows,
 * and the outputs start folded, as today's.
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
import { type ReactNode, useEffect, useState } from "react"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { parseGitRemoteUrl, gitRemoteOwnerRepo } from "@runbooks/core/domain/git/remote-url"
import { type FieldView, markedOneLine } from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import type { Forge } from "./browse.ts"
import type { CloneFindings } from "./findings.ts"
import { RepositoryBrowser } from "./RepositoryBrowser.tsx"
import { sshRemoteForSignIn, sshSignInNote } from "./sshUrl.ts"
import { type Lookup, useReply } from "./useListing.ts"

/** How long the copy button shows its check mark, as today's. */
const COPIED_FOR_MS = 2000

export function GitCloneView({
  status,
  findings,
  oneLine,
  instructionMode,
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
  const done = status?._tag === "Done" && status.outcome === "success"
  // Which forge its credential is for, once the block can ask: its lookup is refused while it waits for the credential.
  const source = useReply(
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
  return (
    <>
      {children}
      {done && findings !== undefined ? <CloneComplete found={findings} oneLine={oneLine} /> : null}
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

function CloneComplete({
  found,
  oneLine,
}: {
  readonly found: CloneFindings
  readonly oneLine: (text: string) => ReactNode
}) {
  const marked = markedOneLine(found.path)
  const [copied, setCopied] = useState(false)
  const [notCopied, setNotCopied] = useState<string>()
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), COPIED_FOR_MS)
    return () => clearTimeout(timer)
  }, [copied])
  const copy = () => {
    window.navigator.clipboard.writeText(found.path).then(
      () => {
        setNotCopied(undefined)
        setCopied(true)
      },
      (error: unknown) =>
        setNotCopied(
          `The clipboard took nothing: ${error instanceof Error ? error.message : String(error)}`,
        ),
    )
  }
  const CopyIcon = copied ? Check : Copy
  return (
    <div
      role="status"
      className="mb-3 space-y-2 rounded-md border border-success/30 bg-success-muted p-4"
    >
      <p className="m-0 flex items-center gap-2 font-medium text-success-muted-foreground">
        <CheckCircle aria-hidden="true" className="size-5" />
        Clone complete
      </p>
      {found.files === undefined ? null : (
        <p className="m-0 flex items-center gap-2 text-success-muted-foreground">
          <FolderOpen aria-hidden="true" className="size-4" />
          Downloaded {found.files} {found.files === 1 ? "file" : "files"}
        </p>
      )}
      <p className="m-0 flex items-center gap-1.5">
        <span className="shrink-0 text-sm font-medium text-success-muted-foreground">
          Local path:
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
          onClick={copy}
          className="shrink-0 cursor-pointer rounded p-1 text-success-muted-foreground hover:bg-success/10"
        >
          <CopyIcon aria-hidden="true" className="size-3.5" />
        </button>
      </p>
      {notCopied === undefined ? null : <p className="m-0 text-xs text-destructive">{notCopied}</p>}
    </div>
  )
}
