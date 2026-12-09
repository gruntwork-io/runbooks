/**
 * GitPullRequest's view: what its block's lookup (`lookup.ts`) gives its
 * form, drawn through the frame's slot for the form's field.
 *
 * Labels: once its block can run (it is not waiting, and not
 * misconfigured), and the window is not in instruction mode, which asks for
 * no trust and so lists nothing, it asks for the repository's labels, once,
 * and again when its block has waited and is ready again, as for a clone
 * made again. The form's Labels field is
 *
 * - while the answer is on its way, the box to type in, still usable, with
 *   "Loading labels..." in it;
 * - with names, a dropdown of them, "Select labels..." on it, and a note
 *   when the repository has more than the most listed;
 * - with none, no field at all, unless a label is chosen already (a
 *   `prefilledPullRequestLabels`): nothing is sent that the person can't see;
 * - when the lookup failed, the box to type in and the failure with Try
 *   again;
 * - where the lookup has nothing to ask the provider with (no `gitAuthId`,
 *   another provider's login, no repository or origin), the box to type in
 *   and nothing more, but for a token that is for another host, which says
 *   so in the run's words.
 *
 * What the request would commit: after the folded "Customize commit", outside
 * its fold (`ViewProps.sectionSlot`), a disclosure "What files will be
 * committed?" folded to start with. Opened, it asks the lookup for the
 * repository's changes, then again 3 seconds after each answer, one ask at a
 * time, and when the form's Base Branch has stayed as typed for 300 ms: it
 * says how many files the commit carries, with the lines added and deleted
 * and the commits already on the branch that the base doesn't have, the
 * folders that are repositories of their own, which the run leaves out, and
 * what to do when there are no changes. It is drawn while the block is
 * neither waiting nor running (nor misconfigured), and not in instruction
 * mode; an agent is not given it.
 *
 * Once a run opened a request, or pushed to the one open from its branch,
 * a card takes the form's place, as the frame folds the form for it
 * (`TaskFold`, `foldedFindings`): the request's number, opened or updated,
 * its link and its branch; **Git Push**, which enters that branch in Branch
 * Name and runs the block again, so the run commits the repository's
 * changes to it, pushes them, and takes the open request (`run.ts`); "or
 * create another", which empties Branch Name and resets the block, so its
 * form's next run opens a request from a new branch; and a disclosure
 * "What will Git Push commit?", folded to start with, which asks for the
 * repository's changes as the form's does and names the first files, each
 * with how it changed, since Git Push commits every one. Git Push also
 * clears Replace Existing Branch, so it never deletes the request's branch.
 * Through a run Git Push started the card stays, Git Push saying
 * "Pushing...", and asks nothing. A run that fails gives the form back,
 * with that branch in Branch Name. A run that changed nothing keeps what
 * the card said of the request, opened or updated, and says nothing
 * changed.
 *
 * The names, the provider's words and the run's, and git's, are the
 * repository's and the host's, so each is drawn as the frame draws one line
 * (`ViewProps.oneLine`), its invisible characters marked.
 */
import {
  CheckCircle,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  ExternalLink,
  Info,
  Loader2,
} from "lucide-react"
import { Fragment, type ReactNode, useState } from "react"
import type { ViewPropsOf } from "@runbooks/blocks-core/registry"
import { type BlockStatus, foldedFindings } from "@runbooks/blocks-core/status"
import { type FieldView, markedOneLine } from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import { type Listing, type Lookup, useReply } from "@runbooks/ui/lookup"
import { ChangesReply, LabelsReply, MAX_LABELS, type PullRequestAsk } from "./asks.ts"
import { COMMIT_SECTION, type gitPullRequest } from "./block.ts"
import { fieldsFor, formNoun, NOUN } from "./fields.ts"
import type { PullRequestFindings } from "./findings.ts"
import { usePolled, useSettled } from "./useLookup.ts"

type Props = ViewPropsOf<typeof gitPullRequest>

