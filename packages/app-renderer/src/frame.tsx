import { Effect, Exit, Fiber, type Schema } from "effect"
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  KeyRound,
  type LucideIcon,
  Square,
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
  type BlockId,
  type BlockView,
  type CanRun,
  canRunOf,
  credentialOf,
  didYouMean,
  type DocumentBlock,
  type DocumentView,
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
  stepNameOf,
  takenInInstructionMode,
  viewDataDoesOf,
  foldedFindings,
  stripAnsi,
} from "@runbooks/core/protocol"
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
  useDocument,
  useFormLocked,
  useHidden,
  useInstructionMode,
  usePresses,
  useSessionFolder,
  useShown,
  type Asking,
  useStepNames,
} from "./following.ts"
import { FieldSlot, FieldSlots, SectionSlot } from "./fieldSlots.tsx"
import { ErrorCount, FormView, type ShownErrors } from "./formView.tsx"
import { ICONS } from "./icons.ts"
import { BLOCK_ERRORS_CLASS } from "./issues.tsx"
import { LogView, type LogViewHandle } from "./logs/logView.tsx"
import { lookOf, SIGN_OF, type StepLook, stepLookOf } from "./look.ts"
import { MarkDoneButton } from "./markDoneButton.tsx"
import { useRunLog, wholeLog } from "./logs/runLog.ts"
import { InlineMarkdown, linkTarget, Markdown } from "./markdown.tsx"
import { NextFilesView, updateOffer } from "./nextFilesView.tsx"
import { useWaiting } from "./files/pendingStore.ts"
import { filesOf, NextRunView } from "./nextRun.tsx"
import { ViewPlan } from "./plan/viewPlan.tsx"
import { ScriptChange } from "./scriptChange.tsx"
import { ScriptCode, ScriptText } from "./scriptText.tsx"
import { shortenedIn } from "./sessionFolder.ts"
import { SourceView } from "./sourceView.tsx"
import { heardButton, heardName, sameStep } from "./stepName.ts"
import { ignoreHeldKey } from "./heldKey.ts"
import { messageOf, type OwnLine, ResultLine, useOwnLine } from "./resultLine.tsx"
import { focusUnlessTypingElsewhere } from "./lendFocus.ts"
import { tellWaiting } from "./jumps.ts"
import { WindowCommandsContext } from "./palette/windowCommands.ts"
import { ignoreRepeatedClicks } from "@runbooks/ui/repeated-clicks"
import { StepButton } from "@runbooks/ui/step-button"
import { landOnTrust } from "./step.ts"
import { TrustAskedContext } from "./trustPrompt.tsx"
import { UNSEEN } from "./unseen.ts"
import type { SuggestAsk } from "./suggest.ts"
import {
  NO_STOP,
  runUnderWay,
  type StopShown,
  type StopTiming,
  useSteadyShown,
  useStopTiming,
} from "./runTiming.ts"
import { useSlow } from "./useSlow.ts"
import { useQuietRun } from "./quietRun.ts"
import type { NextFilesShown } from "./nextFiles.ts"
import { BEING_CHECKED, TO_BE_DONE, waitWords, WHY_ALONE } from "./waitingWords.ts"

