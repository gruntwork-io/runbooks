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
 * The names, the provider's words and the run's, and git's, are the
 * repository's and the host's, so each is drawn as the frame draws one line
 * (`ViewProps.oneLine`), its invisible characters marked.
 */
import { ChevronDown, ChevronRight, CircleHelp, Info } from "lucide-react"
import { Fragment, type ReactNode, useState } from "react"
import type { ViewPropsOf } from "@runbooks/blocks-core/registry"
import { type BlockStatus } from "@runbooks/blocks-core/status"
import type { FieldView } from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import { type Listing, type Lookup, useReply } from "@runbooks/ui/lookup"
import { ChangesReply, LabelsReply, MAX_LABELS, type PullRequestAsk } from "./asks.ts"
import { COMMIT_SECTION, type gitPullRequest } from "./block.ts"
import { fieldsFor, formNoun } from "./fields.ts"
import { usePolled, useSettled } from "./useLookup.ts"

type Props = ViewPropsOf<typeof gitPullRequest>

/** What the box says while the labels are on their way, and when they are a dropdown. */
const LOADING = "Loading labels..."
const SELECT = "Select labels..."

/** What it asks for: the repository's labels. */
const LABELS: PullRequestAsk = { _tag: "Labels" }

/** The disclosure's name, which says what it tells. */
const DISCLOSURE = "What files will be committed?"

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

export function GitPullRequestView({
  props,
  status,
  instructionMode,
  oneLine,
  lookup,
  fields,
  slot,
  sectionSlot,
}: {
  /** Its provider, which names what it opens (`ViewProps.props`). */
  readonly props: Props
  readonly status: BlockStatus | undefined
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
  // Its lookup is refused while the block waits (for trust, a sign-in or its repository), and a misconfigured block never runs.
  const asks =
    status !== undefined &&
    status._tag !== "Blocked" &&
    status._tag !== "Misconfigured" &&
    !instructionMode
  const labels = useReply(lookup, asks ? LABELS : undefined, LabelsReply, { attempt })
  // The summary is asked for while it shows, and a run is not the time to read the repository's changes.
  const summarized = asks && status._tag !== "Running"
  const base = useSettled(baseOf(fields), BASE_SETTLE_MILLIS)
  const changes = usePolled(lookup, summarized && open ? changesAsk(base) : undefined, ChangesReply)
  return (
    <>
      {labelsSlot(labels, { slot, oneLine, tryAgain: () => setAttempt(attempt + 1) })}
      {summarized
        ? sectionSlot(COMMIT_SECTION, {
            node: (
              <Disclosure
                open={open}
                onToggle={() => setOpen(!open)}
                noun={formNoun(props.provider).lower}
                changes={changes}
                oneLine={oneLine}
              />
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

/** The disclosure: a toggle with a chevron and a help icon, and, opened, what the request would commit. */
function Disclosure({
  open,
  onToggle,
  noun,
  changes,
  oneLine,
}: {
  readonly open: boolean
  readonly onToggle: () => void
  /** What the block opens: "pull request" or "merge request". */
  readonly noun: string
  readonly changes: Listing<ChangesReply>
  readonly oneLine: (text: string) => ReactNode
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
        <span className="font-medium">{DISCLOSURE}</span>
      </button>
      {open ? (
        <p className="m-0 mt-1.5 ml-5 text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
          <Summary changes={changes} noun={noun} oneLine={oneLine} />
        </p>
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
      {nestedCount === 0 ? null : (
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
      )}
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