/** What the box says while the labels are on their way, and when they are a dropdown. */
const LOADING = "Loading labels..."
const SELECT = "Select labels..."

/** What it asks for: the repository's labels. */
const LABELS: PullRequestAsk = { _tag: "Labels" }

/** The disclosures' names, which say what each tells. */
const DISCLOSURE = "What files will be committed?"
const PUSH_DISCLOSURE = "What will Git Push commit?"

/** The form's Branch Name, which Git Push enters the request's branch in, and Replace Existing Branch, which it clears. */
const BRANCH_NAME = fieldsFor("PR").branchName
const REPLACE_BRANCH = fieldsFor("PR").replaceExistingBranch

/** How long the Base Branch stays as typed before the summary asks for it. */
const BASE_SETTLE_MILLIS = 300

/** The form's Base Branch as typed: none when it holds nothing the view can read. */
const baseOf = (fields: ReadonlyArray<FieldView> | undefined): string | undefined => {
  const field = fields?.find(({ name }) => name === fieldsFor("PR").baseBranch)
  return field?.type === "string" &&
    field.value?._tag === "Shown" &&
    typeof field.value.value === "string"
    ? field.value.value
    : undefined
}

/** The ask for the repository's changes against `base` as typed: none or blank is the repository's own branch. */
const changesAsk = (base: string | undefined): PullRequestAsk => {
  const written = base?.trim()
  return written === undefined || written === ""
    ? { _tag: "Changes" }
    : { _tag: "Changes", base: written }
}

/** The view's own note under a field: a muted line with an icon, then what it says and its action. */
function Note({ children, action }: { readonly children: ReactNode; readonly action?: ReactNode }) {
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <Info aria-hidden="true" className="size-3.5 shrink-0" />
      <span>{children}</span>
      {action}
    </div>
  )
}

/** What the card asks the engine for: Branch Name entered, then a run or a reset (`ViewProps.act`). */
type Request =
  | { readonly _tag: "SetValues"; readonly values: Readonly<Record<string, string | boolean>> }
  | { readonly _tag: "RunBlock" }
  | { readonly _tag: "ResetBlock" }

