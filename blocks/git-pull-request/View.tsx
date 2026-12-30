import { GIT_PROVIDER_FACTS } from "@runbooks/core/domain/git/providers"
import {
  CheckCircle,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  ExternalLink,
  GitMerge,
  GitPullRequestClosed,
  Info,
} from "lucide-react"
import { Option, Schema } from "effect"
import { Fragment, type ReactNode, useState } from "react"
import { type BlockStatus, foldedFindings } from "@runbooks/blocks-core/status"
import { type FieldView, markedOneLine } from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import { type Listing, type Lookup, useReply } from "@runbooks/ui/lookup"
import { type RowButton, StepButton } from "@runbooks/ui/step-button"
import { ChangesReply, LabelsReply, MAX_LABELS, type PullRequestAsk, StateReply } from "./asks.ts"
import { COMMIT_SECTION, fieldsFor, formNoun } from "./fields.ts"
import type { PullRequestFindings } from "./findings.ts"
import { gitPullRequestShape } from "./shape.ts"
import { usePolled, useSettled } from "./useLookup.ts"
import { usePush } from "./usePush.ts"

const LOADING = "Loading labels..."
const SELECT = "Select labels..."

const LABELS: PullRequestAsk = { _tag: "Labels" }

const DISCLOSURE = "What files will be committed?"
const PUSH_DISCLOSURE = "What will Git Push commit?"

const BRANCH_NAME = fieldsFor("PR").branchName
const REPLACE_BRANCH = fieldsFor("PR").replaceExistingBranch

const BASE_SETTLE_MILLIS = 300

const endedOf = ({ state }: StateReply): "merged" | "closed" | undefined =>
  state === "merged" || state === "closed" ? state : undefined

const endedBy = (
  found: PullRequestFindings,
  known: StateReply | undefined,
): "merged" | "closed" | undefined =>
  known === undefined || known.state === undefined ? found.ended : endedOf(known)

const baseOf = (fields: ReadonlyArray<FieldView> | undefined): string | undefined => {
  const field = fields?.find(({ name }) => name === fieldsFor("PR").baseBranch)
  return field?.type === "string" &&
    field.value?._tag === "Shown" &&
    typeof field.value.value === "string"
    ? field.value.value
    : undefined
}

const changesAsk = (base: string | undefined): PullRequestAsk => {
  const written = base?.trim()
  return written === undefined || written === ""
    ? { _tag: "Changes" }
    : { _tag: "Changes", base: written }
}