type Configured = Extract<DocumentBlock, { readonly _tag: "Configured" }>
type ViewOf<C extends BlockView["class"]> = Extract<BlockView, { readonly class: C }>
type Blocker = Extract<BlockStatus, { readonly _tag: "Blocked" }>["by"][number]
type TaskLabels = NonNullable<ViewOf<"task">["labels"]>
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
  const waits = useWaiting(block.id) !== undefined
  const status = statusOf(view)
  const task = ifClass(view, "task")
  const withForm = task ?? ifClass(view, "form")
  const following = useContext(FollowingContext)
  const locked = useFormLocked(block)
  const instructionMode = useInstructionMode()
  const calm = useQuietRun(view, shown?.nextFiles, instructionMode)
  const { view: steady, ...files } = useSteadyShown(calm.view, calm, instructionMode)
  const steadyStatus = statusOf(steady)
  const instructed = instructionMode && instructedIn(block.class)
  const hidden = useHidden(runbook)
  const { said, refused, say, refuse, forgetSaid, forgetRefused } = useAnswerLines()
  const presses = usePresses(block)
  const ownLine = useOwnLine()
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
    ifClass(steady, "task"),
  )
  const formFolded = !instructed && foldedFor !== undefined
  const { id } = block
  const suggest =
    id === undefined || (instructionMode && !takenInInstructionMode({ _tag: "Suggest" }))
      ? undefined
      : (asked: SuggestAsk) => following.suggest(id, asked)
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
  const hasLine =
    block._tag === "Configured" && view !== undefined && !(nested || drawsState || instructionMode)
  const bare = block._tag === "Configured" && drawsItself(block.class)
  const done = steadyStatus?._tag === "Done" || ifClass(steady, "task")?.byItself === true
  const marks =
    instructionMode && block._tag === "Configured" && block.step && block.id !== undefined
  const marked = marks && markedIn(view, instructionMode)
  const look = marks ? (marked ? "done" : "notRun") : stepLookOf(steadyStatus, waits)
  const finished = instructionMode ? marked : done
  const folds =
    block._tag === "Configured" && block.autoCollapse === true && foldsWhenDone(block.class)
  const [opened, setOpened] = useOpened(done, marked, instructionMode)
  const toggleMark = (marking: BlockId) => () => {
    const toMark = !marked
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
  const timing = useStopTiming(calm.view, !(folded || instructed || task?.question !== undefined))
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
  const name = stepNameOf(block, shown)
  return (
    <section
      className={bare ? "block-bare" : "block-frame"}
      hidden={shown?.hidden === true && !instructionMode}
      aria-label={block.step ? heardName(name) : undefined}
      id={block.id === undefined ? undefined : frameId(block.id)}
      data-block-index={block.step || pageOf(block) !== undefined ? block.index : undefined}
      data-folded={folded}
      data-class={block.class}
      data-status={status?._tag}
      data-outcome={status?._tag === "Done" ? status.outcome : undefined}
      data-look={bare ? undefined : look}
      data-completed={marked || undefined}
      data-view-data={viewDataState}
      style={FRAME_STYLE}
    >
      {nested || bare ? null : (
        <>
          <header className="block-header">
            <StatusIcon kind={block.class} icon={ifClass(block, "task")?.icon} look={look} />
            {!block.title?.trim() ? null : (
              <span className="block-title" data-testid="block-title">
                {oneLine(block.title)}
              </span>
            )}
          </header>
          <div className="block-corner" data-testid="block-corner">
            {marks && block.id !== undefined ? (
              <MarkDoneButton marked={marked} name={name} onToggle={toggleMark(block.id)} />
            ) : null}
            {block.id === undefined ? null : <BlockIdBadge id={block.idAsWritten ?? block.id} />}
            {folds && finished ? (
              <FoldButton folded={folded} name={name} onToggle={() => setOpened(folded)} />
            ) : null}
          </div>
        </>
      )}
      {condition === undefined ? null : <ConditionLine condition={condition} />}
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
              {block.step ? <Mistake /> : null}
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
              {view === undefined || instructed || nested || drawsState ? null : (
                <CannotRun view={view} onPage={onPage} cancel={cancel} />
              )}
              {hasLine ? null : saying}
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
                <Body
                  block={block}
                  view={steady}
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
                  {...files}
                  ownLine={ownLine}
                  timing={timing}
                >
                  {children}
                </Body>
              )}
            </>
          )}
        </>
      )}
      {hasLine && steady !== undefined ? (
        <ResultLine
          view={steady}
          message={messageOf(block, steadyStatus, runbook, session)}
          look={lookOf(steadyStatus)}
          folded={folded}
          {...files}
          hidden={shown?.hidden === true}
          ownLine={ownLine}
          onPage={onPage}
          reply={saying}
        />
      ) : null}
      {folded || instructed || block._tag !== "Configured" ? null : (
        <Foot
          block={block}
          view={steady}
          status={statusOf(calm.view)}
          runbook={runbook}
          factsAbove={filesOf(shown?.nextRun)}
          look={look}
          rendersFiles={files.nextFiles !== undefined}
        />
      )}
    </section>
  )
}