export function GitPullRequestView({
  props,
  status,
  findings,
  instructionMode,
  oneLine,
  act,
  lookup,
  fields,
  slot,
  sectionSlot,
}: {
  /** Its provider, which names what it opens (`ViewProps.props`). */
  readonly props: Props
  readonly status: BlockStatus | undefined
  /** The request its latest run opened or pushed to (`ViewProps.findings`). */
  readonly findings?: PullRequestFindings
  /** Runs it again on the request's branch, or resets it (`ViewProps.act`). */
  readonly act: (request: Request) => void
  /** Whether the window is in instruction mode: `ViewProps.instructionMode`. */
  readonly instructionMode: boolean
  /** The frame's drawing of one line of text (`ViewProps.oneLine`). */
  readonly oneLine: (text: string) => ReactNode
  /** Asks the block's lookup (`ViewProps.lookup`). */
  readonly lookup: Lookup
  /** The form's fields, as the engine has them (`ViewProps.fields`). */
  readonly fields?: ReadonlyArray<FieldView>
  /** Draws in the block's own form (`ViewProps.slot`). */
  readonly slot: Slot
  /** Draws after a section of the block's own form (`ViewProps.sectionSlot`). */
  readonly sectionSlot: (section: string, content: { readonly node?: ReactNode }) => ReactNode
}) {
  const [attempt, setAttempt] = useState(0)
  const [open, setOpen] = useState(false)
  const [pushOpen, setPushOpen] = useState(false)
  // The request drawn in the form's place, for as long as the frame folds the form for it.
  const opened = instructionMode ? undefined : foldedFindings(status, findings)
  // What the card last said of the request, which a run that changed nothing keeps.
  const [said, setSaid] = useState<{ readonly url: string; readonly headline: Headline }>()
  const fresh = opened === undefined ? undefined : headlineOf(opened)
  if (
    opened !== undefined &&
    fresh !== undefined &&
    (said?.url !== opened.url || said.headline !== fresh)
  )
    setSaid({ url: opened.url, headline: fresh })
  const headline =
    fresh ?? (said !== undefined && said.url === opened?.url ? said.headline : undefined)
  // Its lookup is refused while the block waits (for trust, a sign-in or its repository), and a misconfigured block never runs.
  const asks =
    status !== undefined &&
    status._tag !== "Blocked" &&
    status._tag !== "Misconfigured" &&
    !instructionMode
  const labels = useReply(lookup, asks && opened === undefined ? LABELS : undefined, LabelsReply, {
    attempt,
  })
  // A summary is asked for while it shows, and a run is not the time to read the repository's changes.
  const summarized = asks && status._tag !== "Running"
  const base = useSettled(baseOf(fields), BASE_SETTLE_MILLIS)
  const asked =
    !summarized || !(opened === undefined ? open : pushOpen)
      ? undefined
      : changesAsk(opened === undefined ? base : opened.branch)
  const changes = usePolled(lookup, asked, ChangesReply)
  if (opened !== undefined)
    return (
      <Opened
        opened={opened}
        headline={headline}
        running={status?._tag === "Running"}
        oneLine={oneLine}
        push={() => {
          act({
            _tag: "SetValues",
            values: { [BRANCH_NAME]: opened.branch, [REPLACE_BRANCH]: false },
          })
          act({ _tag: "RunBlock" })
        }}
        another={() => {
          act({ _tag: "SetValues", values: { [BRANCH_NAME]: "" } })
          act({ _tag: "ResetBlock" })
        }}
        open={pushOpen}
        onToggle={() => setPushOpen(!pushOpen)}
        changes={changes}
      />
    )
  return (
    <>
      {labelsSlot(labels, { slot, oneLine, tryAgain: () => setAttempt(attempt + 1) })}
      {summarized
        ? sectionSlot(COMMIT_SECTION, {
            node: (
              <Disclosure label={DISCLOSURE} open={open} onToggle={() => setOpen(!open)}>
                <Summary
                  changes={changes}
                  noun={formNoun(props.provider).lower}
                  oneLine={oneLine}
                />
              </Disclosure>
            ),
          })
        : null}
    </>
  )
}

type Slot = (
  field: string,
  content: {
    readonly node?: ReactNode
    readonly placeholder?: string
    readonly options?: ReadonlyArray<string>
  },
) => ReactNode

/** What the view gives the Labels field's slot, from what the lookup answered. */
function labelsSlot(
  labels: Listing<LabelsReply>,
  {
    slot,
    oneLine,
    tryAgain,
  }: {
    readonly slot: Slot
    readonly oneLine: (text: string) => ReactNode
    readonly tryAgain: () => void
  },
): ReactNode {
  switch (labels._tag) {
    case "Idle":
      return null
    case "Loading":
      return slot("labels", { placeholder: LOADING })
    case "Failed":
      return slot("labels", {
        node: (
          <Note
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-6 px-2 text-xs"
                onClick={tryAgain}
              >
                Try again
              </Button>
            }
          >
            Couldn't list the repository's labels: {oneLine(labels.said)}
          </Note>
        ),
      })
    case "Listed": {
      const reply = labels.value
      switch (reply._tag) {
        case "Labels":
          return slot("labels", {
            options: reply.names,
            ...(reply.names.length > 0 ? { placeholder: SELECT } : {}),
            ...(reply.truncated
              ? {
                  node: (
                    <Note>
                      Only the first {MAX_LABELS.toLocaleString("en-US")} labels are listed.
                    </Note>
                  ),
                }
              : {}),
          })
        case "NoLabels":
          return reply.said === undefined
            ? null
            : slot("labels", { node: <Note>{oneLine(reply.said)}</Note> })
        default: {
          const unhandled: never = reply
          return unhandled
        }
      }
    }
    default: {
      const unhandled: never = labels
      return unhandled
    }
  }
}

