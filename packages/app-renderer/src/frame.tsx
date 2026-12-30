import { Effect, Exit, Fiber, Predicate, type Schema } from "effect"
import {
  AlertTriangle,
  Check,
  CheckCircle,
  ChevronDown,
  ChevronRight,
  CircleMinus,
  Copy,
  Database,
  KeyRound,
  Loader2,
  type LucideIcon,
  Square,
  XCircle,
} from "lucide-react"
import {
  createContext,
  createElement,
  Fragment,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useContext,
  useRef,
  useState,
} from "react"
import {
  type Hidden,
  type JsonViews,
  type ViewProps,
  type ViewRequest,
  variantViewKey,
  views,
} from "@runbooks/blocks/viewMap"
import {
  approvalOf,
  type BlockStatus,
  assetUrl,
  type BlockAction,
  type BlockId,
  type BlockView,
  type CanRun,
  canRunOf,
  credentialOf,
  didYouMean,
  type DocumentBlock,
  drawsChildrenWithErrors,
  fieldLabel,
  type IconName,
  ifClass,
  type Instruction,
  instructionOf,
  type LogPage,
  markedIn,
  markedOneLine,
  type NextRun,
  type OutputView,
  pageOf,
  place,
  type PlanView,
  type QuestionView,
  waitingLineOf,
  type ShownView,
  describeShowCondition,
  statusOf,
  takenInInstructionMode,
  viewDataDoesOf,
  foldedFindings,
  stripAnsi,
} from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import { useCopyToClipboard } from "@runbooks/ui/clipboard"
import type { LookedUp } from "@runbooks/ui/lookup"
import { Announced } from "./announced.tsx"
import { nextPress, numbered, useAnswerLines } from "./answerLines.ts"
import { AGENT_ASKS_TO_RUN, ApprovalRequest } from "./approvalRequest.tsx"
import { AuthView } from "./authView.tsx"
import { BlockIdBadge } from "./blockIdBadge.tsx"
import { BlockLink, frameId } from "./blockLink.tsx"
import { EarlierRunBadge } from "./earlierRunBadge.tsx"
import {
  STOPPED_LINE,
  type Entered,
  type Following,
  FollowingContext,
  formLocked,
  lineOfEntry,
  notSent,
  type Refused,
  useBlockView,
  useBlockViews,
  useFormLocked,
  useHeldRun,
  useHidden,
  useInstructionMode,
  useNextFiles,
  usePresses,
  useSessionFolder,
  useShown,
  type Asking,
} from "./following.ts"
import { FieldSlot, FieldSlots, SectionSlot } from "./fieldSlots.tsx"
import { ErrorCount, FormView, type ShownErrors } from "./formView.tsx"
import { ICONS } from "./icons.ts"
import { BLOCK_ERRORS_CLASS } from "./issues.tsx"
import { LogView, type LogViewHandle } from "./logs/logView.tsx"
import { type Look, lookOf } from "./look.ts"
import { MarkDoneButton } from "./markDoneButton.tsx"
import { useRunLog, wholeLog } from "./logs/runLog.ts"
import { InlineMarkdown, linkTarget, Markdown } from "./markdown.tsx"
import { NextFilesView, updateOffer } from "./nextFilesView.tsx"
import { filesOf, NextRunView } from "./nextRun.tsx"
import { ViewPlan } from "./plan/viewPlan.tsx"
import { ScriptChange } from "./scriptChange.tsx"
import { ScriptCode, ScriptText } from "./scriptText.tsx"
import { shortenedIn } from "./sessionFolder.ts"
import { SourceView } from "./sourceView.tsx"
import { ignoreHeldKey } from "./heldKey.ts"
import { focusUnlessTypingElsewhere } from "./lendFocus.ts"
import { tellWaiting } from "./jumps.ts"
import { WindowCommandsContext } from "./palette/windowCommands.ts"
import { ignoreRepeatedClicks } from "@runbooks/ui/repeated-clicks"
import { landOnTrust } from "./step.ts"
import { TrustAskedContext } from "./trustPrompt.tsx"
import { UNSEEN } from "./unseen.ts"
import type { SuggestAsk } from "./suggest.ts"
import { useSlow } from "./useSlow.ts"
import { need } from "./waitingWords.ts"

type Configured = Extract<DocumentBlock, { readonly _tag: "Configured" }>
type ViewOf<C extends BlockView["class"]> = Extract<BlockView, { readonly class: C }>
type Blocker = Extract<BlockStatus, { readonly _tag: "Blocked" }>["by"][number]
type Failure = Extract<BlockStatus, { readonly _tag: "Failed" }>["error"]
type TaskLabels = NonNullable<ViewOf<"task">["labels"]>
type TaskMessages = NonNullable<Extract<Configured, { readonly class: "task" }>["messages"]>
type ShowCondition = NonNullable<Extract<Configured, { readonly class: "task" }>["showWhen"]>

export const ViewsContext = createContext<JsonViews>(views)

const noSlot = (): ReactNode => null

const oneLine = (text: string) => <ScriptText text={text} oneLine />

function filled(block: DocumentBlock, shown: ShownView | undefined): DocumentBlock {
  if (shown === undefined) return block
  const { descriptionTree: written, ...unfilled } = block
  const tree = shown.description === undefined ? written : shown.descriptionTree
  const text = {
    ...(shown.title === undefined ? {} : { title: shown.title }),
    ...(shown.description === undefined ? {} : { description: shown.description }),
    ...(tree === undefined ? {} : { descriptionTree: tree }),
  }
  if (unfilled._tag !== "Configured" || shown.props === undefined) return { ...unfilled, ...text }
  const shownProps = { ...text, props: shown.props, markdown: shown.markdown ?? {} }
  return { ...unfilled, ...shownProps }
}

function markdownOf(
  block: Configured,
  runbook: string,
  session: string,
): Readonly<Record<string, ReactNode>> {
  return Object.fromEntries(
    Object.entries(block.markdown ?? {}).map(([name, tree]) => [
      name,
      <InlineMarkdown key={name} tree={tree} runbook={runbook} session={session} />,
    ]),
  )
}

function instructedIn(kind: DocumentBlock["class"]): boolean {
  switch (kind) {
    case "task":
    case "credential":
      return true
    case "form":
    case "display":
      return false
    default: {
      const unhandled: never = kind
      throw new Error(`The frame has no instruction mode for the class ${String(unhandled)}.`)
    }
  }
}

const FRAME_TEXT = {
  color: "var(--fgColor-default)",
  fontFamily: "var(--fontStack-sansSerif)",
  fontSize: "1rem",
  fontStyle: "normal",
  fontWeight: 400,
  lineHeight: 1.5,
  overflowWrap: "break-word",
  textAlign: "start",
  whiteSpace: "normal",
} as const

const FRAME_LAYER = {
  position: "relative",
  zIndex: 1,
  clipPath: "inset(0 calc(-1px * infinity) -4px)",
} as const

const FRAME_STYLE = { ...FRAME_LAYER, ...FRAME_TEXT } as const

function holdsSize(block: Configured): boolean {
  return ifClass(block, "task")?.folds?.includes("log") === true
}

function drawsItself(kind: DocumentBlock["class"]): boolean {
  switch (kind) {
    case "display":
      return true
    case "form":
    case "task":
    case "credential":
      return false
    default: {
      const unhandled: never = kind
      throw new Error(`The frame has no drawing for the class ${String(unhandled)}.`)
    }
  }
}

function drawsOwnViewAlone(kind: DocumentBlock["class"]): boolean {
  switch (kind) {
    case "display":
    case "credential":
      return true
    case "form":
    case "task":
      return false
    default: {
      const unhandled: never = kind
      throw new Error(`The frame has no view for the class ${String(unhandled)}.`)
    }
  }
}

function showsBlockersAtActions(kind: DocumentBlock["class"]): boolean {
  switch (kind) {
    case "task":
      return true
    case "display":
    case "form":
    case "credential":
      return false
    default: {
      const unhandled: never = kind
      throw new Error(`The frame has no place for the blockers of the class ${String(unhandled)}.`)
    }
  }
}

function foldsWhenDone(kind: DocumentBlock["class"]): boolean {
  switch (kind) {
    case "task":
    case "credential":
      return true
    case "form":
    case "display":
      return false
    default: {
      const unhandled: never = kind
      throw new Error(`The frame has no folding for the class ${String(unhandled)}.`)
    }
  }
}

function showWhenOf(block: Configured): ShowCondition | undefined {
  switch (block.class) {
    case "display":
    case "task":
      return block.showWhen
    case "form":
    case "credential":
      return undefined
    default: {
      const unhandled: never = block
      throw new Error(`The frame has no show condition of ${JSON.stringify(unhandled)}.`)
    }
  }
}

const withValues = (request: ViewRequest, next?: ViewRequest): Asking | undefined =>
  next?._tag === "RunBlock" && request._tag === "SetValues" && request.parts === undefined
    ? { ...next, values: request.values }
    : undefined