function FoldButton({
  folded,
  name,
  onToggle,
}: {
  readonly folded: boolean
  readonly name: string
  readonly onToggle: () => void
}) {
  const word = folded ? "Show" : "Hide"
  return (
    <button
      type="button"
      className="block-fold"
      aria-label={heardButton(word, name)}
      aria-expanded={!folded}
      onClick={onToggle}
    >
      {word}
    </button>
  )
}

function StatusIcon({
  kind,
  icon: named,
  look,
}: {
  readonly kind: DocumentBlock["class"]
  readonly icon: IconName | undefined
  readonly look: StepLook
}) {
  const icon = iconOf(kind, named, look)
  return icon === undefined
    ? null
    : createElement(icon, { className: "block-icon", "aria-hidden": "true" })
}

function iconOf(
  kind: DocumentBlock["class"],
  named: IconName | undefined,
  look: StepLook,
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
  return look === "notRun" ? idle : SIGN_OF[look]
}

function CannotRun({
  view,
  onPage,
  cancel,
}: {
  readonly view: BlockView
  readonly onPage: ReadonlySet<string>
  readonly cancel: Cancel | undefined
}) {
  const status = statusOf(view)
  switch (status?._tag) {
    case "Idle":
    case "NeedsInput":
    case "Blocked": {
      const line = waitingLineOf(view)
      return showsBlockersAtActions(view.class) || line.length === 0 ? null : (
        <Blockers by={line} of={view.block} onPage={onPage} cancel={cancel} />
      )
    }
    case "Misconfigured":
      return <Mistake />
    case undefined:
    case "Running":
    case "Done":
    case "Failed":
      return null
    default: {
      const unhandled: never = status
      throw new Error(`The frame has no words for the status ${JSON.stringify(unhandled)}.`)
    }
  }
}

function ConditionLine({ condition }: { readonly condition: ShowCondition }) {
  const nameOf = useStepNames()
  return (
    <p className="block-condition">{`Only when ${markedOneLine(describeShowCondition(condition, nameOf))}:`}</p>
  )
}