/** A disclosure: a toggle with a chevron, a help icon and `label`, and, opened, what it tells. */
function Disclosure({
  label,
  open,
  onToggle,
  children,
}: {
  readonly label: string
  readonly open: boolean
  readonly onToggle: () => void
  readonly children: ReactNode
}) {
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex cursor-pointer items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
      >
        {open ? (
          <ChevronDown aria-hidden="true" className="size-3.5" />
        ) : (
          <ChevronRight aria-hidden="true" className="size-3.5" />
        )}
        <CircleHelp aria-hidden="true" className="size-3.5" />
        <span className="font-medium">{label}</span>
      </button>
      {open ? (
        <div className="mt-1.5 ml-5 text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
          {children}
        </div>
      ) : null}
    </div>
  )
}

/** A number the summary says, set apart. */
const figure = (text: string | number, tone?: string): ReactNode => (
  <span className={tone === undefined ? "font-medium" : `font-medium ${tone}`}>{text}</span>
)

const CHANGED_FILES = <span className="font-semibold">Changed files</span>

/** The classes that colour the lines added and the lines deleted. */
const ADDITIONS_TONE = "text-success-muted-foreground"
const DELETIONS_TONE = "text-destructive"

/** `count` and its noun, one or many. */
const counted = (count: number, one: string, many: string): ReactNode => (
  <>
    {figure(count)} {count === 1 ? one : many}
  </>
)

/**
 * The lines the files add and delete, in parentheses after their count, as
 * earlier versions said them: each side only when it is not zero, and no
 * parentheses when neither is. `counting`, when the lines were counted for
 * fewer files than changed, is how many, which is said whatever the sides.
 */
const lineCounts = (additions: number, deletions: number, counting: number | undefined) => {
  const parts: ReactNode[] = [
    ...(additions > 0 ? [figure(`+${additions}`, ADDITIONS_TONE)] : []),
    ...(deletions > 0 ? [figure(`\u2212${deletions}`, DELETIONS_TONE)] : []),
    ...(counting === undefined ? [] : [`lines counted for the first ${counting}`]),
  ]
  return parts.length === 0 ? null : (
    <>
      {" ("}
      {parts.map((part, at) => (
        <Fragment key={at}>
          {at === 0 ? "" : ", "}
          {part}
        </Fragment>
      ))}
      {")"}
    </>
  )
}

/** What the request would commit, from the lookup's answer: the three wordings, then the folders it leaves out. */
function Summary({
  changes,
  noun,
  oneLine,
}: {
  readonly changes: Listing<ChangesReply>
  readonly noun: string
  readonly oneLine: (text: string) => ReactNode
}) {
  if (changes._tag === "Idle" || changes._tag === "Loading")
    return <>Reading the repository's changes...</>
  if (changes._tag === "Failed")
    return <>Runbooks couldn't read the repository's changes: {oneLine(changes.said)}</>
  const reply = changes.value
  if (reply._tag === "NoRepository") return <Nothing />
  const { files, counted: linesOf, additions, deletions, nested, nestedCount, ahead } = reply
  const commits = (
    <>
      {counted(ahead, "commit", "commits")} already on this branch that the base branch does not
      have
    </>
  )
  return (
    <>
      {files > 0 ? (
        <>
          This {noun} will commit {counted(files, "file", "files")}
          {lineCounts(additions, deletions, linesOf < files ? linesOf : undefined)} from the{" "}
          {CHANGED_FILES} tab in the workspace panel. Review your changes there before creating the{" "}
          {noun}.{ahead > 0 ? <> It will also include the {commits}.</> : null}
        </>
      ) : ahead > 0 ? (
        <>
          There are no uncommitted file changes. This {noun} will include the {commits}.
        </>
      ) : (
        <Nothing />
      )}
      <LeftOut nested={nested} nestedCount={nestedCount} oneLine={oneLine} />
    </>
  )
}