export function BlockFrame({
  block: written,
  runbook,
  session,
  onPage,
  children,
}: {
  readonly block: DocumentBlock
  readonly runbook: string
  readonly session: string
  readonly onPage: ReadonlySet<string>
  readonly children: ReactNode
}) {
  const shown = useShown(written.index)
  const block = filled(written, shown)
  const view = useBlockView(block.id)
  const status = statusOf(view)
  const task = ifClass(view, "task")
  const withForm = task ?? ifClass(view, "form")
  const following = useContext(FollowingContext)
  const locked = useFormLocked(block)
  const instructionMode = useInstructionMode()
  const instructed = instructionMode && instructedIn(block.class)
  const hidden = useHidden(runbook)
  const { said, refused, say, refuse, forgetSaid, forgetRefused } = useAnswerLines()
  const presses = usePresses(block)
  const [pressesSeen, setPressesSeen] = useState(presses)
  if (pressesSeen !== presses) {
    setPressesSeen(presses)
    if (presses > pressesSeen) forgetRefused()
  }
  const [revealed, setRevealed] = useState<Revealed>(NONE_LEFT)
  const [entering, setEntering] = useState<Entering>(NONE_ENTERING)
  const answeredView =
    entering.waiting === 0 &&
    (entering.answered === undefined ||
      (view?.sequence !== undefined && view.sequence >= entering.answered))
  const drawn = instructed ? undefined : shown?.nextRun
  const read = (request: Asking): Asking =>
    request._tag === "RunBlock" && drawn !== undefined
      ? { ...request, nextRunVersion: drawn.version }
      : request
  const holdBackSecondClick = (request: Asking) => {
    if (request._tag !== "SetValues") ignoreRepeatedClicks()
  }
  const sendValues = (
    target: BlockId,
    values: Entry["values"],
    parts?: Entry["parts"],
  ): Effect.Effect<Entered> =>
    Effect.suspend(() => {
      const press = nextPress()
      return Effect.tap(following.enter(target, values, parts), (entered) =>
        Effect.sync(() => {
          say(press, entered.said)
          if (entered.said === undefined) refuse(press, namesSent(values, parts), entered.refused)
        }),
      )
    })
  const sayNotSent = (values: Entry["values"], parts?: Entry["parts"]) => {
    const names = namesSent(values, parts)
    refuse(nextPress(), names, notSent(names))
  }
  const sayingAnswer = (target: BlockId, request: Asking): Effect.Effect<string | undefined> => {
    if (request._tag === "SetValues")
      return Effect.map(sendValues(target, request.values, request.parts), lineOfEntry)
    holdBackSecondClick(request)
    return Effect.suspend(() => {
      const { _tag } = request
      const press = nextPress()
      if (_tag === "RunBlock" || _tag === "CancelBlock" || _tag === "ResetBlock") forgetSaid()
      // A separate form's Submit starts it, and counts in no step's presses.
      if (_tag === "RunBlock") forgetRefused()
      const rejected = (lines: Refused) => refuse(press, [], lines)
      return Effect.tap(following.act(target, request, rejected), (line) =>
        Effect.sync(() => {
          // A stopped run's line may be there before its Cancel is answered.
          if (line !== undefined || _tag !== "CancelBlock")
            say(press, line, _tag === "RunBlock" || _tag === "AcceptNextFiles")
        }),
      )
    })
  }
  const asking = (request: Asking): Effect.Effect<string | undefined> =>
    block.id === undefined || (instructionMode && !takenInInstructionMode(request))
      ? Effect.succeed(undefined)
      : sayingAnswer(block.id, read(request))
  const ask = (request: ViewRequest): Effect.Effect<void> => Effect.asVoid(asking(request))
  /** Nothing where the run waits for input, and so isn't asked for. */
  const readied = (request: ViewRequest): Effect.Effect<string | undefined> | undefined => {
    if (request._tag === "RunBlock") {
      const held = canRunOf(view)?._tag === "NeedsInput" && answeredView
      setRevealed(held ? HELD : PRESSED)
      if (held) return undefined
    } else if (request._tag === "ResetBlock") setRevealed(NONE_LEFT)
    return asking(request)
  }
  const act = (request: ViewRequest, next?: ViewRequest) => {
    if (request._tag === "SetValues" && formLocked(following, { id: block.id }))
      return sayNotSent(request.values, request.parts)
    const sent = readied(request)
    if (sent === undefined) return
    // Both are readied at the press, so it holds back a second click before anything is answered.
    const then = next === undefined ? undefined : readied(next)
    const one = withValues(request, next)
    if (then !== undefined && one !== undefined) return void Effect.runFork(asking(one))
    Effect.runFork(
      then === undefined
        ? sent
        : Effect.flatMap(sent, (line) => (line === undefined ? then : Effect.succeed(line))),
    )
  }
  const lookup = (request: Schema.Json, done: (outcome: LookedUp) => void): (() => void) => {
    const id = block.id
    if (id === undefined) {
      done({ _tag: "Failed", said: "This block has no id, so it can't look anything up." })
      return () => {}
    }
    const fiber = Effect.runFork(
      Effect.flatMap(following.lookup(id, request), (outcome) => Effect.sync(() => done(outcome))),
    )
    return () => {
      Effect.runFork(Fiber.interrupt(fiber))
    }
  }
  const tell = (request: ViewRequest): Effect.Effect<string | undefined> =>
    block.id === undefined ? Effect.succeed(undefined) : sayingAnswer(block.id, read(request))
  const answer = (request: ViewRequest): Effect.Effect<string | undefined> => {
    if (block.id === undefined) return Effect.succeed(undefined)
    holdBackSecondClick(request)
    return following.act(block.id, request)
  }
  const cancel: Cancel | undefined =
    instructionMode && !takenInInstructionMode({ _tag: "CancelBlock" })
      ? undefined
      : (target) => {
          Effect.runFork(sayingAnswer(target, { _tag: "CancelBlock" }))
        }
  const enter = (values: Entry["values"], parts?: Entry["parts"]) => {
    const id = block.id
    if (id === undefined) return Effect.succeed(undefined)
    return Effect.suspend(() => {
      if (formLocked(following, block)) {
        sayNotSent(values, parts)
        return Effect.succeed(undefined)
      }
      setEntering((before) => ({ ...before, waiting: before.waiting + 1 }))
      return sendValues(id, values, parts).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() =>
            setEntering((before) => ({
              waiting: before.waiting - 1,
              answered: Exit.isSuccess(exit)
                ? laterOf(before.answered, exit.value.sequence)
                : before.answered,
            })),
          ),
        ),
        Effect.map((entered) => entered.sequence),
      )
    })
  }
  const foldedFor = useFoldedFor(
    block._tag === "Configured" && ifClass(block, "task")?.folds?.includes("form") === true,
    task?.status,
    task?.findings,
  )
  const formFolded = !instructed && foldedFor !== undefined
  const { id: suggestTo } = block
  const suggest =
    suggestTo === undefined || (instructionMode && !takenInInstructionMode({ _tag: "Suggest" }))
      ? undefined
      : (asked: SuggestAsk) => following.suggest(suggestTo, asked)
  const fields =
    withForm?.fields === undefined || formFolded ? null : (
      <FormView
        shownErrors={revealed._tag === "Held" ? PRESSED : revealed}
        onLeave={(name) =>
          setRevealed((before) =>
            before._tag !== "Left" || before.fields.has(name)
              ? before
              : { _tag: "Left", fields: new Set(before.fields).add(name) },
          )
        }
        fields={withForm.fields}
        locked={locked}
        sections={withForm.sections ?? []}
        sequence={withForm.sequence}
        enter={enter}
        pick={following.pickPath}
        preview={following.previewMarkdown}
        suggest={suggest}
        runbook={runbook}
        session={session}
        onPage={onPage}
      />
    )
  const id = block.id
  const onOutput =
    id === undefined || locked || runUnderWay(canRunOf(view))
      ? undefined
      : (output: Parameters<Following["enterOutput"]>[1], value: string | null) => {
          Effect.runFork(numbered(following.enterOutput(id, output, value), say))
        }
  const nextRunView = (nextRun: NextRun, typed: typeof onOutput) =>
    written._tag === "Configured" ? (
      <NextRunView
        block={written}
        nextRun={nextRun}
        blockers={view === undefined ? [] : waitingLineOf(view)}
        onPage={onPage}
        onOutput={typed}
      />
    ) : null
  const approval = approvalOf(view)
  const approving =
    approval?.action === "run" &&
    approval.nextRunVersion !== undefined &&
    approval.nextRunVersion === shown?.nextRun?.version
  const nextRun = drawn === undefined || approving ? null : nextRunView(drawn, onOutput)
  const formBlock = block._tag === "Configured" ? ifClass(block, "form") : undefined
  const nested = formBlock !== undefined && "nestedIn" in formBlock
  const drawsState =
    block._tag === "Configured" &&
    ifClass(block, "credential") !== undefined &&
    credentialOf(view) !== undefined
  const bare = block._tag === "Configured" && drawsItself(block.class)
  const done = status?._tag === "Done"
  const marks =
    instructionMode && block._tag === "Configured" && block.step && block.id !== undefined
  const marked = marks && markedIn(view, instructionMode)
  const look = marks ? (marked ? "done" : "notRun") : lookOf(status)
  const finished = instructionMode ? marked : done
  const folds =
    block._tag === "Configured" && block.autoCollapse === true && foldsWhenDone(block.class)
  const [opened, setOpened] = useOpened(done, marked, instructionMode)
  const toggleMark = (marking: BlockId) => () => {
    const toMark = !marked
    ignoreRepeatedClicks()
    Effect.runFork(numbered(following.markDone(marking, toMark), say))
  }
  const idle = status?._tag === "Idle"
  const [wasIdle, setWasIdle] = useState(idle)
  if (wasIdle !== idle) {
    setWasIdle(idle)
    if (idle) forgetSaid()
  }
  const folded =
    folds &&
    finished &&
    !opened &&
    !(approval?.action === "run" && approval.nextFilesVersion !== undefined)
  const stoppedSaid = said === STOPPED_LINE
  const saying = (
    <>
      {said === undefined ? null : (
        <p
          className="block-said"
          data-testid="block-said"
          role={stoppedSaid ? undefined : "status"}
        >
          {said}
        </p>
      )}
      {refused.length === 0 ? null : (
        // Apart from `said`, so a change there doesn't have this read out again.
        <p className="block-said" data-testid="block-refused" role="status">
          {refused.join(" ")}
        </p>
      )}
    </>
  )
  const condition = instructionMode && block._tag === "Configured" ? showWhenOf(block) : undefined
  const viewDataState =
    block._tag === "Configured" && viewDataDoesOf(block) !== undefined
      ? (shown?.viewData?._tag ?? "None")
      : undefined
  return (
    <section
      className={bare ? "block-bare" : "block-frame"}
      hidden={shown?.hidden === true && !instructionMode}
      aria-label={`<${block.tag}> block`}
      id={block.id === undefined ? undefined : frameId(block.id)}
      data-block-index={block.step || pageOf(block) !== undefined ? block.index : undefined}
      data-folded={folded}
      data-class={block.class}
      data-status={status?._tag}
      data-outcome={done ? status.outcome : undefined}
      data-look={bare ? undefined : look}
      data-completed={marked || undefined}
      data-view-data={viewDataState}
      style={FRAME_STYLE}
    >
      {nested || bare ? null : (
        <>
          <header className="block-header">
            <StatusIcon kind={block.class} icon={ifClass(block, "task")?.icon} look={look} />
            {block.title === undefined ? null : (
              <span className="block-title" data-testid="block-title">
                {oneLine(block.title)}
              </span>
            )}
          </header>
          <div className="block-corner" data-testid="block-corner">
            {marks && block.id !== undefined ? (
              <MarkDoneButton
                marked={marked}
                name={block.title ?? block.idAsWritten ?? block.id}
                onToggle={toggleMark(block.id)}
              />
            ) : null}
            {block.id === undefined ? null : <BlockIdBadge id={block.idAsWritten ?? block.id} />}
            {folds && finished ? (
              <button
                type="button"
                className="block-fold"
                aria-expanded={!folded}
                onClick={() => setOpened(folded)}
              >
                {folded ? "Open" : "Fold"}
              </button>
            ) : null}
          </div>
        </>
      )}
      {condition === undefined ? null : (
        <p className="block-condition">{`Only when ${markedOneLine(describeShowCondition(condition))}:`}</p>
      )}
      {view === undefined || approval === undefined ? null : (
        <ApprovalRequest
          key={approval.approval}
          block={view.block}
          approval={approval}
          nextRun={
            approving && shown?.nextRun !== undefined ? nextRunView(shown.nextRun, undefined) : null
          }
          switching={credentialOf(view)?._tag === "Switching"}
          noun={ifClass(view, "credential")?.targetNoun}
          say={say}
        />
      )}
      {stoppedSaid ? <Announced>{said}</Announced> : null}
      {folded ? saying : null}
      {folded ? null : (
        <>
          {bare || block.description === undefined ? null : (
            <p className="block-description" data-testid="block-description">
              {block.descriptionTree === undefined ? (
                <ScriptText text={block.description} />
              ) : (
                <InlineMarkdown tree={block.descriptionTree} runbook={runbook} session={session} />
              )}
            </p>
          )}
          {view?.filesOnDisk === undefined ? null : (
            <ScriptChange
              block={view.block}
              onDisk={view.filesOnDisk}
              onPage={onPage}
              runbook={runbook}
            />
          )}
          {task?.notices?.map((notice, index) => (
            <BlockNotice key={index} notice={notice} />
          ))}
          {block._tag === "Misconfigured" ? (
            <>
              <ul className={BLOCK_ERRORS_CLASS} aria-label="Configuration errors">
                {block.errors.map((error, index) => (
                  <li key={index}>
                    {`${place(error.location, runbook)}: `}
                    {oneLine(`${error.message}${didYouMean(error)}`)}
                  </li>
                ))}
              </ul>
              {drawsChildrenWithErrors(block.class) ? children : null}
            </>
          ) : (
            <>
              {status === undefined ||
              instructed ||
              nested ||
              drawsState ||
              (marks && done) ? null : (
                <Status
                  status={status}
                  line={view === undefined ? [] : waitingLineOf(view)}
                  blockersAtActions={showsBlockersAtActions(block.class)}
                  holdsRoom={block._tag === "Configured" && holdsSize(block)}
                  onPage={onPage}
                  words={runWords(task)}
                  message={messageOf(block, status, runbook, session)}
                  cancel={cancel}
                  kept={task?.keptOutputs === true}
                />
              )}
              {saying}
              {instructed || task?.fromEarlierRun !== true ? null : (
                <div className="block-earlier-run">
                  <EarlierRunBadge />
                </div>
              )}
              {instructed ? (
                <InstructionBody
                  instruction={instructionOf(view)}
                  fields={fields}
                  drawnAbove={
                    ifClass(block, "task") !== undefined && shown?.viewData !== undefined ? (
                      <InstructedView
                        block={block}
                        view={view}
                        act={act}
                        lookup={lookup}
                        hidden={hidden}
                        onPage={onPage}
                        runbook={runbook}
                        session={session}
                        viewData={shown.viewData}
                      />
                    ) : null
                  }
                  runbook={runbook}
                  session={session}
                >
                  {children}
                </InstructionBody>
              ) : (
                <>
                  <Body
                    block={block}
                    view={view}
                    act={act}
                    ask={ask}
                    lookup={lookup}
                    answer={answer}
                    tell={tell}
                    cancel={cancel}
                    hidden={hidden}
                    fields={fields}
                    locked={locked}
                    foldedFor={foldedFor}
                    held={
                      revealed._tag === "Held" && canRunOf(view)?._tag === "NeedsInput" ? (
                        <ErrorCount fields={withForm?.fields ?? []} />
                      ) : null
                    }
                    nextRun={nextRun}
                    instructionMode={instructionMode}
                    onPage={onPage}
                    runbook={runbook}
                    session={session}
                    viewData={shown?.viewData}
                    nextFiles={shown?.nextFiles}
                  >
                    {children}
                  </Body>
                  <Foot
                    block={block}
                    view={view}
                    runbook={runbook}
                    factsAbove={filesOf(shown?.nextRun)}
                    look={look}
                  />
                </>
              )}
            </>
          )}
        </>
      )}
    </section>
  )
}