function Mistake() {
  return (
    <p className="block-status" data-testid="block-status">
      This step can't run: the runbook has a mistake in it.
    </p>
  )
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

interface Wait {
  readonly block: BlockId
  readonly words: string
  readonly why?: string
}

type Cancel = (block: BlockView["block"]) => void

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
  return (
    <>
      <Blockers
        by={[
          ...by,
          ...heldBy.map((block): Blocker => ({ _tag: "WaitingFor", block, capability: "env" })),
        ]}
        of={view.block}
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
  const nameOf = useStepNames()
  const [heard] = useState(() =>
    signInList.format(checking.map((block) => heardName(nameOf(block)))),
  )
  return (
    <>
      <Announced>
        <p>{`${AGENT_ASKS_TO_RUN} Checking ${heard} first.`}</p>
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

/** Says the sign-ins checked when it appears: neither a shorter list nor a new title is news. */
function CheckHeard({ checking }: { readonly checking: ReadonlyArray<BlockId> }) {
  const nameOf = useStepNames()
  const [heard] = useState(() => checking.map((block) => heardName(nameOf(block))))
  return (
    <Announced>
      {heard.map((name, index) => (
        <p key={index}>{`Waiting for ${name}${BEING_CHECKED}.`}</p>
      ))}
    </Announced>
  )
}

function blockersToShow(
  by: ReadonlyArray<Blocker>,
  blockViews: ReadonlyMap<string, BlockView>,
  blocks: DocumentView["blocks"],
  of: string,
  followed: ReadonlySet<BlockId> = new Set(),
): ReadonlyArray<Blocker> {
  return by.flatMap((blocker) => {
    if (blocker._tag !== "WaitingFor") return [blocker]
    if (!sameStep(blocks, blocker.block, of) || followed.has(blocker.block)) return [blocker]
    const status = statusOf(blockViews.get(blocker.block))
    const left =
      status?._tag === "Blocked" ? status.by.filter(({ _tag }) => _tag !== "Untrusted") : []
    return left.length > 0
      ? blockersToShow(left, blockViews, blocks, of, new Set([...followed, blocker.block]))
      : [blocker]
  })
}

function Blockers({
  by,
  of,
  quiet = false,
  checking = [],
  onPage,
  cancel,
}: {
  readonly checking?: ReadonlyArray<BlockId> | undefined
  readonly by: ReadonlyArray<Blocker>
  readonly of: string
  readonly quiet?: boolean
  readonly onPage: ReadonlySet<string>
  readonly cancel?: Cancel | undefined
}) {
  const asked = useContext(TrustAskedContext)
  const commands = useContext(WindowCommandsContext)
  const blockViews = useBlockViews()
  const blocks = useDocument()?.blocks ?? []
  let untrusted = false
  const waits = new Map<string, Wait>()
  const waitFor = (key: string, wait: Wait) => {
    if (!waits.has(key)) waits.set(key, wait)
  }
  const values = new Map<string, ReactNode>()
  const formWaited = (block: BlockId) => {
    const own = sameStep(blocks, block, of)
    const [field, ...more] = emptyFieldsOf(blockViews.get(block), own)
    values.set(
      field !== undefined && more.length === 0 ? `${block} input ${field}` : `${block} values`,
      <ValuesWaited block={block} own={own} onPage={onPage} />,
    )
  }
  const waitOn = (block: BlockId, words: string) => {
    if (sameStep(blocks, block, of)) formWaited(block)
    else waitFor(block, { block, words })
  }
  const unsubmitted: Array<BlockView["block"]> = []
  for (const blocker of blockersToShow(by, blockViews, blocks, of))
    switch (blocker._tag) {
      case "Untrusted":
        untrusted = true
        break
      case "WaitingFor": {
        const { block, capability } = blocker
        if (capability !== "values") {
          waitOn(block, waitWords(blocker))
          break
        }
        const waited = waitedByForm(blockViews.get(block))
        if (waited === undefined) formWaited(block)
        else for (const each of waited) waitOn(each, TO_BE_DONE)
        break
      }
      case "Unsubmitted":
        unsubmitted.push(blocker.block)
        break
      case "EmptyInput": {
        const { block, input } = blocker
        values.set(
          `${block} input ${input}`,
          <>
            <code>{oneLine(fieldLabel(input))}</code>
            {sameStep(blocks, block, of) ? null : (
              <>
                {" in "}
                <BlockLink block={block} onPage={onPage} />
              </>
            )}
          </>,
        )
        break
      }
      case "TargetUnreachable":
        waitFor(`${blocker.block} target ${blocker.role}`, {
          block: blocker.block,
          words: waitWords(blocker),
        })
        break
      case "Exclusive": {
        const { block, runsAlone } = blocker
        waitFor(block, { block, words: waitWords(blocker), why: WHY_ALONE[runsAlone] })
        break
      }
      default: {
        const unhandled: never = blocker
        throw new Error(`The frame has no words for the blocker ${JSON.stringify(unhandled)}.`)
      }
    }
  for (const block of checking) waits.set(block, { block, words: BEING_CHECKED })
  const one = waits.size === 1
  const asksForTrust = untrusted && asked
  if (!asksForTrust && values.size === 0 && unsubmitted.length === 0 && waits.size === 0)
    return null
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
        {values.size === 0 ? null : (
          <>
            <p>Fill these in first:</p>
            <ul>
              {Array.from(values, ([key, reason]) => (
                <li key={key}>{reason}</li>
              ))}
            </ul>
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
        {waits.size === 0 ? null : (
          <>
            {one ? null : <p>Waiting for:</p>}
            {/* One wait keeps its place in the list, so that its link keeps the focus. */}
            <ul role={one ? "presentation" : undefined}>
              {Array.from(waits, ([key, { block, words, why }]) => (
                <li key={key}>
                  {one ? "Waiting for " : null}
                  <BlockLink block={block} onPage={onPage} />
                  {one ? `${words}.${why === undefined ? "" : ` ${why}`}` : words}
                  {cancel === undefined ? null : <StopWaited block={block} cancel={cancel} />}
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

function emptyFieldsOf(view: BlockView | undefined, own: boolean): ReadonlyArray<string> {
  const status = statusOf(view)
  if (status?._tag === "NeedsInput") return status.fields
  const held =
    own && status?._tag === "Blocked" && status.by.every(({ _tag }) => _tag === "Untrusted")
  if (!held) return []
  return (ifClass(view, "form")?.fields ?? []).flatMap(({ name, error }) =>
    error === undefined ? [] : [name],
  )
}

function ValuesWaited({
  block,
  own,
  onPage,
}: {
  readonly block: BlockView["block"]
  readonly own: boolean
  readonly onPage: ReadonlySet<string>
}) {
  const fields = emptyFieldsOf(useBlockView(block), own)
  const link = <BlockLink block={block} onPage={onPage} />
  if (fields.length === 0) return own ? "The form in this step" : link
  return (
    <>
      {fields.map((field, index) => (
        <Fragment key={field}>
          {index === 0 ? null : ", "}
          <code>{oneLine(fieldLabel(field))}</code>
        </Fragment>
      ))}
      {own ? null : (
        <>
          {" in "}
          {link}
        </>
      )}
    </>
  )
}

function StopWaited({
  block,
  cancel,
}: {
  readonly block: BlockView["block"]
  readonly cancel: Cancel
}) {
  const view = useBlockView(block)
  const nameOf = useStepNames()
  if (!runUnderWay(canRunOf(view))) return null
  return (
    <>
      {" "}
      <StepButton
        {...OUTLINE}
        className={`${RED} h-auto min-h-8 max-w-full py-1 text-left whitespace-normal wrap-anywhere`}
        onPress={() => cancel(block)}
      >
        {`Stop ${heardName(nameOf(block))}`}
      </StepButton>
    </>
  )
}

function Foot({
  block,
  view,
  runbook,
  factsAbove,
  look,
  status,
  rendersFiles,
}: {
  readonly rendersFiles: boolean
  readonly block: Configured
  readonly view: BlockView | undefined
  readonly status: BlockStatus | undefined
  readonly runbook: string
  readonly factsAbove: ReadonlySet<string>
  readonly look: StepLook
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
          page={task.log}
          status={status}
          runbook={runbook}
          stayClosed={quiet || rendersFiles}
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
  task: ViewOf<"task"> | undefined,
): Schema.Json | undefined {
  const [held, setHeld] = useState<Schema.Json | undefined>(undefined)
  const passed = foldsForm ? foldedFindings(task?.status, task?.findings) : undefined
  const foldedFor = passed ?? (task?.status._tag === "Running" ? held : undefined)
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

/** For a sign-in's buttons, which aren't a StepButton. */
const holdingBackSecondClick =
  <A,>(send: (request: ViewRequest) => A) =>
  (request: ViewRequest): A => {
    if (request._tag !== "SetValues") ignoreRepeatedClicks()
    return send(request)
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
  read,
  ownLine,
  timing,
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
  readonly read: NextFilesShown | undefined
  readonly ownLine: OwnLine
  readonly timing: StopTiming
  readonly children: ReactNode
}) {
  const drawn = useContext(ViewsContext)
  const { heldBy } = timing
  const following = useContext(FollowingContext)
  const Own = drawn[variantViewKey(block)] ?? drawn[block.block]
  const sessionFolder = useSessionFolder()
  const task = ifClass(view, "task")
  const name = stepNameOf(block, undefined)
  const heard = (word: string) => heardButton(word, name)
  const assetOf = (url: string) => assetUrl(url, session)
  const blockersOf = (by: ReadonlyArray<Blocker>) => (
    <Blockers by={by} of={block.id ?? ""} onPage={onPage} cancel={cancel} />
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
          resultLine={noSlot}
          belowLine={noSlot}
          rowButton={noSlot}
          hidden={hidden}
          assetUrl={assetOf}
          blockers={blockersOf}
          oneLine={oneLine}
          heard={heard}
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
        resultLine={ownLine.resultLine}
        belowLine={ownLine.belowLine}
        rowButton={timing.row.rowButton}
        hidden={hidden}
        assetUrl={assetOf}
        blockers={blockersOf}
        oneLine={oneLine}
        heard={heard}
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
              name={name}
              view={
                task === undefined || heldBy === undefined
                  ? task
                  : { ...task, canRun: { _tag: "Starting" } }
              }
              blockers={
                task === undefined ? null : (
                  <TaskWaits view={task} heldBy={heldBy} onPage={onPage} cancel={cancel} />
                )
              }
              row={
                task?.fields === undefined
                  ? { _tag: "script" }
                  : { _tag: "ownForm", folded: foldedFor !== undefined }
              }
              act={act}
              tell={tell}
              run={runLabel(task, nextFiles)}
              nextFiles={nextFiles}
              read={read}
              timing={timing}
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
                <Actions
                  name={name}
                  buttons={buttonsFor(form, { _tag: "form" }, FORM_WORDS, NO_STOP)}
                  act={act}
                />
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
            act={holdingBackSecondClick(ask)}
            ask={holdingBackSecondClick(answer)}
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
  readonly stop?: Exclude<StopShown, "none">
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

const PANEL_TONES: Readonly<Record<StepLook, "success" | "warn" | "fail" | undefined>> = {
  notRun: undefined,
  running: undefined,
  done: "success",
  warning: "warn",
  failed: "fail",
  stopped: undefined,
  changesWait: "warn",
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
  | { readonly _tag: "script" }
  | { readonly _tag: "ownForm"; readonly folded: boolean }
  | { readonly _tag: "form" }

const OUTLINE: ButtonLook = { variant: "outline", size: "sm" }

const QUIET: ButtonLook = {
  variant: "ghost",
  size: "sm",
  className: "text-muted-foreground hover:text-foreground",
}

const AS_WORDS: ButtonLook = {
  variant: "plain",
  size: "sm",
  className:
    "cursor-pointer text-xs text-muted-foreground underline underline-offset-2 transition-opacity hover:text-foreground",
}

const RED = "text-destructive hover:text-destructive hover:bg-destructive-muted"
const STOP_LOOKS: Readonly<Record<Exclude<StopShown, "none">, string>> = {
  unseen: `${RED} transition-opacity motion-reduce:transition-none pointer-events-none opacity-0`,
  shown: `${RED} transition-opacity motion-reduce:transition-none`,
  ended: "transition-opacity motion-reduce:transition-none",
}
const FADES_IN = "starting:opacity-0 motion-reduce:transition-none"
const fading = (look: ButtonLook): ButtonLook => ({
  ...look,
  className: `${look.className ?? ""} ${FADES_IN}`,
})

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
  { stop, resets, fades }: Pick<StopTiming, "stop" | "resets" | "fades">,
): ReadonlyArray<Action> {
  const run = (look: ButtonLook): Action => ({
    label: words.run,
    request: { _tag: "RunBlock" },
    look: labels?.size === undefined ? look : { ...look, size: labels.size },
    off: !takesPress(canRun),
  })
  const reset = (look: ButtonLook): ReadonlyArray<Action> =>
    words.reset !== undefined && actions.includes("reset")
      ? [
          {
            label: words.reset,
            request: { _tag: "ResetBlock" },
            look: fades ? fading(look) : look,
            off: false,
          },
        ]
      : []
  const stops: ReadonlyArray<Action> =
    stop === "none"
      ? []
      : [
          {
            label: "Stop",
            request: { _tag: "CancelBlock" },
            look: { ...OUTLINE, className: STOP_LOOKS[stop], icon: Square },
            off: stop === "ended",
            stop,
          },
        ]
  switch (row._tag) {
    case "script": {
      const ended = status._tag === "Done" || status._tag === "Failed"
      return [run(OUTLINE), ...stops, ...(ended && resets ? reset(QUIET) : [])]
    }
    case "ownForm": {
      const startOver = status._tag === "Done" ? reset(OUTLINE) : []
      if (startOver.length > 0) return [...(resets ? startOver : []), ...stops]
      return [...(row.folded ? [] : [run({ variant: "default", size: "sm" })]), ...stops]
    }
    case "form":
      return [run({ variant: "default", size: "default" }), ...reset(OUTLINE)]
    default: {
      const unhandled: never = row
      throw new Error(`The frame has no action row ${JSON.stringify(unhandled)}.`)
    }
  }
}

type GivenAction = Pick<Action, "label" | "off"> & {
  readonly look: Omit<ButtonLook, "icon">
  readonly press: () => void
}

/** Undefined where the view has none. Empty where its button comes later, and the row stays for it. */
function givenButtons(
  { row: { given }, resets, fades }: StopTiming,
  canRun: CanRun | undefined,
): ReadonlyArray<GivenAction> | undefined {
  const { run, startOver } = given
  if (run === undefined && startOver === undefined) return undefined
  const again = run === undefined ? OUTLINE : AS_WORDS
  return [
    ...(run === undefined ? [] : [{ ...run, look: OUTLINE, off: run.off || !takesPress(canRun) }]),
    ...(startOver === undefined || !resets || runUnderWay(canRun)
      ? []
      : [{ ...startOver, look: fades ? fading(again) : again }]),
  ]
}

function Actions({
  name,
  given,
  buttons,
  act,
  onStopFocus,
}: {
  readonly name: string
  readonly given?: ReadonlyArray<GivenAction> | undefined
  readonly buttons: ReadonlyArray<Action>
  readonly act: (request: ViewRequest) => void
  readonly onStopFocus?: () => void
}) {
  if (buttons.length === 0 && given === undefined) return null
  return (
    <ButtonRow name={name}>
      {given?.map(({ label, look, off, press }) => (
        <StepButton
          key={label}
          {...look}
          aria-label={heardButton(label, name)}
          unavailable={off}
          onPress={press}
        >
          {label}
        </StepButton>
      ))}
      {buttons.map(({ label, request, look: { icon, ...look }, off, stop }) => (
        <StepButton
          key={request._tag}
          {...look}
          unavailable={off}
          aria-label={heardButton(label, name)}
          data-run={request._tag === "RunBlock" || undefined}
          data-stop={stop}
          onFocus={stop === undefined ? undefined : onStopFocus}
          onPress={() => act(request)}
        >
          {icon === undefined ? null : createElement(icon, { "aria-hidden": "true" })}
          {label}
        </StepButton>
      ))}
    </ButtonRow>
  )
}

function ButtonRow({ name, children }: { readonly name: string; readonly children: ReactNode }) {
  return (
    <div className="block-actions" data-testid="block-actions">
      <div className="block-buttons" role="group" aria-label={heardName(name)}>
        {children}
      </div>
    </div>
  )
}

interface ButtonLook {
  readonly variant: "default" | "outline" | "ghost" | "plain"
  readonly size: "default" | "sm"
  readonly className?: string
  readonly icon?: LucideIcon
}

const isRun = ({ request }: Action): boolean => request._tag === "RunBlock"

/** The run button a run began with stays until Stop has gone, so that nothing in the row moves. Where it began with none, one comes when Reset would, so that a late press on Stop starts nothing. */
function useRunButton(
  now: Action | undefined,
  stays: boolean,
  resets: boolean,
  asks: boolean,
): Action | undefined {
  const [kept, setKept] = useState<{ readonly button: Action | undefined }>()
  if (asks) return undefined
  if (kept !== undefined && kept.button === undefined && (stays || !resets)) return undefined
  if (kept?.button !== undefined && stays) return { ...kept.button, off: now?.off ?? true }
  if (kept === undefined || kept.button?.label !== now?.label) setKept({ button: now })
  return now
}

function TaskView({
  name,
  view,
  blockers,
  row,
  act,
  tell,
  run,
  nextFiles,
  read,
  timing,
}: {
  readonly name: string
  readonly view: ViewOf<"task"> | undefined
  readonly blockers: ReactNode
  readonly row: ActionRow
  readonly act: (request: ViewRequest) => void
  readonly tell: (request: ViewRequest) => Effect.Effect<string | undefined>
  readonly run: string
  readonly nextFiles: ShownView["nextFiles"]
  readonly read: NextFilesShown | undefined
  readonly timing: StopTiming
}) {
  const offer = updateOffer(nextFiles, read, hasEnded(view))
  const now =
    view === undefined || view.question !== undefined
      ? []
      : buttonsFor(view, row, { run, reset: view.labels?.reset }, timing).flatMap((button) =>
          runButtonFor(button, offer),
        )
  const runNow = now.find(isRun)
  const startsOverLater =
    row._tag === "ownForm" &&
    !timing.resets &&
    view?.status._tag === "Done" &&
    view.labels?.reset !== undefined
  const stays = runUnderWay(view?.canRun) || timing.stop !== "none" || startsOverLater
  const runKept = useRunButton(
    runNow,
    stays,
    timing.resets,
    view === undefined || view.question !== undefined,
  )
  const buttons = [...(runKept === undefined ? [] : [runKept]), ...now.filter((one) => !isRun(one))]
  const keptForStop = runKept !== undefined && runNow === undefined
  const comesLater = runNow !== undefined && runKept === undefined
  const given = keptForStop
    ? undefined
    : (givenButtons(timing, view?.canRun) ?? (comesLater ? [] : undefined))
  const offersRun = runNow !== undefined || timing.row.given.run !== undefined
  return (
    <>
      <NextFilesView
        block={view?.block}
        run={view?.log?.run}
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
        heard={(word) => heardButton(word, name)}
      />
      {hasEnded(view) && !offersRun && view?.canRun._tag === "Blocked" ? null : blockers}
      {view === undefined ? null : view.question === undefined ? (
        <Actions
          name={name}
          given={given}
          buttons={buttons}
          act={act}
          onStopFocus={timing.onFocus}
        />
      ) : (
        <BlockQuestion
          key={`${view.question.origin} ${view.question.subject}`}
          name={name}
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
  name,
  question: { subject, subjectLabel, heading, message, choices, origin },
  tell,
}: {
  readonly name: string
  readonly question: QuestionView
  readonly tell: (request: ViewRequest) => Effect.Effect<string | undefined>
}) {
  const [answering, setAnswering] = useState<"open" | "asking" | "taken">("open")
  const off = answering !== "open"
  const send = (request: ViewRequest) => {
    if (off) return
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
    if (!event.repeat) cancel()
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
          <ButtonRow name={name}>
            {choices.map((choice) => (
              <StepButton
                key={choice.key}
                variant={
                  "destructive" in choice && choice.destructive === true ? "destructive" : "outline"
                }
                size="sm"
                unavailable={off}
                onKeyDown={escape}
                onPress={() => send({ _tag: "RunBlock", answer: { choice: choice.key, subject } })}
              >
                {choice.label}
              </StepButton>
            ))}
            <StepButton
              variant="outline"
              size="sm"
              unavailable={off}
              ref={origin === "person" ? focusUnlessTypingElsewhere : undefined}
              onKeyDown={escape}
              onPress={cancel}
            >
              Cancel
            </StepButton>
          </ButtonRow>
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
  const blockersOf = (by: ReadonlyArray<Blocker>) => (
    <Blockers by={by} of={block.id ?? ""} onPage={onPage} />
  )
  return (
    <Own
      props={block.props ?? {}}
      markdown={markdownOf(block, runbook, session)}
      status={statusOf(view)}
      act={act}
      lookup={lookup}
      slot={noSlot}
      sectionSlot={noSlot}
      resultLine={noSlot}
      belowLine={noSlot}
      rowButton={noSlot}
      hidden={hidden}
      assetUrl={(url) => assetUrl(url, session)}
      blockers={blockersOf}
      oneLine={oneLine}
      heard={(word) => heardButton(word, stepNameOf(block, undefined))}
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