/** The folders that are repositories of their own, which a commit leaves out, and how many more. */
function LeftOut({
  nested,
  nestedCount,
  oneLine,
}: {
  readonly nested: ReadonlyArray<string>
  readonly nestedCount: number
  readonly oneLine: (text: string) => ReactNode
}) {
  return nestedCount === 0 ? null : (
    <>
      {" "}
      It leaves out {figure(nestedCount)}{" "}
      {nestedCount === 1
        ? "folder that is a git repository of its own"
        : "folders that are git repositories of their own"}
      :{" "}
      {nested.map((name, at) => (
        <Fragment key={name}>
          {at === 0 ? "" : ", "}
          {oneLine(name)}
        </Fragment>
      ))}
      {nestedCount > nested.length ? `, and ${nestedCount - nested.length} more` : ""}.
    </>
  )
}

/** What the summary says when nothing changed and no commit is ahead. */
function Nothing() {
  return (
    <>
      No file changes detected yet. Run a command that modifies files in the cloned repository, then
      check the {CHANGED_FILES} tab in the workspace panel.
    </>
  )
}

/** What the card's headline says of the request: a run opened it, or pushed to it. */
type Headline = "opened successfully" | "updated"

/** What a run's findings say of the request: none when it was open and the run changed nothing. */
const headlineOf = (found: PullRequestFindings): Headline | undefined =>
  !found.alreadyOpen ? "opened successfully" : found.changed ? "updated" : undefined

/** A URL the card links to: http or https, one word, with no character a reader doesn't see. */
const linksTo = (url: string): boolean =>
  /^https?:\/\/\S+$/i.test(url) && markedOneLine(url) === url

/**
 * The card in the form's place once a run opened a request or pushed to the
 * open one, as earlier versions drew it: the request, its link and branch,
 * Git Push and "or create another", then what Git Push would commit.
 * `headline`: what it says of the request, none when nothing said it was
 * opened or updated (a run that changed nothing, drawn first). `running`: a
 * run Git Push started goes, so neither is pressed again, and the
 * disclosure, which a run is not the time to ask for, is not drawn.
 */