function StatusIcon({
  kind,
  icon: named,
  look,
}: {
  readonly kind: DocumentBlock["class"]
  readonly icon: IconName | undefined
  readonly look: Look
}) {
  const icon = iconOf(kind, named, look)
  return icon === undefined
    ? null
    : createElement(icon, { className: "block-icon", "aria-hidden": "true" })
}

function iconOf(
  kind: DocumentBlock["class"],
  named: IconName | undefined,
  look: Look,
): LucideIcon | undefined {
  let idle: LucideIcon
  switch (kind) {
    case "form":
    case "display":
      return undefined
    case "task":
      if (named === undefined) return undefined
      idle = ICONS[named]
      break
    case "credential":
      idle = KeyRound
      break
    default: {
      const unhandled: never = kind
      throw new Error(`The frame has no icon for the class ${String(unhandled)}.`)
    }
  }
  switch (look) {
    case "notRun":
      return idle
    case "running":
      return Loader2
    case "done":
      return CheckCircle
    case "warning":
      return AlertTriangle
    case "failed":
      return XCircle
    case "stopped":
      return CircleMinus
    default: {
      const unhandled: never = look
      throw new Error(`The frame has no icon for the look ${String(unhandled)}.`)
    }
  }
}

function doneWords(
  status: Extract<BlockStatus, { readonly _tag: "Done" }>,
  words: TaskLabels,
): string {
  if (status.outcome === "success") return words.done ?? "Done"
  return status.exitCode === undefined
    ? (words.warning ?? "Done, with warnings")
    : `Done, with warnings: exit code ${status.exitCode} keeps the outputs, and the blocks after it can run.`
}

const failedByWhatItRan = (error: Failure): boolean =>
  error._tag === "TaskFailed" && (error.exitCode !== undefined || error.verdict === true)