function Note({ children, action }: { readonly children: ReactNode; readonly action?: ReactNode }) {
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <Info aria-hidden="true" className="size-3.5 shrink-0" />
      <span>{children}</span>
      {action}
    </div>
  )
}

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
  heard,
  act,
  lookup,
  fields,
  locked = false,
  slot,
  sectionSlot,
  resultLine,
  belowLine,
  rowButton,
}: {
  readonly props: typeof gitPullRequestShape.props.Type
  readonly status: BlockStatus | undefined
  readonly findings?: PullRequestFindings
  readonly act: (request: Request, next?: Request) => void
  readonly instructionMode: boolean
  readonly oneLine: (text: string) => ReactNode
  readonly heard: (word: string) => string
  readonly lookup: Lookup
  readonly fields?: ReadonlyArray<FieldView>
  readonly locked?: boolean
  readonly slot: Slot
  readonly sectionSlot: (section: string, content: { readonly node?: ReactNode }) => ReactNode
  readonly resultLine: (words: ReactNode, busy?: boolean) => ReactNode
  readonly belowLine: (content: ReactNode) => ReactNode
  readonly rowButton: (button: RowButton) => ReactNode
}) {
  const [attempt, setAttempt] = useState(0)
  const [open, setOpen] = useState(false)
  const [pushOpen, setPushOpen] = useState(false)
  const opened = instructionMode
    ? undefined
    : status?._tag === "Failed"
      ? findings
      : foldedFindings(status, findings)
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
  const asks =
    status !== undefined &&
    status._tag !== "Blocked" &&
    status._tag !== "Misconfigured" &&
    !instructionMode
  const stateAsk: PullRequestAsk | undefined =
    asks && opened !== undefined
      ? { _tag: "State", number: opened.number, branch: opened.branch }
      : undefined
  const listedState = useReply(lookup, stateAsk, StateReply)
  const [checked, setChecked] = useState<{ readonly url: string; readonly reply: StateReply }>()
  const running = status?._tag === "Running"
  const push = usePush(locked, running, opened?.url)
  const known =
    opened !== undefined && checked?.url === opened.url
      ? checked.reply
      : listedState._tag === "Listed"
        ? listedState.value
        : undefined
  const ended = opened === undefined ? undefined : endedBy(opened, known)
  const pushOffered = ended === undefined && (known === undefined || known.branchLocal)
  const labels = useReply(lookup, asks && opened === undefined ? LABELS : undefined, LabelsReply, {
    attempt,
  })
  const base = useSettled(baseOf(fields), BASE_SETTLE_MILLIS)
  const unfolded = opened === undefined ? open : !running && pushOpen && pushOffered
  const asked =
    !asks || !unfolded ? undefined : changesAsk(opened === undefined ? base : opened.branch)
  const changes = usePolled(lookup, asked, ChangesReply)
  const pushing = running && (opened !== undefined || push.runs) ? resultLine("Pushing…") : null
  if (opened !== undefined) {
    const noun = GIT_PROVIDER_FACTS[opened.provider].request
    const gitPush: RowButton = {
      does: "run",
      label: "Git Push",
      off: push.checking,
      press: () => {
        const pushNow = () => {
          push.send()
          act(
            {
              _tag: "SetValues",
              values: { [BRANCH_NAME]: opened.branch, [REPLACE_BRANCH]: false },
            },
            { _tag: "RunBlock" },
          )
        }
        if (stateAsk === undefined) return pushNow()
        const stillAsked = push.ask()
        lookup(stateAsk, (outcome) => {
          if (!stillAsked()) return
          const reply =
            outcome._tag === "Replied"
              ? Schema.decodeUnknownOption(StateReply)(outcome.reply)
              : Option.none()
          if (
            Option.isSome(reply) &&
            (endedOf(reply.value) !== undefined || !reply.value.branchLocal)
          ) {
            push.end()
            return setChecked({ url: opened.url, reply: reply.value })
          }
          pushNow()
        })
      },
    }
    const another: RowButton = {
      does: "startOver",
      label: `${pushOffered ? "or create" : "Create"} another ${noun.abbrev}`,
      press: () =>
        act({ _tag: "SetValues", values: { [BRANCH_NAME]: "" } }, { _tag: "ResetBlock" }),
    }
    const summary =
      running || !pushOffered ? null : (
        <Disclosure label={PUSH_DISCLOSURE} open={pushOpen} onToggle={() => setPushOpen(!pushOpen)}>
          <PushSummary
            changes={changes}
            noun={noun.lower}
            branch={<Branch name={opened.branch} oneLine={oneLine} />}
            oneLine={oneLine}
          />
        </Disclosure>
      )
    // The row is the form's own once a run failed.
    const besideForm = status?._tag === "Failed"
    return (
      <>
        {pushing ?? (push.slow ? resultLine(`Checking the ${noun.lower}…`, true) : null)}
        <Opened opened={opened} headline={headline} known={known} oneLine={oneLine}>
          {besideForm ? (
            <>
              <CardButtons
                push={pushOffered ? gitPush : undefined}
                another={another}
                heard={heard}
              />
              {summary}
            </>
          ) : null}
        </Opened>
        {besideForm || !pushOffered ? null : rowButton(gitPush)}
        {besideForm || running || (push.checking && pushOffered) ? null : rowButton(another)}
        {besideForm ? null : belowLine(summary)}
      </>
    )
  }
  return (
    <>
      {pushing}
      {labelsSlot(labels, { slot, oneLine, tryAgain: () => setAttempt(attempt + 1) })}
      {asks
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

const figure = (text: string | number, tone?: string): ReactNode => (
  <span className={tone === undefined ? "font-medium" : `font-medium ${tone}`}>{text}</span>
)

const CHANGED_FILES = <span className="font-semibold">Changed files</span>

const ADDITIONS_TONE = "text-success-muted-foreground"
const DELETIONS_TONE = "text-destructive"

const counted = (count: number, one: string, many: string): ReactNode => (
  <>
    {figure(count)} {count === 1 ? one : many}
  </>
)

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

function Nothing() {
  return (
    <>
      No file changes detected yet. Run a command that modifies files in the cloned repository, then
      check the {CHANGED_FILES} tab in the workspace panel.
    </>
  )
}

type Headline = "opened successfully" | "updated"

const headlineOf = (found: PullRequestFindings): Headline | undefined =>
  !found.alreadyOpen ? "opened successfully" : found.changed ? "updated" : undefined

const linksTo = (url: string): boolean =>
  /^https?:\/\/\S+$/i.test(url) && markedOneLine(url) === url

function Branch({
  name,
  oneLine,
}: {
  readonly name: string
  readonly oneLine: (text: string) => ReactNode
}) {
  return (
    <code
      title={markedOneLine(name)}
      className="rounded bg-muted px-1 py-0.5 font-mono [overflow-wrap:anywhere]"
    >
      {oneLine(name)}
    </code>
  )
}

/** For the card above the form, whose row of buttons is the form's. */
function CardButtons({
  push,
  another,
  heard,
}: {
  readonly push: RowButton | undefined
  readonly another: RowButton
  readonly heard: (word: string) => string
}) {
  return (
    <div className="flex items-center gap-3">
      {push === undefined ? null : (
        <StepButton
          variant="outline"
          size="sm"
          unavailable={push.off === true}
          aria-label={heard(push.label)}
          onPress={push.press}
        >
          {push.label}
        </StepButton>
      )}
      {push === undefined ? (
        <StepButton
          key="another"
          variant="outline"
          size="sm"
          aria-label={heard(another.label)}
          onPress={another.press}
        >
          {another.label}
        </StepButton>
      ) : (
        <StepButton
          key="or another"
          variant="plain"
          unavailable={push.off === true}
          aria-label={heard(another.label)}
          onPress={another.press}
          className="cursor-pointer text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
        >
          {another.label}
        </StepButton>
      )}
    </div>
  )
}

function Opened({
  opened,
  headline,
  known,
  oneLine,
  children,
}: {
  readonly opened: PullRequestFindings
  readonly headline: Headline | undefined
  readonly known: StateReply | undefined
  readonly oneLine: (text: string) => ReactNode
  readonly children: ReactNode
}) {
  const noun = GIT_PROVIDER_FACTS[opened.provider].request
  const number = `${GIT_PROVIDER_FACTS[opened.provider].sign}${opened.number}`
  const branch = <Branch name={opened.branch} oneLine={oneLine} />
  const ended = endedBy(opened, known)
  const branchGone = ended === undefined && known !== undefined && !known.branchLocal
  const tone = ended === undefined ? "text-success-muted-foreground" : "text-warning-foreground"
  return (
    <div className="mb-3 flex flex-col gap-3">
      <div
        role="status"
        className={`flex flex-col gap-2 rounded-md border p-4 ${ended === undefined ? "border-success/30 bg-success-muted" : "border-warning/30 bg-warning-muted"}`}
      >
        <p className={`m-0 flex items-center gap-2 font-medium ${tone}`}>
          {ended === "merged" ? (
            <GitMerge aria-hidden="true" className="size-5" />
          ) : ended === "closed" ? (
            <GitPullRequestClosed aria-hidden="true" className="size-5" />
          ) : (
            <CheckCircle aria-hidden="true" className="size-5" />
          )}
          {noun.abbrev} {number} {ended === undefined ? (headline ?? "is open") : `was ${ended}`}
        </p>
        {ended !== undefined || !opened.alreadyOpen ? null : opened.changed ? (
          <p className={`m-0 text-sm ${tone}`}>
            A {noun.lower} from this branch was already open, so the commits were pushed to it
            instead of opening a new one. Its title, description and labels were left as they are.
          </p>
        ) : (
          <p className={`m-0 text-sm ${tone}`}>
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
          <p className={`m-0 text-sm [overflow-wrap:anywhere] ${tone}`}>{oneLine(opened.url)}</p>
        )}
        <p className={`m-0 text-xs ${tone}`}>Branch: {branch}</p>
      </div>
      {branchGone ? (
        <Note>
          The {branch} branch isn't in the repository, so Git Push can't add to this {noun.lower}.
        </Note>
      ) : null}
      {children}
    </div>
  )
}

function PushSummary({
  changes,
  noun,
  branch,
  oneLine,
}: {
  readonly changes: Listing<ChangesReply>
  readonly noun: string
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

const CHANGE_WORD = { created: "added", modified: "modified", deleted: "deleted" } as const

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

GitPullRequestView.shapes = [gitPullRequestShape] as const