function Opened({
  opened,
  headline,
  running,
  oneLine,
  push,
  another,
  open,
  onToggle,
  changes,
}: {
  readonly opened: PullRequestFindings
  readonly headline: Headline | undefined
  readonly running: boolean
  readonly oneLine: (text: string) => ReactNode
  readonly push: () => void
  readonly another: () => void
  readonly open: boolean
  readonly onToggle: () => void
  readonly changes: Listing<ChangesReply>
}) {
  const noun = NOUN[opened.provider]
  const number = `${opened.provider === "gitlab" ? "!" : "#"}${opened.number}`
  const branch = (
    <code
      title={markedOneLine(opened.branch)}
      className="rounded bg-muted px-1 py-0.5 font-mono [overflow-wrap:anywhere]"
    >
      {oneLine(opened.branch)}
    </code>
  )
  return (
    <div className="mb-3 flex flex-col gap-3">
      <div
        role="status"
        className="flex flex-col gap-2 rounded-md border border-success/30 bg-success-muted p-4"
      >
        <p className="m-0 flex items-center gap-2 font-medium text-success-muted-foreground">
          <CheckCircle aria-hidden="true" className="size-5" />
          {noun.abbrev} {number} {headline ?? "is open"}
        </p>
        {!opened.alreadyOpen ? null : opened.changed ? (
          <p className="m-0 text-sm text-success-muted-foreground">
            A {noun.lower} from this branch was already open, so the commits were pushed to it
            instead of opening a new one. Its title, description and labels were left as they are.
          </p>
        ) : (
          <p className="m-0 text-sm text-success-muted-foreground">
            Nothing changed: there were no new changes to commit and no commits to push, so the{" "}
            {noun.lower} is as it was.
          </p>
        )}
        {linksTo(opened.url) ? (
          <a
            href={opened.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 text-sm text-primary hover:underline"
          >
            <span className="[overflow-wrap:anywhere]">{opened.url}</span>
            <ExternalLink aria-hidden="true" className="size-3.5 shrink-0" />
          </a>
        ) : (
          <p className="m-0 text-sm [overflow-wrap:anywhere] text-success-muted-foreground">
            {oneLine(opened.url)}
          </p>
        )}
        <p className="m-0 text-xs text-success-muted-foreground">Branch: {branch}</p>
      </div>
      <div className="flex items-center gap-3">
        <Button type="button" variant="outline" size="sm" disabled={running} onClick={push}>
          {running ? (
            <>
              <Loader2 aria-hidden="true" className="animate-spin" />
              Pushing...
            </>
          ) : (
            "Git Push"
          )}
        </Button>
        <button
          type="button"
          disabled={running}
          onClick={another}
          className="cursor-pointer text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
        >
          or create another {noun.abbrev}
        </button>
      </div>
      {running ? null : (
        <Disclosure label={PUSH_DISCLOSURE} open={open} onToggle={onToggle}>
          <PushSummary changes={changes} noun={noun.lower} branch={branch} oneLine={oneLine} />
        </Disclosure>
      )}
    </div>
  )
}

/** What Git Push would commit, from the lookup's answer, in earlier versions' words. */
function PushSummary({
  changes,
  noun,
  branch,
  oneLine,
}: {
  readonly changes: Listing<ChangesReply>
  /** What the block opened: "pull request" or "merge request". */
  readonly noun: string
  /** The request's branch, drawn. */
  readonly branch: ReactNode
  readonly oneLine: (text: string) => ReactNode
}) {
  if (changes._tag === "Idle" || changes._tag === "Loading")
    return <>Reading the repository's changes...</>
  if (changes._tag === "Failed")
    return <>Runbooks couldn't read the repository's changes: {oneLine(changes.said)}</>
  const reply = changes.value
  const none = (
    <>
      No new file changes detected. If you make more changes to the cloned repository, use Git Push
      to add them to the open {noun} on the {branch} branch.
    </>
  )
  if (reply._tag === "NoRepository") return none
  const { files, counted: linesOf, additions, deletions, nested, nestedCount, listed } = reply
  return (
    <>
      {files > 0 ? (
        <>
          Git Push will commit and push {counted(files, "file", "files")}
          {lineCounts(additions, deletions, linesOf < files ? linesOf : undefined)} to the {branch}{" "}
          branch. Review your changes in the {CHANGED_FILES} tab of the workspace panel.
        </>
      ) : (
        none
      )}
      <LeftOut nested={nested} nestedCount={nestedCount} oneLine={oneLine} />
      {files > 0 ? <Listed listed={listed} files={files} oneLine={oneLine} /> : null}
    </>
  )
}

/** How each change is said, as git says it of a commit's files. */
const CHANGE_WORD = { created: "added", modified: "modified", deleted: "deleted" } as const

/** The files a commit takes, each with how it changed, then how many more there are. */
function Listed({
  listed,
  files,
  oneLine,
}: {
  readonly listed: Extract<ChangesReply, { readonly _tag: "Changes" }>["listed"]
  readonly files: number
  readonly oneLine: (text: string) => ReactNode
}) {
  return (
    <ul aria-label="Files Git Push will commit" className="m-0 mt-1.5 flex list-none flex-col p-0">
      {listed.map(({ path, change }, at) => (
        <li key={at} className="flex gap-2">
          <span className="w-14 shrink-0">{CHANGE_WORD[change]}</span>{" "}
          <code className="font-mono [overflow-wrap:anywhere]">{oneLine(path)}</code>
        </li>
      ))}
      {files > listed.length ? <li>and {files - listed.length} more</li> : null}
    </ul>
  )
}