function messagePropFor(messages: TaskMessages, status: BlockStatus): string | undefined {
  switch (status._tag) {
    case "Running":
      return messages.running
    case "Done":
      return status.outcome === "success" ? messages.success : messages.warning
    case "Failed":
      return failedByWhatItRan(status.error) ? messages.failure : undefined
    case "Idle":
    case "Blocked":
    case "NeedsInput":
    case "Misconfigured":
      return undefined
    default: {
      const unhandled: never = status
      throw new Error(`The frame has no message for the status ${JSON.stringify(unhandled)}.`)
    }
  }
}

function messageOf(
  block: Configured,
  status: BlockStatus,
  runbook: string,
  session: string,
): ReactNode | undefined {
  const messages = ifClass(block, "task")?.messages
  const prop = messages === undefined ? undefined : messagePropFor(messages, status)
  const { props } = block
  if (prop === undefined || !Predicate.isObjectOrArray(props)) return undefined
  const text = new Map(Object.entries(props)).get(prop)
  if (typeof text !== "string" || text.trim() === "") return undefined
  const tree = block.markdown?.[prop]
  return tree === undefined ? (
    <ScriptText text={text} />
  ) : (
    <InlineMarkdown tree={tree} runbook={runbook} session={session} />
  )
}

function Status({
  status,
  line,
  blockersAtActions,
  holdsRoom,
  onPage,
  words,
  message,
  cancel,
  kept,
}: {
  readonly status: BlockStatus
  readonly line: ReadonlyArray<Blocker>
  readonly blockersAtActions: boolean
  readonly holdsRoom: boolean
  readonly onPage: ReadonlySet<string>
  readonly words: TaskLabels
  readonly message: ReactNode | undefined
  readonly cancel: Cancel | undefined
  readonly kept: boolean
}) {
  const live = holdsRoom ? ({ "aria-live": "polite" } as const) : {}
  const held = holdsRoom ? (
    <p className="block-status" data-testid="block-status" {...live}>
      {"\u00a0"}
    </p>
  ) : null
  switch (status._tag) {
    case "Idle":
    case "NeedsInput":
    case "Blocked":
      return blockersAtActions || line.length === 0 ? (
        held
      ) : (
        <Blockers by={line} onPage={onPage} cancel={cancel} />
      )
    case "Running":
      return (
        <p className="block-status" data-testid="block-status" {...live}>
          {message ?? `${words.running}...`}
        </p>
      )
    case "Done":
      return (
        <p className="block-status" data-testid="block-status" {...live}>
          {message ?? doneWords(status, words)}
        </p>
      )
    case "Failed":
      return (
        <p className="block-status" data-testid="block-status" {...live}>
          {message ??
            (failedByWhatItRan(status.error) ? words.failure : undefined) ??
            failure(status.error, kept, onPage)}
        </p>
      )
    case "Misconfigured":
      return (
        <p className="block-status" data-testid="block-status">
          Its configuration has errors, so it doesn't run.
        </p>
      )
    default: {
      const unhandled: never = status
      throw new Error(`The frame has no words for the status ${JSON.stringify(unhandled)}.`)
    }
  }
}

function failure(error: Failure, kept: boolean, onPage: ReadonlySet<string>): ReactNode {
  switch (error._tag) {
    case "TaskFailed":
      return error.credential === undefined
        ? failed(error.message)
        : credentialFailure(error.message, error.credential, onPage)
    case "PathOutsideRoot":
    case "CredentialError":
      return failed(error.message)
    case "TaskCancelled":
      return kept
        ? "Stopped. It may already have changed things. Steps that read its outputs still get the earlier ones."
        : "Stopped. It may already have changed things."
    case "TaskTimedOut":
      return `Timed out after ${Math.round(error.afterMillis / 1000)} seconds`
    case "PropError":
      return failed(error.message, error.prop)
    case "TaskBlocked":
      return `Failed: it was blocked by ${error.by.join(", ")}`
    default: {
      const unhandled: never = error
      throw new Error(`The frame has no words for the failure ${JSON.stringify(unhandled)}.`)
    }
  }
}

function failed(message: string, prop?: string): ReactNode {
  return (
    <>
      {prop === undefined ? "Failed: " : `Failed: \`${prop}\` `}
      <ScriptText text={message} />
    </>
  )
}

function credentialFailure(
  message: string,
  credential: NonNullable<Extract<Failure, { readonly _tag: "TaskFailed" }>["credential"]>,
  onPage: ReadonlySet<string>,
): ReactNode {
  return (
    <>
      {failed(message)}
      {" It relies on "}
      <BlockLink block={credential.block} onPage={onPage} />.
    </>
  )
}

function alone(runsAlone: Extract<Blocker, { readonly _tag: "Exclusive" }>["runsAlone"]): string {
  switch (runsAlone) {
    case "running":
      return "it"
    case "waiting":
      return "this block"
    default: {
      const unhandled: never = runsAlone
      throw new Error(`The frame has no words for ${String(unhandled)} running alone.`)
    }
  }
}

function BlockNotice({
  notice,
}: {
  readonly notice: NonNullable<ViewOf<"task">["notices"]>[number]
}) {
  return (
    <>
      <Announced>
        <p>{notice.heading}</p>
        <p>{notice.message}</p>
      </Announced>
      <section className="block-notice" aria-label={notice.heading}>
        <AlertTriangle aria-hidden="true" />
        <div>
          <p className="block-notice-heading">{notice.heading}</p>
          <p className="block-notice-message">{notice.message}</p>
        </div>
      </section>
    </>
  )
}

interface Waiting {
  readonly key: string
  readonly block: BlockView["block"]
  readonly reason: ReactNode
}

type Cancel = (block: BlockView["block"]) => void

function useHeldBehind(view: ViewOf<"task"> | undefined): ReadonlyArray<BlockId> | undefined {
  const held = useHeldRun(view?.block)
  const offered = readyUnchecked(canRunOf(view))
  const slow = useSlow(offered && held !== undefined)
  return slow && offered ? held : undefined
}

const readyUnchecked = (canRun: CanRun | undefined): boolean =>
  canRun?._tag === "Ready" && canRun.checking === undefined

function takesPress(canRun: CanRun | undefined): boolean {
  switch (canRun?._tag) {
    case "Ready":
    case "NeedsInput":
      return true
    case "Blocked":
    case "Starting":
    case "Running":
    case "AlreadyDone":
    case "Hidden":
    case "Misconfigured":
    case undefined:
      return false
    default: {
      const unhandled: never = canRun
      throw new Error(`The frame has no button for ${JSON.stringify(unhandled)}.`)
    }
  }
}

function checkingOf(canRun: CanRun | undefined): ReadonlyArray<BlockId> | undefined {
  switch (canRun?._tag) {
    case "Starting":
      return canRun.checking
    case "Ready":
    case "NeedsInput":
    case "Blocked":
    case "Running":
    case "AlreadyDone":
    case "Hidden":
    case "Misconfigured":
    case undefined:
      return undefined
    default: {
      const unhandled: never = canRun
      throw new Error(`The frame has no check for ${JSON.stringify(unhandled)}.`)
    }
  }
}

function runUnderWay(canRun: CanRun | undefined): boolean {
  switch (canRun?._tag) {
    case "Running":
    case "Starting":
      return true
    case "Ready":
      return canRun.checking !== undefined
    case "NeedsInput":
    case "Blocked":
    case "AlreadyDone":
    case "Hidden":
    case "Misconfigured":
    case undefined:
      return false
    default: {
      const unhandled: never = canRun
      throw new Error(`The frame has no lock for ${JSON.stringify(unhandled)}.`)
    }
  }
}

function TaskWaits({
  view,
  heldBy = [],
  onPage,
  cancel,
}: {
  readonly view: ViewOf<"task">
  readonly heldBy: ReadonlyArray<BlockId> | undefined
  readonly onPage: ReadonlySet<string>
  readonly cancel: Cancel | undefined
}) {
  const checking = checkingOf(view.canRun)
  const agentChecking = view.canRun._tag === "Ready" ? view.canRun.checking : undefined
  const slow = useSlow(checking !== undefined || agentChecking !== undefined)
  const quiet = view.status._tag === "Done" && view.canRun._tag === "Blocked" && heldBy.length === 0
  const by = waitingLineOf(view).filter(
    ({ _tag }) => !quiet || (_tag !== "Exclusive" && _tag !== "Untrusted"),
  )
  const added = heldBy
    .filter(
      (signIn) =>
        !by.some(
          (one) => one._tag === "WaitingFor" && one.block === signIn && one.capability === "env",
        ),
    )
    .map((block): Blocker => ({ _tag: "WaitingFor", block, capability: "env" }))
  return (
    <>
      <Blockers
        by={[...by, ...added]}
        quiet={quiet}
        checking={slow ? checking : undefined}
        onPage={onPage}
        cancel={cancel}
      />
      {slow && agentChecking !== undefined ? (
        <AgentCheckLine checking={agentChecking} onPage={onPage} />
      ) : null}
    </>
  )
}

const signInList = new Intl.ListFormat("en-GB", { type: "conjunction" })

function AgentCheckLine({
  checking,
  onPage,
}: {
  readonly checking: ReadonlyArray<BlockId>
  readonly onPage: ReadonlySet<string>
}) {
  const [heard] = useState(checking)
  return (
    <>
      <Announced>
        <p>{`${AGENT_ASKS_TO_RUN} Checking ${signInList.format(heard)} first.`}</p>
      </Announced>
      <div className="block-blockers" data-testid="block-blockers">
        <AlertTriangle aria-hidden="true" />
        <div>
          <p>
            {`${AGENT_ASKS_TO_RUN} Checking `}
            {signInList
              .formatToParts(checking)
              .map(({ type, value }) =>
                type === "element" ? (
                  <BlockLink key={value} block={value} onPage={onPage} />
                ) : (
                  value
                ),
              )}
            {" first."}
          </p>
        </div>
      </div>
    </>
  )
}

/** Says the sign-ins checked when it appears: the list getting shorter isn't news. */
function CheckHeard({ checking }: { readonly checking: ReadonlyArray<BlockId> }) {
  const [heard] = useState(checking)
  return (
    <Announced>
      {heard.map((block) => (
        <p key={block}>{`Waiting for ${block}, which is being checked.`}</p>
      ))}
    </Announced>
  )
}

function Blockers({
  by,
  quiet = false,
  checking = [],
  onPage,
  cancel,
}: {
  readonly checking?: ReadonlyArray<BlockId> | undefined
  readonly by: ReadonlyArray<Blocker>
  readonly quiet?: boolean
  readonly onPage: ReadonlySet<string>
  readonly cancel?: Cancel | undefined
}) {
  const asked = useContext(TrustAskedContext)
  const commands = useContext(WindowCommandsContext)
  const blockViews = useBlockViews()
  let untrusted = false
  const waiting: Waiting[] = []
  const values: Waiting[] = []
  const formWaits = new Set<BlockId>()
  const unsubmitted: Array<BlockView["block"]> = []
  for (const blocker of by)
    switch (blocker._tag) {
      case "Untrusted":
        untrusted = true
        break
      case "WaitingFor": {
        const { block, capability } = blocker
        if (capability === "values") {
          const waited = waitedByForm(blockViews.get(block))
          if (waited === undefined)
            values.push({
              key: `${block} ${capability}`,
              block,
              reason: <ValuesWaited block={block} onPage={onPage} />,
            })
          else for (const each of waited) formWaits.add(each)
        } else waiting.push({ key: `${block} ${capability}`, block, reason: need(capability) })
        break
      }
      case "Unsubmitted":
        unsubmitted.push(blocker.block)
        break
      case "EmptyInput": {
        const { block, input } = blocker
        values.push({
          key: `${block} input ${input}`,
          block,
          reason: (
            <>
              <code>{oneLine(fieldLabel(input))}</code> in{" "}
              <BlockLink block={block} onPage={onPage} />
            </>
          ),
        })
        break
      }
      case "TargetUnreachable": {
        const { block, role } = blocker
        waiting.push({
          key: `${block} target ${role}`,
          block,
          reason: <TargetWaited blocker={blocker} />,
        })
        break
      }
      case "Exclusive": {
        const { block, runsAlone } = blocker
        waiting.push({
          key: `${block} running`,
          block,
          reason: `to finish: ${alone(runsAlone)} runs alone`,
        })
        break
      }
      default: {
        const unhandled: never = blocker
        throw new Error(`The frame has no words for the blocker ${JSON.stringify(unhandled)}.`)
      }
    }
  const named = new Set([...waiting.map(({ block }) => block), ...checking])
  for (const block of formWaits)
    if (!named.has(block)) waiting.push({ key: `${block} run`, block, reason: need("run") })
  const asksForTrust = untrusted && asked
  const waits = waiting.length > 0 || checking.length > 0
  if (!asksForTrust && values.length === 0 && unsubmitted.length === 0 && !waits) return null
  const strip = (
    <div className="block-blockers" data-testid="block-blockers" data-quiet={quiet || undefined}>
      <AlertTriangle aria-hidden="true" />
      <div>
        {quiet ? <p>{"It can't run again yet."}</p> : null}
        {asksForTrust ? (
          <p>
            {"Nothing runs until you trust this runbook. "}
            <button
              type="button"
              className="trust-link"
              onClick={(event) => {
                ignoreHeldKey()
                ignoreRepeatedClicks()
                tellWaiting(event.currentTarget)
                landOnTrust({ files: commands?.published.get().files })
              }}
            >
              Go to the trust notice
            </button>
          </p>
        ) : null}
        {values.length === 0 ? null : (
          <>
            <p>Waiting for input values:</p>
            <ul>
              {values.map(({ key, reason }) => (
                <li key={key}>{reason}</li>
              ))}
            </ul>
            <p className="block-blockers-hint">Fill them in to run this block.</p>
          </>
        )}
        {unsubmitted.length === 0 ? null : unsubmitted.length === 1 ? (
          <p>
            <BlockLink block={unsubmitted[0]!} onPage={onPage} />
            {" has changes that aren't submitted. Submit it first, or change it back."}
          </p>
        ) : (
          <>
            <p>These forms have changes that aren't submitted:</p>
            <ul>
              {unsubmitted.map((block) => (
                <li key={block}>
                  <BlockLink block={block} onPage={onPage} />
                </li>
              ))}
            </ul>
            <p className="block-blockers-hint">Submit them first, or change them back.</p>
          </>
        )}
        {!waits ? null : (
          <>
            <p>Waiting for:</p>
            <ul>
              {waiting.map(({ key, block, reason }) => (
                <li key={key}>
                  <BlockLink block={block} onPage={onPage} /> {reason}
                  {cancel === undefined ? null : <CancelWaited block={block} cancel={cancel} />}
                </li>
              ))}
              {checking.map((block) => (
                <li key={`${block} checked`}>
                  <BlockLink block={block} onPage={onPage} />
                  {", which is being checked"}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  )
  return (
    <>
      {checking.length === 0 ? null : <CheckHeard checking={checking} />}
      {strip}
    </>
  )
}

function waitedByForm(view: BlockView | undefined): ReadonlyArray<BlockId> | undefined {
  const fields = (ifClass(view, "task") ?? ifClass(view, "form"))?.fields ?? []
  const waited = new Set<BlockId>()
  for (const field of fields) {
    const states = (field.parts ?? []).flatMap(({ key = [], value }) =>
      [...key, ...value].flatMap((piece) => (piece._tag === "Part" ? [piece.state] : [])),
    )
    if (field.error !== undefined || states.some(({ _tag }) => _tag === "Rendering"))
      return undefined
    if (field.unresolved.length === 0) continue
    const parts = states.flatMap((state) => (state._tag === "Waiting" ? [state] : []))
    const options = field.optionsWaitFor ?? []
    const shown =
      new Set(parts.map(({ block: source, key }) => `${source} ${key}`)).size + options.length
    if (field.unresolved.length > shown) return undefined
    for (const source of [...parts.map((part) => part.block), ...options]) waited.add(source)
  }
  return waited.size === 0 ? undefined : Array.from(waited)
}

function ValuesWaited({
  block,
  onPage,
}: {
  readonly block: BlockView["block"]
  readonly onPage: ReadonlySet<string>
}) {
  const status = statusOf(useBlockView(block))
  const fields = status?._tag === "NeedsInput" ? status.fields : []
  const link = <BlockLink block={block} onPage={onPage} />
  if (fields.length === 0) return link
  return (
    <>
      {fields.map((field, index) => (
        <Fragment key={field}>
          {index === 0 ? null : ", "}
          <code>{oneLine(fieldLabel(field))}</code>
        </Fragment>
      ))}
      {" in "}
      {link}
    </>
  )
}

function TargetWaited({
  blocker: { role, label, noun, why },
}: {
  readonly blocker: Extract<Blocker, { readonly _tag: "TargetUnreachable" }>
}) {
  return `to reach the ${label ?? role} ${noun ?? "target"}${why === undefined ? "" : `, ${why}`}`
}

function CancelWaited({
  block,
  cancel,
}: {
  readonly block: BlockView["block"]
  readonly cancel: Cancel
}) {
  const offered = useBlockView(block)?.actions.includes("cancel") === true
  if (!offered) return null
  return (
    <>
      {" "}
      <Button type="button" {...OUTLINE} className={RED} onClick={() => cancel(block)}>
        {`Cancel ${block}`}
      </Button>
    </>
  )
}

function Foot({
  block,
  view,
  runbook,
  factsAbove,
  look,
}: {
  readonly block: Configured
  readonly view: BlockView | undefined
  readonly runbook: string
  readonly factsAbove: ReadonlySet<string>
  readonly look: Look
}) {
  const { id } = block
  const logs = useRef<LogViewHandle>(null)
  const taskBlock = ifClass(block, "task")
  const scriptFiles = taskBlock?.scriptFiles ?? []
  const task = taskBlock === undefined ? undefined : ifClass(view, "task")
  const log =
    task !== undefined &&
    (taskBlock?.effects.includes("process") === true || (task.log?.total ?? 0) > 0)
  if (task === undefined && (id === undefined || scriptFiles.length === 0)) return null
  const quiet = holdsSize(block)
  return (
    <div className="block-foot" data-testid="block-foot" data-panel-tone={PANEL_TONES[look]}>
      {log && task?.plan !== undefined ? (
        <FootPlan block={task.block} page={task.log} plan={task.plan} logs={logs} />
      ) : null}
      {log && task !== undefined ? (
        <LogView
          ref={logs}
          block={task.block}
          idAsWritten={block.idAsWritten}
          page={task.log}
          status={task.status}
          runbook={runbook}
          stayClosed={quiet}
        />
      ) : null}
      {task === undefined ? null : (
        <Outputs
          outputs={task.outputs}
          startsFolded={taskBlock?.folds?.includes("outputs") === true}
          holdsRoom={quiet}
          fromEarlierRun={task.fromEarlierRun === true}
        />
      )}
      {id === undefined
        ? null
        : scriptFiles.map((path) => (
            <SourceView key={path} block={id} path={path} factsAbove={factsAbove.has(path)} />
          ))}
    </div>
  )
}

function FootPlan({
  block,
  page,
  plan,
  logs,
}: {
  readonly block: BlockView["block"]
  readonly page: LogPage | undefined
  readonly plan: PlanView
  readonly logs: RefObject<LogViewHandle | null>
}) {
  const whole = useRunLog(block, true)
  const shown = page === undefined ? undefined : (wholeLog(whole, page) ?? page)
  return (
    <ViewPlan
      plan={plan}
      logHas={(text) => shown?.lines.some((line) => stripAnsi(line.text).includes(text)) === true}
      onShowInLogs={(unit) => logs.current?.showLinesWith(`[${unit}]`)}
    />
  )
}

function useFoldedFor(
  foldsForm: boolean,
  status: BlockStatus | undefined,
  findings: Schema.Json | undefined,
): Schema.Json | undefined {
  const [held, setHeld] = useState<Schema.Json | undefined>(undefined)
  const passed = foldsForm ? foldedFindings(status, findings) : undefined
  const foldedFor = passed ?? (status?._tag === "Running" ? held : undefined)
  if (foldedFor !== held) setHeld(foldedFor)
  return foldedFor
}

function useOpenedSince(done: boolean) {
  const [opened, setOpened] = useState(false)
  const [wasDone, setWasDone] = useState(done)
  if (wasDone !== done) {
    setWasDone(done)
    setOpened(false)
  }
  return [opened, setOpened] as const
}

function useOpened(done: boolean, marked: boolean, instructionMode: boolean) {
  const afterRun = useOpenedSince(done)
  const afterMark = useOpenedSince(marked)
  return instructionMode ? afterMark : afterRun
}

function Body({
  block,
  view,
  act,
  ask,
  lookup,
  answer,
  tell,
  cancel,
  hidden,
  fields,
  locked,
  foldedFor,
  held,
  nextRun,
  instructionMode,
  onPage,
  runbook,
  session,
  viewData,
  nextFiles,
  children,
}: {
  readonly block: Configured
  readonly view: BlockView | undefined
  readonly act: (request: ViewRequest) => void
  readonly ask: (request: ViewRequest) => Effect.Effect<void>
  readonly lookup: ViewProps<Schema.Json>["lookup"]
  readonly answer: (request: ViewRequest) => Effect.Effect<string | undefined>
  readonly tell: (request: ViewRequest) => Effect.Effect<string | undefined>
  readonly cancel: Cancel | undefined
  readonly hidden: Hidden
  readonly fields: ReactNode
  readonly locked: boolean
  readonly foldedFor: Schema.Json | undefined
  readonly held: ReactNode
  readonly nextRun: ReactNode
  readonly instructionMode: boolean
  readonly onPage: ReadonlySet<string>
  readonly runbook: string
  readonly session: string
  readonly viewData: ShownView["viewData"]
  readonly nextFiles: ShownView["nextFiles"]
  readonly children: ReactNode
}) {
  const drawn = useContext(ViewsContext)
  const following = useContext(FollowingContext)
  const Own = drawn[variantViewKey(block)] ?? drawn[block.block]
  const sessionFolder = useSessionFolder()
  const task = ifClass(view, "task")
  const heldBy = useHeldBehind(task)
  const assetOf = (url: string) => assetUrl(url, session)
  const blockersOf = (by: ReadonlyArray<Blocker>) => (
    <Blockers by={by} onPage={onPage} cancel={cancel} />
  )
  const slotOf: ViewProps<Schema.Json>["slot"] = (field, { node, placeholder, options }) => (
    <FieldSlot
      field={field}
      {...(node === undefined ? {} : { node })}
      {...(placeholder === undefined ? {} : { placeholder })}
      {...(options === undefined ? {} : { options })}
    />
  )
  const sectionSlotOf: ViewProps<Schema.Json>["sectionSlot"] = (section, { node }) => (
    <SectionSlot section={section} {...(node === undefined ? {} : { node })} />
  )
  if (Own !== undefined && drawsOwnViewAlone(block.class) && block.props !== undefined)
    return (
      <div className="block-body">
        <Own
          props={block.props}
          markdown={markdownOf(block, runbook, session)}
          status={statusOf(view)}
          act={act}
          lookup={lookup}
          slot={noSlot}
          sectionSlot={noSlot}
          hidden={hidden}
          assetUrl={assetOf}
          blockers={blockersOf}
          oneLine={oneLine}
          instructionMode={instructionMode}
          {...(sessionFolder === undefined ? {} : { sessionFolder })}
          {...(viewData === undefined ? {} : { viewData })}
        >
          {children}
        </Own>
      </div>
    )
  const form = ifClass(view, "form")
  const ownFields = form?.fields ?? task?.fields
  const findings = task?.findings ?? foldedFor
  const own =
    Own === undefined ? (
      children
    ) : (
      <Own
        props={block.props ?? {}}
        markdown={markdownOf(block, runbook, session)}
        status={statusOf(view)}
        act={act}
        lookup={lookup}
        slot={slotOf}
        sectionSlot={sectionSlotOf}
        hidden={hidden}
        assetUrl={assetOf}
        blockers={blockersOf}
        oneLine={oneLine}
        instructionMode={instructionMode}
        {...(sessionFolder === undefined ? {} : { sessionFolder })}
        {...(viewData === undefined ? {} : { viewData })}
        {...(ownFields === undefined ? {} : { fields: ownFields })}
        locked={locked}
        {...(findings === undefined ? {} : { findings })}
      >
        {children}
      </Own>
    )
  switch (block.class) {
    case "task": {
      return (
        <FieldSlots>
          <div className="block-body">
            {own}
            {fields}
            {nextRun}
            <TaskView
              view={
                task === undefined || heldBy === undefined
                  ? task
                  : {
                      ...task,
                      canRun: { _tag: "Starting" },
                      actions: [...task.actions, "cancel"],
                    }
              }
              blockers={
                task === undefined ? null : (
                  <TaskWaits view={task} heldBy={heldBy} onPage={onPage} cancel={cancel} />
                )
              }
              row={
                task?.fields === undefined
                  ? { _tag: "script", runsProcess: block.effects.includes("process") }
                  : { _tag: "ownForm", folded: foldedFor !== undefined }
              }
              act={act}
              tell={tell}
              run={runLabel(task, nextFiles)}
              nextFiles={nextFiles}
            />
            {held}
          </div>
        </FieldSlots>
      )
    }
    case "display":
      return <div className="block-body">{children}</div>
    case "form": {
      const setByView = form === undefined ? undefined : outputsSetByView(form)
      return (
        <FieldSlots>
          <div className="block-body">
            {own}
            {setByView === undefined ? fields : <Outputs outputs={setByView} />}
            {instructionMode ||
            form === undefined ||
            "nestedIn" in block ||
            setByView !== undefined ? null : (
              <>
                <Actions buttons={buttonsFor(form, { _tag: "form" }, FORM_WORDS)} act={act} />
                {held}
              </>
            )}
          </div>
        </FieldSlots>
      )
    }
    case "credential": {
      const credential = ifClass(view, "credential")
      return (
        <div className="block-body">
          {children}
          <AuthView
            state={credential?.credential}
            takes={credential?.credentialActions ?? []}
            noun={credential?.targetNoun}
            signingOut={credential?.signingOut}
            act={ask}
            ask={answer}
            pickPath={following.pickPath}
            block={block.id}
            onPage={onPage}
          />
          {credential === undefined ? null : <Outputs outputs={credential.outputs} />}
        </div>
      )
    }
    default: {
      const unhandled: never = block
      throw new Error(`The frame has no body for ${JSON.stringify(unhandled)}.`)
    }
  }
}

function outputsSetByView(form: ViewOf<"form">): Readonly<Record<string, OutputView>> | undefined {
  const { fields } = form
  if (fields === undefined || fields.length === 0 || fields.some((one) => one.readOnly !== "view"))
    return undefined
  if (form.status._tag === "Idle") return {}
  return Object.fromEntries(
    fields.flatMap(({ name, value }): Array<[string, OutputView]> => {
      if (value === undefined) return []
      if (value._tag === "Hidden") return [[name, value]]
      return typeof value.value === "string" ? [[name, { _tag: "Shown", value: value.value }]] : []
    }),
  )
}

type Revealed = ShownErrors | { readonly _tag: "Held" }

const NONE_LEFT: Revealed = { _tag: "Left", fields: new Set() }
const PRESSED = { _tag: "All" } as const satisfies ShownErrors
const HELD: Revealed = { _tag: "Held" }

type Sequence = NonNullable<BlockView["sequence"]>

type Entry = Extract<ViewRequest, { readonly _tag: "SetValues" }>

const namesSent = (values: Entry["values"], parts: Entry["parts"]): ReadonlyArray<string> => [
  ...Object.keys(values),
  ...Object.keys(parts ?? {}),
]

interface Entering {
  readonly waiting: number
  readonly answered: Sequence | undefined
}

const NONE_ENTERING: Entering = { waiting: 0, answered: undefined }

const laterOf = (one: Sequence | undefined, other: Sequence | undefined): Sequence | undefined =>
  one === undefined ? other : other === undefined ? one : Math.max(one, other)

interface Action {
  readonly label: string
  readonly request: ViewRequest
  readonly look: ButtonLook
  readonly off: boolean
}

function runButtonFor(
  button: Action,
  offer: ReturnType<typeof updateOffer>,
): ReadonlyArray<Action> {
  if (button.request._tag !== "RunBlock") return [button]
  switch (offer._tag) {
    case "Run":
      return [button]
    case "Waiting":
      return [{ ...button, off: true }]
    case "Nothing":
      return []
    default: {
      const unhandled: never = offer
      throw new Error(`The task view has no button for ${JSON.stringify(unhandled)}.`)
    }
  }
}

const RUN_WORDS: TaskLabels = { run: "Run", running: "Running" }

const PANEL_TONES: Readonly<Record<Look, "success" | "warn" | "fail" | undefined>> = {
  notRun: undefined,
  running: undefined,
  done: "success",
  warning: "warn",
  failed: "fail",
  stopped: undefined,
}

function runWords(view: ViewOf<"task"> | undefined): TaskLabels {
  return view?.labels ?? RUN_WORDS
}

const hasEnded = (view: ViewOf<"task"> | undefined): boolean =>
  view?.status._tag === "Done" || view?.status._tag === "Failed"

function runLabel(view: ViewOf<"task"> | undefined, nextFiles: ShownView["nextFiles"]): string {
  const words = runWords(view)
  return hasEnded(view) || nextFiles !== undefined ? (words.again ?? words.run) : words.run
}

interface ButtonWords {
  readonly run: string
  readonly reset: string | undefined
}

const FORM_WORDS: ButtonWords = { run: "Submit", reset: "Undo Submit" }

type ActionRow =
  | { readonly _tag: "script"; readonly runsProcess: boolean }
  | { readonly _tag: "ownForm"; readonly folded: boolean }
  | { readonly _tag: "form" }

const OUTLINE: ButtonLook = { variant: "outline", size: "sm" }

const QUIET: ButtonLook = {
  variant: "ghost",
  size: "sm",
  className: "text-muted-foreground hover:text-foreground",
}

const RED =
  "text-destructive hover:text-destructive hover:bg-destructive-muted disabled:text-muted-foreground disabled:hover:bg-transparent"

function buttonOf(action: BlockAction): "run" | "cancel" | "reset" | undefined {
  switch (action) {
    case "run":
    case "cancel":
    case "reset":
      return action
    case "setValues":
    case "confirmValues":
    case "credential":
      return undefined
    default: {
      const unhandled: never = action
      throw new Error(`The frame has no button for ${String(unhandled)}.`)
    }
  }
}

export function buttonsFor(
  {
    actions,
    canRun,
    status,
    labels,
  }: Pick<ViewOf<"form" | "task">, "actions" | "canRun" | "status"> &
    Pick<ViewOf<"task">, "labels">,
  row: ActionRow,
  words: ButtonWords,
): ReadonlyArray<Action> {
  const offered = new Set(actions.map(buttonOf))
  const run = (look: ButtonLook): Action => ({
    label: words.run,
    request: { _tag: "RunBlock" },
    look: labels?.size === undefined ? look : { ...look, size: labels.size },
    off: !takesPress(canRun),
  })
  const reset = (look: ButtonLook, shown = true): ReadonlyArray<Action> =>
    shown && words.reset !== undefined && offered.has("reset")
      ? [{ label: words.reset, request: { _tag: "ResetBlock" }, look, off: false }]
      : []
  const stop = (label: string, icon?: LucideIcon): Action => ({
    label,
    request: { _tag: "CancelBlock" },
    look: { ...OUTLINE, className: RED, ...(icon === undefined ? {} : { icon }) },
    off: !offered.has("cancel"),
  })
  switch (row._tag) {
    case "script":
      return [
        run(OUTLINE),
        ...(row.runsProcess || offered.has("cancel") ? [stop("Stop", Square)] : []),
        ...reset(QUIET, status._tag === "Done" || status._tag === "Failed"),
      ]
    case "ownForm": {
      const startOver = reset(OUTLINE, status._tag === "Done")
      return [
        ...(startOver.length > 0 || row.folded
          ? startOver
          : [run({ variant: "default", size: "sm" })]),
        ...(offered.has("cancel") ? [stop("Cancel")] : []),
      ]
    }
    case "form":
      return [run({ variant: "default", size: "default" }), ...reset(OUTLINE)]
    default: {
      const unhandled: never = row
      throw new Error(`The frame has no action row ${JSON.stringify(unhandled)}.`)
    }
  }
}

function Actions({
  buttons,
  act,
}: {
  readonly buttons: ReadonlyArray<Action>
  readonly act: (request: ViewRequest) => void
}) {
  if (buttons.length === 0) return null
  return (
    <div className="block-actions" data-testid="block-actions">
      {buttons.map(({ label, request, look: { icon, ...look }, off }) => (
        <Button key={label} type="button" {...look} disabled={off} onClick={() => act(request)}>
          {icon === undefined ? null : createElement(icon, { "aria-hidden": "true" })}
          {label}
        </Button>
      ))}
    </div>
  )
}

interface ButtonLook {
  readonly variant: "default" | "outline" | "ghost"
  readonly size: "default" | "sm"
  readonly className?: string
  readonly icon?: LucideIcon
}

function TaskView({
  view,
  blockers,
  row,
  act,
  tell,
  run,
  nextFiles,
}: {
  readonly view: ViewOf<"task"> | undefined
  readonly blockers: ReactNode
  readonly row: ActionRow
  readonly act: (request: ViewRequest) => void
  readonly tell: (request: ViewRequest) => Effect.Effect<string | undefined>
  readonly run: string
  readonly nextFiles: ShownView["nextFiles"]
}) {
  const read = useNextFiles(view?.block, nextFiles)
  const offer = updateOffer(nextFiles, read, hasEnded(view))
  const buttons =
    view === undefined || view.question !== undefined
      ? []
      : buttonsFor(view, row, { run, reset: view.labels?.reset }).flatMap((button) =>
          runButtonFor(button, offer),
        )
  const runDrawn = buttons.some(({ request }) => request._tag === "RunBlock")
  return (
    <>
      <NextFilesView
        block={view?.block}
        written={
          view?.files === undefined
            ? undefined
            : {
                files: view.files.filter(({ change }) => change !== "deleted").length,
                removed: view.files.filter(({ change }) => change === "deleted").length,
                truncated: view.filesTruncated === true,
                firstFile: view.files[0]?.path,
              }
        }
        state={nextFiles}
        shown={read}
        act={act}
      />
      {hasEnded(view) && !runDrawn && view?.canRun._tag === "Blocked" ? null : blockers}
      {view === undefined ? null : view.question === undefined ? (
        <Actions buttons={buttons} act={act} />
      ) : (
        <BlockQuestion
          key={`${view.question.origin} ${view.question.subject}`}
          question={view.question}
          tell={tell}
        />
      )}
    </>
  )
}

const orList = (labels: ReadonlyArray<string>) =>
  labels.length < 2 ? labels.join("") : `${labels.slice(0, -1).join(", ")} or ${labels.at(-1)}`

function BlockQuestion({
  question: { subject, subjectLabel, heading, message, choices, origin },
  tell,
}: {
  readonly question: QuestionView
  readonly tell: (request: ViewRequest) => Effect.Effect<string | undefined>
}) {
  const [answering, setAnswering] = useState<"open" | "asking" | "taken">("open")
  const off = answering !== "open"
  const send = (request: ViewRequest) => {
    setAnswering("asking")
    Effect.runFork(
      Effect.flatMap(tell(request), (line) =>
        Effect.sync(() => setAnswering(line === undefined ? "taken" : "open")),
      ),
    )
  }
  const cancel = () => send({ _tag: "CancelBlock", subject })
  const escape = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return
    event.preventDefault()
    cancel()
  }
  const agentAsks =
    origin === "agent"
      ? `${AGENT_ASKS_TO_RUN} ${orList(choices.map(({ label }) => label))} approves its run, which runs on this machine with your credentials. Cancel denies it.`
      : undefined
  return (
    <>
      <Announced>
        <p>{heading}</p>
        {agentAsks === undefined ? null : <p>{agentAsks}</p>}
        <p>{subjectLabel ?? subject}</p>
        <p>{message}</p>
      </Announced>
      <section className="block-question" aria-label={heading}>
        <AlertTriangle aria-hidden="true" />
        <div>
          <p>
            <strong>{heading}</strong>
          </p>
          {agentAsks === undefined ? null : <p>{agentAsks}</p>}
          <p>
            <code title={subject}>{subjectLabel ?? subject}</code>
          </p>
          <p className="block-question-message">{message}</p>
          <div className="block-actions" data-testid="block-actions">
            {choices.map((choice) => (
              <Button
                key={choice.key}
                type="button"
                variant={
                  "destructive" in choice && choice.destructive === true ? "destructive" : "outline"
                }
                size="sm"
                disabled={off}
                onKeyDown={escape}
                onClick={() => send({ _tag: "RunBlock", answer: { choice: choice.key, subject } })}
              >
                {choice.label}
              </Button>
            ))}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={off}
              ref={origin === "person" ? focusUnlessTypingElsewhere : undefined}
              onKeyDown={escape}
              onClick={cancel}
            >
              Cancel
            </Button>
          </div>
        </div>
      </section>
    </>
  )
}

const SENSITIVE_MASK = "••••••••"

/** About as long as the three lines app.css's line-clamp-3 cuts an output's value to. */
const SHOWN_CHARS = 100

function copiedValue(output: OutputView): string {
  switch (output._tag) {
    case "Shown":
      return output.value
    case "Hidden":
      return "<redacted>"
    default: {
      const unhandled: never = output
      throw new Error(`The frame has no words for the output ${JSON.stringify(unhandled)}.`)
    }
  }
}

function Outputs({
  outputs,
  startsFolded = false,
  holdsRoom = false,
  fromEarlierRun = false,
}: {
  readonly outputs: ViewOf<"form" | "task" | "credential">["outputs"]
  readonly startsFolded?: boolean
  readonly holdsRoom?: boolean
  readonly fromEarlierRun?: boolean
}) {
  const [open, setOpen] = useState(!startsFolded)
  const { result, copy: copyText } = useCopyToClipboard()
  const [last, setLast] = useState<string | typeof ALL>()
  const named = Object.entries(outputs)
  const held = named.length === 0
  if (held && !holdsRoom) return null
  const copy = (what: string | typeof ALL, text: string) => {
    setLast(what)
    return copyText(text)
  }
  const copied = result?._tag === "Copied" ? { what: last } : undefined
  const redacted = named.some(([, output]) => output._tag === "Hidden")
  const json = JSON.stringify(
    Object.fromEntries(named.map(([name, output]) => [name, copiedValue(output)])),
    null,
    2,
  )
  const CopiedJson = copied?.what === ALL ? Check : Copy
  return (
    <div
      className="block-outputs-box"
      data-testid="block-outputs-box"
      aria-hidden={held ? "true" : undefined}
      style={held ? UNSEEN : undefined}
      inert={held || undefined}
    >
      <div className="block-outputs-bar" data-testid="block-outputs-bar">
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
          <Database aria-hidden="true" />
          View Outputs ({named.length})
          {fromEarlierRun ? (
            <>
              {" "}
              <EarlierRunBadge />
            </>
          ) : null}
        </button>
        <button
          type="button"
          className="block-outputs-copy"
          title={
            copied?.what === ALL
              ? "Copied!"
              : redacted
                ? "Copy outputs as JSON (sensitive values redacted)"
                : "Copy outputs as JSON"
          }
          onClick={() => copy(ALL, json)}
        >
          <CopiedJson aria-hidden="true" data-copied={copied?.what === ALL || undefined} />
          Copy JSON
        </button>
      </div>
      {result?._tag === "NotCopied" ? (
        <p className="block-outputs-not-copied" role="status">
          {`The clipboard took nothing: ${result.reason}`}
        </p>
      ) : null}
      <div className="block-outputs-list">
        <div
          className="block-outputs-head"
          data-testid="block-outputs-head"
          aria-hidden="true"
          hidden={!open || held}
        >
          <span>Name</span>
          <span>Value</span>
        </div>
        <dl className="block-outputs" aria-label="Outputs" hidden={!open || held}>
          {named.map(([name, output]) => (
            <Fragment key={name}>
              <dt>{name}</dt>
              <OutputValue
                name={name}
                output={output}
                copied={copied?.what === name}
                onCopy={(value) => copy(name, value)}
              />
            </Fragment>
          ))}
        </dl>
      </div>
    </div>
  )
}

const ALL = Symbol("all outputs")

function OutputValue({
  name,
  output,
  copied,
  onCopy,
}: {
  readonly name: string
  readonly output: OutputView
  readonly copied: boolean
  readonly onCopy: (value: string) => void
}) {
  const folder = useSessionFolder()
  switch (output._tag) {
    case "Shown": {
      const { value } = output
      const shown = shortenedIn(folder, value)
      const Icon = copied ? Check : Copy
      return (
        <dd>
          <span
            className="block-output-value"
            title={shown !== value || value.length > SHOWN_CHARS ? markedOneLine(value) : undefined}
          >
            <ScriptText text={shown} oneLine />
          </span>
          <button
            type="button"
            className="block-output-copy"
            aria-label={`Copy value of ${name}`}
            title={copied ? "Copied!" : `Copy value of ${name}`}
            onClick={() => onCopy(value)}
          >
            <Icon aria-hidden="true" data-copied={copied || undefined} />
          </button>
        </dd>
      )
    }
    case "Hidden":
      return (
        <dd className="block-output-hidden" title="Sensitive value hidden">
          <span aria-hidden="true">{SENSITIVE_MASK}</span>
          <span className="sr-only">Sensitive value hidden</span>
        </dd>
      )
    default: {
      const unhandled: never = output
      throw new Error(`The frame has no words for the output ${JSON.stringify(unhandled)}.`)
    }
  }
}

function InstructionBody({
  instruction,
  fields,
  drawnAbove,
  runbook,
  session,
  children,
}: {
  readonly instruction: Instruction | undefined
  readonly fields: ReactNode
  readonly drawnAbove: ReactNode
  readonly runbook: string
  readonly session: string
  readonly children: ReactNode
}) {
  return (
    <div className="block-body">
      {children}
      {fields}
      {drawnAbove}
      {instruction === undefined ? null : (
        <div className="block-instruction">
          {instruction.map((step, index) => (
            <InstructionStep key={index} step={step} runbook={runbook} session={session} />
          ))}
        </div>
      )}
    </div>
  )
}

function InstructedView({
  block,
  view,
  act,
  lookup,
  hidden,
  onPage,
  runbook,
  session,
  viewData,
}: {
  readonly block: Configured
  readonly view: BlockView | undefined
  readonly act: (request: ViewRequest) => void
  readonly lookup: ViewProps<Schema.Json>["lookup"]
  readonly hidden: Hidden
  readonly onPage: ReadonlySet<string>
  readonly runbook: string
  readonly session: string
  readonly viewData: NonNullable<ShownView["viewData"]>
}) {
  const drawn = useContext(ViewsContext)
  const Own = drawn[variantViewKey(block)] ?? drawn[block.block]
  const sessionFolder = useSessionFolder()
  if (Own === undefined) return null
  const blockersOf = (by: ReadonlyArray<Blocker>) => <Blockers by={by} onPage={onPage} />
  return (
    <Own
      props={block.props ?? {}}
      markdown={markdownOf(block, runbook, session)}
      status={statusOf(view)}
      act={act}
      lookup={lookup}
      slot={noSlot}
      sectionSlot={noSlot}
      hidden={hidden}
      assetUrl={(url) => assetUrl(url, session)}
      blockers={blockersOf}
      oneLine={oneLine}
      instructionMode
      viewData={viewData}
      {...(sessionFolder === undefined ? {} : { sessionFolder })}
    />
  )
}

function InstructionStep({
  step,
  runbook,
  session,
}: {
  readonly step: Instruction[number]
  readonly runbook: string
  readonly session: string
}) {
  switch (step.kind) {
    case "text":
      return step.tree === undefined ? (
        <p>{step.markdown}</p>
      ) : (
        <Markdown document={{ tree: step.tree, blocks: [] }} runbook={runbook} session={session} />
      )
    case "code":
      return <ScriptCode text={step.code} language={step.language} className="block-command" />
    case "link": {
      const target = linkTarget(step.url)
      return target === undefined ? (
        <p>{`${step.label} (${step.url})`}</p>
      ) : (
        <p>
          <a href={target}>{step.label}</a>
        </p>
      )
    }
    default: {
      const unhandled: never = step
      throw new Error(`The frame has no view of the step ${JSON.stringify(unhandled)}.`)
    }
  }
}
