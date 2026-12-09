/**
 * `BlockFrame`: the one frame the walk draws every block in. It draws what
 * the block's class decides, and no block's view draws any of it:
 *
 * - the header: its title, and the description under it, each filled when
 *   it reads a value (`SessionView.shown`), else as written; and at its top
 *   right, as today's, a small "ID" that opens to the id as the author
 *   wrote it and copies it (`blockIdBadge.tsx`), with the fold button
 *   beside it, and in instruction mode, on a progress step, the person's
 *   mark that they did it by hand (`markDoneButton.tsx`) before them.
 *   Whether it is a progress step shows in Contents and the
 *   title bar's count (`step.ts`), not on the block. A task's own form, written in its markdown
 *   (`nestedIn`), draws inside the task with no header and no status: the
 *   task's say what it waits for. A configured display block has neither:
 *   its view draws all of it (`drawsItself`), so it can take itself off
 *   the page;
 * - what an agent asked of the block that waits for the person to approve
 *   it (`BlockView.approval`), with Approve and Deny (`approvalRequest.tsx`),
 *   under the header, on a folded block too;
 * - the "Script changed" notice, while files the block names differ on disk
 *   from the text the session holds (`scriptChange.tsx`), whatever the
 *   block's class or configuration;
 * - a misconfigured block's errors, each with its line, in place of its
 *   view. A display block's markdown children show under them: only its
 *   props are wrong, and what is written inside it is the runbook's, as a
 *   chapter's content is;
 * - its status, as the engine has it (`following.ts`), and what it waits
 *   for: each block it waits for is a link that scrolls to that block's
 *   frame, when the page draws one. A task that runs is "Running...", or
 *   what its block calls a run going (`BlockView.labels`). A task that names
 *   its messages (`DocumentBlock.messages`) says the one for its status in
 *   their place, filled when it reads a value (`SessionView.shown`), as
 *   today's Command and Check say theirs (`messageOf`);
 * - folding: a task or credential block that asks to (`autoCollapse`)
 *   folds to its header each time it is done, and opens when the person
 *   opens it. A form never folds, nor a display block, which is never done.
 *   A task whose block folds parts of its frame (`DocumentBlock.folds`)
 *   draws no form, and no run button, while a run is done with a pass and
 *   findings, which its view draws in the form's place, as today's
 *   GitClone's summary, and starts its outputs folded. A run started from
 *   there keeps the form folded, and its view the findings, until it ends.
 *   One that folds its log keeps it closed through a run, and holds, unseen,
 *   the room of the status line and of the outputs' bar while it has none
 *   (`holdsSize`), so the block keeps its size through a run;
 * - the body: the block's own view, when the view map has a line for it
 *   (`@runbooks/blocks/viewMap`), or its class's default. A display block's
 *   view gets its props filled when they read a value, but those its block
 *   keeps as written (`DisplayBlock.asWritten`). A form's or a
 *   task's own view takes the place of its markdown children, which it
 *   gets and draws where it chooses, and its class's default draws below
 *   it: a form's fields and actions, a task's fields, actions, log and
 *   outputs. A form's view gets its fields too (`BlockView.fields`), and
 *   a task's what its latest run found (`BlockView.findings`). A display,
 *   form or task block's view gets what the engine last read for it, its
 *   view data (`ShownView.viewData`). A task that runs a script
 *   draws its next run (`ShownView.nextRun`) above its actions: its `env`
 *   filled, and its scripts (`nextRun.tsx`). Its run sends the version of
 *   the next run drawn when the person clicked (`RunBlock.nextRunVersion`),
 *   which the engine refuses once the block's next run is another, and
 *   the frame says so and draws the new one. While an agent's run of it
 *   waits for the person's approval, its request draws it instead
 *   (`approvalRequest.tsx`). A task that renders its output shows, once
 *   it has run, what its next run would write (`ShownView.nextFiles`,
 *   `nextFilesView.tsx`) above its buttons, and its run names the files
 *   shown, or is not offered while they are on their way or would change
 *   nothing. A task's default
 *   draws today's buttons for its class, each off while the engine doesn't
 *   offer its action (`BlockView.actions`, `buttonsFor`), and a run on while
 *   only the block's own fields hold it (`BlockView.runNeedsInput`), whose
 *   press shows their errors and how many, as today's Generate: a run as Run or
 *   its block's own word for one, and once a run has ended its word for
 *   another, as "Check again" (`BlockView.labels`); and shows its latest
 *   run's log and outputs, as text; a form's draws its fields
 *   (`formView.tsx`), then its Submit. A task with its own form
 *   (`BlockView.fields`) draws its fields above its actions, with the same
 *   view. A credential block's default is not written yet, and a display
 *   block always has a view;
 * - under the body, a source view ("View Source Code") for each script file
 *   the block names (`DocumentBlock.scriptFiles`) that its next run doesn't
 *   show above its actions, closed at first (`sourceView.tsx`);
 * - hiding: a block the engine hides (`ShownView.hidden`), by its show
 *   condition or one of a block it is written inside, is drawn with the
 *   `hidden` attribute, so it keeps what it holds, as today's ShowWhen
 *   keeps its content mounted. In instruction mode nothing hides, and a
 *   block with a show condition (`DocumentBlock.showWhen`) says it first,
 *   under its header: "Only when check_plan fails:";
 * - its text, the page's own (`FRAME_TEXT`), set as a style prop: an element
 *   the author wraps a block in keeps none of the author's style
 *   (`markdown.tsx`), but its own look would reach the block. 60 `<small>`s
 *   drew its words at 0.03px, a `<sub>`'s line-height of 0 drew a paragraph
 *   0px tall, and a `<pre>` kept it from wrapping;
 * - its place above what is around it, and the edges that clip what it
 *   holds (`FRAME_LAYER`): no markdown, inside a block or outside one, paints
 *   over another block or takes a click on it.
 *
 * A view asks the engine through `act`, which the frame sends for its
 * session and block, and it shows what the engine answered. The window
 * sends one request at a time, in the order asked (`following.ts`), so a
 * Submit goes after the values typed before it.
 *
 * In instruction mode (`Settings.instructionMode`) a task or credential
 * block shows its instruction (`BlockView.instruction`) in place of its view
 * and its status: each text step as text, each command to select and copy,
 * each link as a link the walk would make. The frame then sends nothing a
 * view asks for but a form's values (`SetValues`), whatever its class. A
 * form still shows its fields, with no Submit or Reset, and a task its own
 * form's above its instruction: it is how the person gives the values an
 * instruction reads. Each progress step offers "Mark as done" in its corner
 * instead (`MarkDone`, which the frame sends as the person's own, outside
 * a view): marked, it is tinted green (`data-completed`), counts as done
 * (`step.ts`), and folds when it asks to (`autoCollapse`); a mark on a
 * task whose run finishes the session finishes it, and the frame celebrates
 * as that run's view would (`@runbooks/ui/celebrate`). Out of instruction
 * mode the frame shows no mark.
 *
 * It looks as today's blocks do (web/src/components/mdx): a card tinted by
 * the block's status, a task's or a credential block's status icon in a
 * column at its left, and today's buttons (`@runbooks/ui/button`). The
 * card's colours come from app.css, by the class, status and outcome the
 * section carries.
 *
 * Classes, statuses, blockers and errors are closed sets: each switch over
 * one names every member, so a new one fails the build here.
 */
import { Effect, Exit, Fiber, type Schema } from "effect"
import {
  AlertTriangle,
  Check,
  CheckCircle,
  ChevronDown,
  ChevronRight,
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
  useEffect,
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
  type BlockStatus,
  assetUrl,
  type BlockAction,
  type BlockId,
  type BlockView,
  didYouMean,
  type DocumentBlock,
  fieldLabel,
  type IconName,
  type Instruction,
  type LogPage,
  markedOneLine,
  type NextRun,
  type OutputView,
  place,
  type PlanView,
  type QuestionView,
  type ShownView,
  describeShowCondition,
  whyUnreached,
  foldedFindings,
} from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import { celebrate } from "@runbooks/ui/celebrate"
import { useCopyToClipboard } from "@runbooks/ui/clipboard"
import type { LookedUp } from "@runbooks/ui/lookup"
import { Announced } from "./announced.tsx"
import { ApprovalRequest } from "./approvalRequest.tsx"
import { AuthView } from "./authView.tsx"
import { BlockIdBadge } from "./blockIdBadge.tsx"
import { BlockLink, frameId } from "./blockLink.tsx"
import { approvalOf, instructionOf, runNeedsInputOf, statusOf, viewDataDoesOf } from "./byClass.ts"
import { EarlierRunBadge } from "./earlierRunBadge.tsx"
import {
  type Following,
  FollowingContext,
  useBlockView,
  useHidden,
  useInstructionMode,
  useNextFiles,
  useSessionFolder,
  useShown,
} from "./following.ts"
import { FieldSlot, FieldSlots, SectionSlot } from "./fieldSlots.tsx"
import { ErrorCount, FormView, type ShownErrors } from "./formView.tsx"
import { ICONS } from "./icons.ts"
import { BLOCK_ERRORS_CLASS } from "./issues.tsx"
import { stripAnsi } from "./logs/ansi.ts"
import { LogView, type LogViewHandle } from "./logs/logView.tsx"
import { MarkDoneButton } from "./markDoneButton.tsx"
import { useRunLog, wholeLog } from "./logs/runLog.ts"
import { InlineMarkdown, linkTarget, Markdown } from "./markdown.tsx"
import { NextFilesView, updateOffer } from "./nextFilesView.tsx"
import { filesOf, NextRunView } from "./nextRun.tsx"
import { ViewPlan } from "./plan/viewPlan.tsx"
import { ScriptChange } from "./scriptChange.tsx"
import { ScriptCode, ScriptText } from "./scriptText.tsx"
import { shortenedIn } from "./sessionFolder.ts"
import { markedIn } from "./step.ts"
import { SourceView } from "./sourceView.tsx"

type Configured = Extract<DocumentBlock, { readonly _tag: "Configured" }>
/** A block's view of class `C`, which holds only what that class has. */
type ViewOf<C extends BlockView["class"]> = Extract<BlockView, { readonly class: C }>
type Blocker = Extract<BlockStatus, { readonly _tag: "Blocked" }>["by"][number]
type Capability = Extract<Blocker, { readonly _tag: "WaitingFor" }>["capability"]
type Failure = Extract<BlockStatus, { readonly _tag: "Failed" }>["error"]
type TaskLabels = NonNullable<ViewOf<"task">["labels"]>
type TaskMessages = NonNullable<Extract<Configured, { readonly class: "task" }>["messages"]>
type ShowCondition = NonNullable<Extract<Configured, { readonly class: "task" }>["showWhen"]>

/**
 * The view map, by registry block. A view draws from the props the
 * document sends (`DocumentBlock.props`), as JSON. Tests give their own.
 */
export const ViewsContext = createContext<JsonViews>(views)

/** A display or credential block's `slot` and `sectionSlot`: it has no form to draw in. */
const noSlot = (): ReactNode => null

/** `text` as one line, its invisible characters, tabs and line breaks marked: what each view gets as `oneLine`. */
const oneLine = (text: string) => <ScriptText text={text} oneLine />

/**
 * The block as it shows now: its title and description, with its tree, and
 * a display block's props and the trees of its markdown props, as the
 * engine filled them (`shown`), or as written.
 */
function filled(block: DocumentBlock, shown: ShownView | undefined): DocumentBlock {
  if (shown === undefined) return block
  // A description the engine filled brings its own tree, or none: then its text is drawn, never the written tree.
  const { descriptionTree: written, ...unfilled } = block
  const tree = shown.description === undefined ? written : shown.descriptionTree
  const text = {
    ...(shown.title === undefined ? {} : { title: shown.title }),
    ...(shown.description === undefined ? {} : { description: shown.description }),
    ...(tree === undefined ? {} : { descriptionTree: tree }),
  }
  if (unfilled._tag !== "Configured" || shown.props === undefined) return { ...unfilled, ...text }
  // The trees the engine sent are of the props it sent: a prop it sent none for draws as text.
  const shownProps = { ...text, props: shown.props, markdown: shown.markdown ?? {} }
  return { ...unfilled, ...shownProps }
}

/** Each of `block`'s markdown props that has a tree, drawn, for its own view (`ViewProps.markdown`). */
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

/** Whether instruction mode shows a block of `kind` as its instruction. */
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

/**
 * What a block's text is drawn with, whatever holds it: each inherited
 * property that the browser's or github-markdown.css's style sets on an
 * element the walk creates, at the value `.markdown-body` gives it. The
 * others such a style sets don't hide or garble a block's text: a list's
 * marker style, a table's border collapse and tabular digits, the cursor.
 * No element the walk creates sets the letter or word spacing, a text
 * transform, the direction or the writing mode, and no author style on one
 * is kept. A line through or under a holder's text can't be undone by what
 * it holds, so the walk draws no such element around a block.
 */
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

/**
 * A block's place above what is around it: each frame is a stacking context
 * over the markdown beside it, so no box the markdown draws paints over it,
 * wherever a default style moves that box. An author sets no position,
 * z-index, transform, opacity or filter (`markdown.tsx`), so nothing the
 * markdown draws is above 1. What a block draws past its own box, a menu or
 * a popover, is drawn at the end of the page's body (Radix's portal), out of
 * the frames' order; the page bar's z-index is 10, so it stays over them.
 *
 * Every frame is at 1, so of two the later is drawn over the earlier, and
 * what it holds with it. So a frame clips what it holds at its top: text
 * larger than its line in an Admonition can't spill over the Command
 * before it, nor over a block that ends where it starts. What spills past
 * its bottom is under the next block, so it clips that 4px down, which
 * holds what a frame draws of its own there: a form card's shadow, and a
 * focus ring at the edge of a frame that draws itself. At its top that
 * costs the 1px row of a card's shadow, and of such a ring, above it. Its
 * sides are not clipped (`infinity` is the longest length), so what a
 * squeezed frame draws past them is still where the pane scrolls
 * (runbook.tsx), and takes its clicks. It is a clip path, not
 * `overflow-y: clip`: Chromium tests a click on a box that clips its
 * overflow and has rounded corners against its rounded border on both
 * axes, so the header a squeezed block draws past its side took none, and
 * it keeps no `overflow-clip-margin` while it clips one axis only. A clip
 * makes no scroll container: the page bar still sticks.
 */
const FRAME_LAYER = {
  position: "relative",
  zIndex: 1,
  clipPath: "inset(0 calc(-1px * infinity) -4px)",
} as const

const FRAME_STYLE = { ...FRAME_LAYER, ...FRAME_TEXT } as const

/** What a part drawn only for its room wears: out of sight, and out of the tab order. */
const UNSEEN = { visibility: "hidden" } as const

/**
 * Whether a block holds its size through its runs (`TaskFold` "log"): the
 * frame keeps, unseen, the room of what a run adds, the status line and the
 * outputs' bar, so the block never changes size.
 */
function holdsSize(block: Configured): boolean {
  return block.class === "task" && block.folds?.includes("log") === true
}

/**
 * Whether a configured block of `kind` draws all of itself, so the frame
 * draws nothing around its view: no header and no description. A display
 * block has no step, status or fold for a header to show, and its view may
 * take it off the page, as a note the person closes does.
 */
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

/** Whether a block of `kind` folds once done, when it asks to. */
function foldsWhenDone(kind: DocumentBlock["class"]): boolean {
  switch (kind) {
    case "task":
    case "credential":
      return true
    // A form's values stay in view for the blocks below that read them.
    case "form":
    // A display block has no lifecycle, so it is never done.
    case "display":
      return false
    default: {
      const unhandled: never = kind
      throw new Error(`The frame has no folding for the class ${String(unhandled)}.`)
    }
  }
}

/** When `block` shows: a display block's condition, from its props, or a task's. No other class has one. */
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

/**
 * Whether instruction mode sends `request`. It runs nothing, so only a
 * form's values go through: an instruction reads them.
 */
function takenInInstructionMode(request: ViewRequest): boolean {
  switch (request._tag) {
    case "SetValues":
      return true
    case "RunBlock":
    case "CancelBlock":
    case "ResetBlock":
    case "ActOnCredential":
      return false
    default: {
      const unhandled: never = request
      return unhandled
    }
  }
}

export function BlockFrame({
  block: written,
  runbook,
  session,
  onPage,
  children,
}: {
  readonly block: DocumentBlock
  /** The runbook file, which the block's errors are located in. */
  readonly runbook: string
  /** The id of the session that has it open, which a form's descriptions are walked with. */
  readonly session: string
  /** The ids of the blocks the page draws a frame for, which a blocker's link may scroll to. */
  readonly onPage: ReadonlySet<string>
  /** The block's markdown children, rendered. */
  readonly children: ReactNode
}) {
  const shown = useShown(written.index)
  const block = filled(written, shown)
  const view = useBlockView(block.id)
  const status = statusOf(view)
  // What only a task's view holds: its notices, kept outputs and words for a run.
  const task = view?.class === "task" ? view : undefined
  // A form's fields, or a task's own.
  const withForm = view?.class === "form" || view?.class === "task" ? view : undefined
  const following = useContext(FollowingContext)
  const instructionMode = useInstructionMode()
  const instructed = instructionMode && instructedIn(block.class)
  const hidden = useHidden(runbook)
  const [said, setSaid] = useState<string>()
  // What shows the form's errors since the block last reset: the fields the person left, or a
  // press of its run (`ShownErrors`). `Held`: the press found only the fields in the way, so it asked
  // nothing, and the frame counts their errors under its buttons.
  const [revealed, setRevealed] = useState<Revealed>(NONE_LEFT)
  // The values typed in the block's fields that the engine has not answered (`Entering`).
  const [entering, setEntering] = useState<Entering>(NONE_ENTERING)
  // Whether the view has every value typed in: none waits, and it is at or after the last answer.
  const answeredView =
    entering.waiting === 0 &&
    (entering.answered === undefined ||
      (view?.sequence !== undefined && view.sequence >= entering.answered))
  // The next run the frame draws above Run, which instruction mode doesn't.
  const drawn = instructed ? undefined : shown?.nextRun
  // A run of what the person read: the engine refuses it once the block's next run is another (`NextRunChanged`).
  const read = (request: ViewRequest): ViewRequest =>
    request._tag === "RunBlock" && drawn !== undefined
      ? { ...request, nextRunVersion: drawn.version }
      : request
  // Ends once the engine answered, and the frame says what it answered.
  const ask = (request: ViewRequest): Effect.Effect<void> =>
    block.id === undefined || (instructionMode && !takenInInstructionMode(request))
      ? Effect.void
      : Effect.flatMap(following.act(block.id, read(request)), (line) =>
          Effect.sync(() => setSaid(line)),
        )
  const act = (request: ViewRequest) => {
    // A press of the block's run shows every error from then, as today's; a reset holds them back again.
    // Only the fields hold the run, by a view that has every value typed in: the press asks nothing.
    // Before then it goes to the engine after the values, which runs it or refuses it for the fields
    // that still hold it, so a press made while the last value is on its way is not lost.
    if (request._tag === "RunBlock") {
      const held = runNeedsInputOf(view) && answeredView
      setRevealed(held ? HELD : PRESSED)
      if (held) return
    } else if (request._tag === "ResetBlock") setRevealed(NONE_LEFT)
    Effect.runFork(ask(request))
  }
  // A view's lookup of its block (`ViewProps.lookup`): `done` gets what came of it unless the view stopped it.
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
  // As `ask`, ending with what the frame says of the answer: undefined when the engine took the
  // request. For a view that waits on the answer; Body draws them, which instruction mode never does.
  const tell = (request: ViewRequest): Effect.Effect<string | undefined> =>
    block.id === undefined
      ? Effect.succeed(undefined)
      : Effect.tap(following.act(block.id, read(request)), (line) =>
          Effect.sync(() => setSaid(line)),
        )
  // As `ask`, for a view that shows what the engine answered itself, so the frame says nothing of it.
  // Only Body's views take it, which instruction mode never draws.
  const answer = (request: ViewRequest): Effect.Effect<string | undefined> =>
    block.id === undefined ? Effect.succeed(undefined) : following.act(block.id, request)
  // A block this one waits for, cancelled from its blockers, as `ask` would; the answer shows here.
  const cancel: Cancel | undefined =
    instructionMode && !takenInInstructionMode({ _tag: "CancelBlock" })
      ? undefined
      : (target) => {
          Effect.runFork(
            Effect.flatMap(following.act(target, { _tag: "CancelBlock" }), (line) =>
              Effect.sync(() => setSaid(line)),
            ),
          )
        }
  // As `ask`, for a form's values, which instruction mode takes too; it ends with the answer's sequence.
  const enter = (
    values: Extract<ViewRequest, { readonly _tag: "SetValues" }>["values"],
    parts?: Extract<ViewRequest, { readonly _tag: "SetValues" }>["parts"],
  ) => {
    const id = block.id
    if (id === undefined) return Effect.succeed(undefined)
    return Effect.suspend(() => {
      setEntering((before) => ({ ...before, waiting: before.waiting + 1 }))
      return following.enter(id, values, parts)
    }).pipe(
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
      Effect.flatMap((entered) =>
        Effect.sync(() => {
          setSaid(entered.said)
          return entered.sequence
        }),
      ),
    )
  }
  // Its block's view draws what the run found in the form's place, as today's GitClone's summary.
  const foldedFor = useFoldedFor(
    block._tag === "Configured" && block.class === "task" && block.folds?.includes("form") === true,
    task?.status,
    task?.findings,
  )
  const formFolded = foldedFor !== undefined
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
        sections={withForm.sections ?? []}
        sequence={withForm.sequence}
        enter={enter}
        pick={following.pickPath}
        preview={following.previewMarkdown}
        runbook={runbook}
        session={session}
        onPage={onPage}
      />
    )
  // A value typed in place of an output its env reads, as the person's own: none while it runs.
  const id = block.id
  const onOutput =
    id === undefined || status?._tag === "Running"
      ? undefined
      : (output: Parameters<Following["enterOutput"]>[1], value: string | null) => {
          Effect.runFork(
            Effect.flatMap(following.enterOutput(id, output, value), (line) =>
              Effect.sync(() => setSaid(line)),
            ),
          )
        }
  // A task's next run, drawn from the document's props: `filled` keeps only the props a view
  // shows. An agent's request to run it draws it with no value to type: the person approves it as drawn.
  const nextRunView = (nextRun: NextRun, typed: typeof onOutput) =>
    written._tag === "Configured" ? (
      <NextRunView
        block={written}
        nextRun={nextRun}
        status={status}
        onPage={onPage}
        onOutput={typed}
      />
    ) : null
  // An agent's run of the next run the engine shows: its request draws it, by Approve, in place of the body.
  const approval = approvalOf(view)
  const approving =
    approval?.action === "run" &&
    approval.nextRunVersion !== undefined &&
    approval.nextRunVersion === shown?.nextRun?.version
  const nextRun = drawn === undefined || approving ? null : nextRunView(drawn, onOutput)
  // A task's own form, written in its markdown.
  const nested = block._tag === "Configured" && block.class === "form" && "nestedIn" in block
  // The auth view says a credential block's state in its own words.
  const drawsState =
    block._tag === "Configured" &&
    block.class === "credential" &&
    view?.class === "credential" &&
    view.credential !== undefined
  const bare = block._tag === "Configured" && drawsItself(block.class)
  const done = status?._tag === "Done"
  // Instruction mode offers a progress step the person's mark that they did it by hand.
  const marks =
    instructionMode && block._tag === "Configured" && block.step && block.id !== undefined
  const marked = marks && markedIn(view, instructionMode)
  // Marked done, it folds as a block done by a run does, as today's did.
  const doneOrMarked = done || marked
  const folds =
    block._tag === "Configured" && block.autoCollapse === true && foldsWhenDone(block.class)
  // Opened by the person since it was last done. Each time it is done, or no longer, it starts folded again.
  const [opened, setOpened] = useState(false)
  const [wasDone, setWasDone] = useState(doneOrMarked)
  if (wasDone !== doneOrMarked) {
    setWasDone(doneOrMarked)
    setOpened(false)
  }
  // Marks the step done, or takes the mark off. The click asks for what the view shows not yet;
  // a second click before the view changes asks again, and the engine does nothing.
  const toggleMark = (marking: BlockId) => () => {
    const toMark = !marked
    Effect.runFork(
      Effect.flatMap(following.markDone(marking, toMark), (line) =>
        Effect.sync(() => setSaid(line)),
      ),
    )
  }
  // Marking done a task whose run finishes the session finishes it (`MarkDone`), and the frame
  // celebrates as its run's view would: once, as the view goes from not marked to marked, which
  // is the engine taking the mark. Not for a click, since a second click or a refusal changes
  // nothing, and not for a block the window first draws marked, as a resumed session's.
  const finishes =
    block._tag === "Configured" && block.class === "task" && block.finishesSession === true
  const markedByEngine = view === undefined ? undefined : view.markedDone === true
  const wasMarkedByEngine = useRef<boolean | undefined>(undefined)
  useEffect(() => {
    if (finishes && wasMarkedByEngine.current === false && markedByEngine === true) celebrate()
    if (markedByEngine !== undefined) wasMarkedByEngine.current = markedByEngine
  }, [finishes, markedByEngine])
  // What it said of an answer is of the run before once the block starts over.
  const idle = status?._tag === "Idle"
  const [wasIdle, setWasIdle] = useState(idle)
  if (wasIdle !== idle) {
    setWasIdle(idle)
    if (idle) setSaid(undefined)
  }
  // An agent's Update waits for the person to approve the changes the block shows: they stay in sight.
  const folded =
    folds &&
    doneOrMarked &&
    !opened &&
    !(approval?.action === "run" && approval.nextFilesVersion !== undefined)
  const saying =
    said === undefined ? null : (
      <p className="block-said" role="status">
        {said}
      </p>
    )
  // Nothing hides in instruction mode: each block says its condition instead.
  const condition = instructionMode && block._tag === "Configured" ? showWhenOf(block) : undefined
  // For a block that reads view data: its latest read's state, or None before the engine sends one,
  // as before trust. A display block's frame says no more of it, so a test waits on this.
  const viewDataState =
    block._tag === "Configured" && viewDataDoesOf(block) !== undefined
      ? (shown?.viewData?._tag ?? "None")
      : undefined
  return (
    <section
      className={bare ? "block-bare" : "block"}
      hidden={shown?.hidden === true && !instructionMode}
      aria-label={`<${block.tag}> block`}
      id={block.id === undefined ? undefined : frameId(block.id)}
      data-folded={folded}
      data-class={block.class}
      data-status={status?._tag}
      data-outcome={done ? status.outcome : undefined}
      data-completed={marked || undefined}
      data-view-data={viewDataState}
      style={FRAME_STYLE}
    >
      {nested || bare ? null : (
        <>
          <header className="block-header">
            <StatusIcon
              kind={block.class}
              icon={block.class === "task" ? block.icon : undefined}
              status={status}
            />
            {block.title === undefined ? null : (
              <span className="block-title">{oneLine(block.title)}</span>
            )}
          </header>
          <div className="block-corner">
            {marks && block.id !== undefined ? (
              <MarkDoneButton
                marked={marked}
                name={block.title ?? block.idAsWritten ?? block.id}
                onToggle={toggleMark(block.id)}
              />
            ) : null}
            {block.id === undefined ? null : <BlockIdBadge id={block.idAsWritten ?? block.id} />}
            {folds && doneOrMarked ? (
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
          switching={view.class === "credential" && view.credential?._tag === "Switching"}
        />
      )}
      {/* A folded block shows only this: what the engine said of a click on its corner's mark. */}
      {folded ? saying : null}
      {folded ? null : (
        <>
          {bare || block.description === undefined ? null : (
            <p className="block-description">
              {block.descriptionTree === undefined ? (
                <ScriptText text={block.description} />
              ) : (
                <InlineMarkdown tree={block.descriptionTree} runbook={runbook} session={session} />
              )}
            </p>
          )}
          {view?.filesOnDisk === undefined ? null : (
            <ScriptChange block={view.block} onDisk={view.filesOnDisk} onPage={onPage} />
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
              {block.class === "display" ? children : null}
            </>
          ) : (
            <>
              {status === undefined || instructed || nested || drawsState ? null : (
                <Status
                  status={status}
                  blockersAtActions={block.class === "task"}
                  holdsRoom={block._tag === "Configured" && holdsSize(block)}
                  onPage={onPage}
                  running={runWords(task).running}
                  done={runWords(task).done}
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
                    block.class === "task" && shown?.viewData !== undefined ? (
                      <InstructedView
                        block={block}
                        view={view}
                        act={act}
                        lookup={lookup}
                        hidden={hidden}
                        onPage={onPage}
                        runbook={runbook}
                        session={session}
                        values={shown.values}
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
                    lookup={lookup}
                    answer={answer}
                    tell={tell}
                    cancel={cancel}
                    hidden={hidden}
                    fields={fields}
                    foldedFor={foldedFor}
                    held={
                      revealed._tag === "Held" && runNeedsInputOf(view) ? (
                        <ErrorCount fields={withForm?.fields ?? []} />
                      ) : null
                    }
                    nextRun={nextRun}
                    instructionMode={instructionMode}
                    onPage={onPage}
                    runbook={runbook}
                    session={session}
                    values={shown?.values}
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

/**
 * The icon in a task's or a credential block's left column, as today's
 * Command and AwsAuth draw it: the block's own picture while nothing
 * happened (a sign-in's a key), then a spinner, a tick, a warning or a
 * cross. A task whose block names no picture has no column, as today's
 * Template has none. It says nothing a screen reader needs: the status
 * says it in words, or its buttons that it can run.
 */
function StatusIcon({
  kind,
  icon: named,
  status,
}: {
  readonly kind: DocumentBlock["class"]
  readonly icon: IconName | undefined
  readonly status: BlockStatus | undefined
}) {
  const icon = iconOf(kind, named, status)
  // One of lucide's, picked by status: drawn with createElement, as today's StatusIcon (statusStyles.ts).
  return icon === undefined
    ? null
    : createElement(icon, { className: "block-icon", "aria-hidden": "true" })
}

function iconOf(
  kind: DocumentBlock["class"],
  named: IconName | undefined,
  status: BlockStatus | undefined,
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
  switch (status?._tag) {
    case "Running":
      return Loader2
    case "Done":
      return status.outcome === "success" ? CheckCircle : AlertTriangle
    case "Failed":
    case "Misconfigured":
      return XCircle
    case undefined:
    case "Idle":
    case "Blocked":
    case "NeedsInput":
      return idle
    default: {
      const unhandled: never = status
      throw new Error(`The frame has no icon for the status ${JSON.stringify(unhandled)}.`)
    }
  }
}

/**
 * What a done block says without words of its own: its block's word for a
 * pass (`TaskLabels.done`) or "Done"; a warning its script's exit code gave
 * says what that code means here, where the state shows, as the log holds
 * only what the script printed.
 */
function doneWords(
  status: Extract<BlockStatus, { readonly _tag: "Done" }>,
  done: string | undefined,
): string {
  if (status.outcome === "success") return done ?? "Done"
  return status.exitCode === undefined
    ? "Done, with warnings"
    : `Done, with warnings: exit code ${status.exitCode} keeps the outputs, and the blocks after it can run.`
}

/**
 * The prop that holds a task's own words for `status`, of its `messages`
 * (`TaskMessages` in the block contract): while it runs, once done with a
 * pass or a warning, and once what it ran failed by its exit code. None
 * for any other status: a cancel, a time limit or a failure before the
 * script ran says what happened in the frame's words.
 */
function messagePropFor(messages: TaskMessages, status: BlockStatus): string | undefined {
  switch (status._tag) {
    case "Running":
      return messages.running
    case "Done":
      return status.outcome === "success" ? messages.success : messages.warning
    case "Failed":
      return status.error._tag === "TaskFailed" && status.error.exitCode !== undefined
        ? messages.failure
        : undefined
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

/**
 * The block's own words for `status` (`messagePropFor`), drawn from its
 * markdown tree as the engine filled it, or as text where it sent none.
 * Undefined for a block that names none for it, or whose text is empty.
 */
function messageOf(
  block: Configured,
  status: BlockStatus,
  runbook: string,
  session: string,
): ReactNode | undefined {
  // Only a task names its messages.
  const messages = block.class === "task" ? block.messages : undefined
  const prop = messages === undefined ? undefined : messagePropFor(messages, status)
  const { props } = block
  if (prop === undefined || typeof props !== "object" || props === null) return undefined
  const text = new Map(Object.entries(props)).get(prop)
  if (typeof text !== "string" || text.trim() === "") return undefined
  const tree = block.markdown?.[prop]
  return tree === undefined ? (
    <ScriptText text={text} />
  ) : (
    <InlineMarkdown tree={tree} runbook={runbook} session={session} />
  )
}

/**
 * A block's status, in words: the frame's, or the block's own message for
 * it (`messageOf`). None while it is ready or needs a value.
 */
function Status({
  status,
  blockersAtActions,
  holdsRoom,
  onPage,
  running,
  done,
  message,
  cancel,
  kept,
}: {
  readonly status: BlockStatus
  /** A task says what it waits for at its buttons, as today's do (`TaskView`), not here. */
  readonly blockersAtActions: boolean
  /** The block holds its size (`holdsSize`): where the frame draws no line, it keeps the room of one. */
  readonly holdsRoom: boolean
  readonly onPage: ReadonlySet<string>
  /** What it says while the block runs (`runWords`). */
  readonly running: string
  /** What it says once a run is done with a pass, in place of "Done": the block's own, if it has one. */
  readonly done: string | undefined
  /** The block's own words for its status, drawn: none says the frame's. */
  readonly message: ReactNode | undefined
  /** Cancels a block it waits for (`Blockers`). */
  readonly cancel: Cancel | undefined
  /** It was cancelled after a done run, whose outputs it keeps (`BlockView.keptOutputs`). */
  readonly kept: boolean
}) {
  // The line's own element and class, so the room it holds is its height. Its text is a no-break
  // space: a plain one alone collapses, and the line would hold no room.
  const held = holdsRoom ? (
    <p className="block-status" aria-hidden="true" style={UNSEEN}>
      {"\u00a0"}
    </p>
  ) : null
  switch (status._tag) {
    // Nothing, as today's: a ready block's buttons say it can run, and an
    // empty field says under it that it needs a value. A block that holds
    // its size keeps the room of the line its run brings.
    case "Idle":
    case "NeedsInput":
      return held
    case "Blocked":
      return blockersAtActions ? held : <Blockers by={status.by} onPage={onPage} cancel={cancel} />
    case "Running":
      return <p className="block-status">{message ?? `${running}...`}</p>
    case "Done":
      return <p className="block-status">{message ?? doneWords(status, done)}</p>
    case "Failed":
      return <p className="block-status">{message ?? failure(status.error, kept, onPage)}</p>
    case "Misconfigured":
      return <p className="block-status">Its configuration has errors, so it doesn't run.</p>
    default: {
      const unhandled: never = status
      throw new Error(`The frame has no words for the status ${JSON.stringify(unhandled)}.`)
    }
  }
}

/**
 * Why a block did not finish, in words. A cancel after a done run says the
 * blocks that read it still use that run's outputs (`kept`), and that
 * nothing is known of what the cancelled run changed. A run that failed for
 * a block's credential links to that block (`credentialFailure`).
 */
function failure(error: Failure, kept: boolean, onPage: ReadonlySet<string>): ReactNode {
  switch (error._tag) {
    // A TaskFailed message says its exit code, when it has one.
    case "TaskFailed":
      return error.credential === undefined
        ? failed(error.message)
        : credentialFailure(error.message, error.credential, onPage)
    case "PathOutsideRoot":
    case "CredentialError":
      return failed(error.message)
    case "TaskCancelled":
      return kept
        ? "Cancelled. Blocks that read this one still use its earlier outputs, and the cancelled run may have changed things."
        : "Cancelled"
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

/**
 * "Failed:", the prop it names when it names one, then its message, which
 * may quote the runbook: each invisible character in it marked, its line
 * breaks kept.
 */
function failed(message: string, prop?: string): ReactNode {
  return (
    <>
      {prop === undefined ? "Failed: " : `Failed: \`${prop}\` `}
      <ScriptText text={message} />
    </>
  )
}

/**
 * A run that failed for `credential.block`'s credential, with a link to that
 * block, the one the run relied on. The run's words, which say what
 * happened for every kind (an expired login's are the engine's,
 * `credentialFailed`), then the link.
 */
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

/** What a block needs of a block it waits for, after that block's id. */
function need(capability: Capability): string {
  switch (capability) {
    case "values":
      return "to have its values"
    case "run":
    case "env":
      return "to run successfully"
    case "git-credential":
      return "to sign in to Git"
    case "repository":
      return "to clone its repository"
    default: {
      const unhandled: never = capability
      throw new Error(`The frame has no words for the capability ${String(unhandled)}.`)
    }
  }
}

/** Which of two blocks that may not run at once runs alone, before "runs alone". */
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

/**
 * A warning the engine posted under a block's description
 * (`BlockView.notices`), its heading over its message: what a resumed
 * session found gone of the block's run, in the block's words, as today's
 * GitClone says "This block's repository is gone" (GitClone.tsx); or that
 * its run used the PATH from before. Each goes when the block runs again
 * or is reset.
 */
function BlockNotice({
  notice,
}: {
  readonly notice: NonNullable<ViewOf<"task">["notices"]>[number]
}) {
  return (
    <>
      {/* So a notice posted mid-run, as a PATH not read again is, is announced. */}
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

/** A block a blocked block waits for, and what it waits for that block to do. */
interface Waiting {
  readonly key: string
  readonly block: BlockView["block"]
  readonly reason: ReactNode
}

/** Asks the engine to cancel `block`'s run, as its own Cancel does, from a frame that waits for it. */
type Cancel = (block: BlockView["block"]) => void

/**
 * What a blocked block waits for: trust, and each block it waits for, as a
 * link to it. With `cancel`, a block it waits for whose view offers a
 * cancel (`BlockView.actions`), as a running one does, has a button that
 * cancels it, as today's "Stop" beside "Waiting for a running block" did.
 * The values it waits for come first, as today's "Waiting for input
 * values": each form's empty fields by their labels, as the form says
 * them (`ValuesWaited`), then a line that says to fill them in.
 */
function Blockers({
  by,
  onPage,
  cancel,
}: {
  readonly by: ReadonlyArray<Blocker>
  readonly onPage: ReadonlySet<string>
  readonly cancel?: Cancel | undefined
}) {
  let untrusted = false
  const waiting: Waiting[] = []
  const values: Waiting[] = []
  for (const blocker of by)
    switch (blocker._tag) {
      case "Untrusted":
        untrusted = true
        break
      case "WaitingFor": {
        const { block, capability } = blocker
        if (capability === "values")
          values.push({
            key: `${block} ${capability}`,
            block,
            reason: <ValuesWaited block={block} onPage={onPage} />,
          })
        else waiting.push({ key: `${block} ${capability}`, block, reason: need(capability) })
        break
      }
      case "EmptyInput": {
        const { block, input } = blocker
        values.push({
          key: `${block} input ${input}`,
          block,
          reason: (
            <>
              {/* By its label, as a form's own empty fields are: a map's key stays after it. */}
              <code>{oneLine(fieldLabel(input))}</code> in{" "}
              <BlockLink block={block} onPage={onPage} />
            </>
          ),
        })
        break
      }
      case "TenantUnreachable": {
        const { block, role } = blocker
        waiting.push({
          key: `${block} tenant ${role}`,
          block,
          reason: <TenantWaited block={block} role={role} />,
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
  return (
    <div className="block-blockers">
      <AlertTriangle aria-hidden="true" />
      <div>
        {untrusted ? <p>Waiting for you to trust this runbook.</p> : null}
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
        {waiting.length === 0 ? null : (
          <>
            <p>Waiting for:</p>
            <ul>
              {waiting.map(({ key, block, reason }) => (
                <li key={key}>
                  <BlockLink block={block} onPage={onPage} /> {reason}
                  {cancel === undefined ? null : <CancelWaited block={block} cancel={cancel} />}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  )
}

/**
 * The fields a blocked block waits for in the form `block`, by their
 * labels, as the form says it needs them (its `NeedsInput` status), each
 * marked as one line (`oneLine`), then the form, linked. A form that says
 * none, or isn't followed, is named alone.
 */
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

/**
 * What a block waits for a sign-in to reach: the role's tenant, named as
 * its row names the role, and why the sign-in cannot, from the row the
 * sign-in's view holds. A role its row no longer lists is named alone.
 */
function TenantWaited({
  block,
  role,
}: {
  readonly block: BlockView["block"]
  readonly role: string
}) {
  const view = useBlockView(block)
  const state = view?.class === "credential" ? view.credential : undefined
  const row =
    state?._tag === "Ready" ? state.reach?.find((candidate) => candidate.role === role) : undefined
  const why = row === undefined ? undefined : whyUnreached(row.status)
  return `to reach the ${row?.label ?? role} tenant${why === undefined ? "" : `, ${why}`}`
}

/** A Cancel for `block`, which a blocked block waits for, while the engine offers its cancel. */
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

/**
 * The block's foot, as today's draws a script block's: full-width bars
 * under its icon column. A task's plan first, once a run has written one,
 * then its log, from before any run, then its outputs, then a source view
 * for each script file it names. Once a run
 * has ended, its panels take a tint from how (`data-panel-tone`: success,
 * warn or fail), which bg-panel reads (theme.css), as today's. A task that
 * runs no process has no log, as today's Template has none, unless its run
 * wrote lines, which say what it left undone. Instruction
 * mode shows the script in the instruction, so the frame draws no foot
 * there.
 */
function Foot({
  block,
  view,
  runbook,
  factsAbove,
}: {
  readonly block: Configured
  readonly view: BlockView | undefined
  /** The runbook file, which its log's prompt for an LLM names. */
  readonly runbook: string
  /** The script files whose language and lines its next run says above its buttons. */
  readonly factsAbove: ReadonlySet<string>
}) {
  const { id } = block
  // The log, which View Plan's Show in logs asks for a unit's lines.
  const logs = useRef<LogViewHandle>(null)
  // Only a task runs script files, and has a log and outputs at its foot.
  const scriptFiles = block.class === "task" ? (block.scriptFiles ?? []) : []
  const task = block.class === "task" && view?.class === "task" ? view : undefined
  // A task that runs no process logs only what went wrong (Template's skipped links).
  const log =
    block.class === "task" &&
    task !== undefined &&
    (block.effects.includes("process") || (task.log?.total ?? 0) > 0)
  if (task === undefined && (id === undefined || scriptFiles.length === 0)) return null
  // Its own view shows what a run found, so its foot stays as it was through the run.
  const quiet = holdsSize(block)
  return (
    <div className="block-foot" data-panel-tone={toneOf(task?.status)}>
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
          startsFolded={block.class === "task" && block.folds?.includes("outputs") === true}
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

/**
 * A task's plan, as today's ScriptBlock draws it above its log. Show in
 * logs asks the log for a unit's lines, and is there for a unit whose
 * `[unit]` a line of the log has as the log shows it, colors taken out:
 * the lines the log holds, as its search reads them.
 */
function FootPlan({
  block,
  page,
  plan,
  logs,
}: {
  readonly block: BlockView["block"]
  /** The page of the run's log the window follows. */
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

/**
 * What a task that folds its form (`foldsForm`, `TaskFold`) draws in the
 * form's place: the findings of a run done with a pass (`foldedFindings`;
 * the engine sends none while a run goes), and, while a run started from
 * them goes, still those, which its view is given, so the form and the
 * view don't trade places for the length of a run the view starts. A run
 * that ends without them, failed or cancelled, gives the form back.
 * Undefined for a task that folds no form.
 */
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

/** How a task's latest run ended, as its panels' tint names it: none while it runs or before it has run. */
function toneOf(status: BlockStatus | undefined): "success" | "warn" | "fail" | undefined {
  if (status?._tag === "Done") return status.outcome === "success" ? "success" : "warn"
  return status?._tag === "Failed" ? "fail" : undefined
}

/** The block's own view, or its class's default. Credential blocks get theirs with their first blocks. */
function Body({
  block,
  view,
  act,
  lookup,
  answer,
  tell,
  cancel,
  hidden,
  fields,
  foldedFor,
  held,
  nextRun,
  instructionMode,
  onPage,
  runbook,
  session,
  values,
  viewData,
  nextFiles,
  children,
}: {
  readonly block: Configured
  readonly view: BlockView | undefined
  readonly act: (request: ViewRequest) => void
  /** The block's lookup, for its view (`ViewProps.lookup`). */
  readonly lookup: ViewProps<Schema.Json>["lookup"]
  /** As `act`, and gives what to tell the person of the answer, for a view that says it itself. */
  readonly answer: (request: ViewRequest) => Effect.Effect<string | undefined>
  /** As `act`, ending with what the frame said of the answer: undefined when the engine took it. */
  readonly tell: (request: ViewRequest) => Effect.Effect<string | undefined>
  /** Cancels a block it waits for, from the blockers it draws. */
  readonly cancel: Cancel | undefined
  /** What the person hid in the block's runbook, for its own view. */
  readonly hidden: Hidden
  /** The block's fields, a form's or a task's own, drawn. */
  readonly fields: ReactNode
  /** What its view draws in place of its folded form (`useFoldedFor`): undefined while the form shows. */
  readonly foldedFor: Schema.Json | undefined
  /** How many errors its fields have, under its buttons, after a press they held (`ErrorCount`), or nothing. */
  readonly held: ReactNode
  /** A task's next run, drawn (`NextRunView`), or nothing. */
  readonly nextRun: ReactNode
  /** Whether the window is in instruction mode, where the frame offers no action: it runs nothing. */
  readonly instructionMode: boolean
  /** The ids of the blocks on the page, which a link to one scrolls to. */
  readonly onPage: ReadonlySet<string>
  /** The runbook file. */
  readonly runbook: string
  /** The id of the session that has it open. */
  readonly session: string
  /** The values its view is sent (`ShownView.values`), for a block whose view is sent them. */
  readonly values: ShownView["values"]
  /** What the engine last read for its view (`ShownView.viewData`), for a block that declares it. */
  readonly viewData: ShownView["viewData"]
  /** What its next run would write (`ShownView.nextFiles`), for a task that renders its output. */
  readonly nextFiles: ShownView["nextFiles"]
  readonly children: ReactNode
}) {
  const drawn = useContext(ViewsContext)
  const following = useContext(FollowingContext)
  const Own = drawn[variantViewKey(block)] ?? drawn[block.block]
  const sessionFolder = useSessionFolder()
  const assetOf = (url: string) => assetUrl(url, session)
  const blockersOf = (by: ReadonlyArray<Blocker>) => (
    <Blockers by={by} onPage={onPage} cancel={cancel} />
  )
  // Drawn under a field of the block's own form, which a form's or a task's frame holds (`FieldSlots`).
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
  // A display or credential block's own view is its whole body.
  if (
    Own !== undefined &&
    (block.class === "display" || block.class === "credential") &&
    block.props !== undefined
  )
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
          {...(values === undefined ? {} : { values })}
          {...(viewData === undefined ? {} : { viewData })}
        >
          {children}
        </Own>
      </div>
    )
  // A form's view gets its fields, and a task's what its latest run found.
  const form = view?.class === "form" ? view : undefined
  const task = view?.class === "task" ? view : undefined
  // The fields of the block's own form, which a form block's and a task's both have.
  const ownFields = form?.fields ?? task?.fields
  // What its latest run found, or, through a run started from its folded form, what it was folded for.
  const findings = task?.findings ?? foldedFor
  // A form's or a task's own view takes the place of its markdown children,
  // which it gets to draw where it chooses, and its class's default draws
  // below it. One that writes none of the props it shows gets none
  // (`DocumentBlock.props`).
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
        {...(values === undefined ? {} : { values })}
        {...(viewData === undefined ? {} : { viewData })}
        {...(ownFields === undefined ? {} : { fields: ownFields })}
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
              view={task}
              blockers={
                task?.status._tag === "Blocked" ? (
                  <Blockers by={task.status.by} onPage={onPage} cancel={cancel} />
                ) : null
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
    // views.ts requires a view for every display block: this is one the document sent no props for.
    case "display":
      return <div className="block-body">{children}</div>
    case "form": {
      const setByView = form === undefined ? undefined : outputsSetByView(form)
      return (
        <FieldSlots>
          <div className="block-body">
            {own}
            {setByView === undefined ? fields : <Outputs outputs={setByView} />}
            {/* A task's own form has no Submit: the task's run uses its values. A view's own form takes none: its view submits. */}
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
      const credential = view?.class === "credential" ? view : undefined
      return (
        <div className="block-body">
          {children}
          <AuthView
            state={credential?.credential}
            takes={credential?.credentialActions ?? []}
            act={act}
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

/**
 * The values of a form whose every field its own view sets
 * (`FieldView.readOnly` `view`), as a block's outputs are drawn: today's
 * Iframe lists what its page set so, in a footer, and has no fields and no
 * Submit. A field its view has not set is not listed, and a form that was
 * reset lists none: it keeps its values, but its page set none of them
 * since. Undefined for any other form.
 */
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

/**
 * What shows a form's errors (`ShownErrors`), and whether the latest press
 * of the block's run was one its own fields held (`Held`): it showed every
 * error and asked nothing, and the frame counts them under its buttons.
 */
type Revealed = ShownErrors | { readonly _tag: "Held" }

const NONE_LEFT: Revealed = { _tag: "Left", fields: new Set() }
const PRESSED = { _tag: "All" } as const satisfies ShownErrors
const HELD: Revealed = { _tag: "Held" }

type Sequence = NonNullable<BlockView["sequence"]>

/**
 * The values typed in a block's fields that the engine has not answered
 * (`waiting`), and the latest sequence it answered one with
 * (`SetValuesResult.sequence`), which a view has them all at or after.
 */
interface Entering {
  readonly waiting: number
  readonly answered: Sequence | undefined
}

const NONE_ENTERING: Entering = { waiting: 0, answered: undefined }

/** The later of two sequences, either of which may be absent. */
const laterOf = (one: Sequence | undefined, other: Sequence | undefined): Sequence | undefined =>
  one === undefined ? other : other === undefined ? one : Math.max(one, other)

/** A button of a block's action row: its words, what it asks the engine, how it looks, and whether it is off. */
interface Action {
  readonly label: string
  readonly request: ViewRequest
  readonly look: ButtonLook
  /** Off: drawn, as today's, but the engine doesn't offer its action now. */
  readonly off: boolean
}

/**
 * A task's run button as its next files offer it (`updateOffer`): as it
 * is, waiting, gone, or naming the files shown.
 */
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
    case "Update":
      return [{ ...button, request: { _tag: "RunBlock", nextFilesVersion: offer.version } }]
    default: {
      const unhandled: never = offer
      throw new Error(`The task view has no button for ${JSON.stringify(unhandled)}.`)
    }
  }
}

/**
 * What a task's run is called, on its button and in its status while it
 * runs, unless its block says. The status adds "...", as today's
 * "Running..." does.
 */
const RUN_WORDS: TaskLabels = { run: "Run", running: "Running" }

/** What a task's run is called: its block's own words for now (`BlockView.labels`), or Run and Running. */
function runWords(view: ViewOf<"task"> | undefined): TaskLabels {
  return view?.labels ?? RUN_WORDS
}

/** Whether the task's run has ended, done or failed: not one that is idle, running or awaited. */
const hasEnded = (view: ViewOf<"task"> | undefined): boolean =>
  view?.status._tag === "Done" || view?.status._tag === "Failed"

/**
 * What a task's run button says: its run word, or once a run has ended,
 * done or failed, its word for another (`TaskLabels.again`) if it has one.
 * A task that renders its output also says it while it shows its next
 * files (`ShownView.nextFiles`), as after a reset: what it wrote is there,
 * so its run is an update of it.
 */
function runLabel(view: ViewOf<"task"> | undefined, nextFiles: ShownView["nextFiles"]): string {
  const words = runWords(view)
  return hasEnded(view) || nextFiles !== undefined ? (words.again ?? words.run) : words.run
}

/** What a default view's run and reset buttons say: a task's reset only if its block names one. */
interface ButtonWords {
  readonly run: string
  readonly reset: string | undefined
}

/**
 * What a form's run and reset do: its reset undoes its submit and keeps its
 * values (the engine's `resetBlock`), so it is not called Reset beside the
 * fields' own Resets.
 */
const FORM_WORDS: ButtonWords = { run: "Submit", reset: "Undo Submit" }

/**
 * Which of today's action rows a block draws:
 * - `script`: a task with no form of its own, as today's Command, Check
 *   and Prerequisites. A small outline run and a red Stop with a square,
 *   each drawn, off while it can't act. A task that runs no process has
 *   nothing to stop until its run can be: its Stop shows only then.
 * - `ownForm`: a task with a form of its own, as today's GitClone and
 *   Template. Its run is a small filled button, as Clone and Create Pull
 *   Request are, drawn, off while it can't act, and a red Cancel shows
 *   while its run can be cancelled. A block that declares a larger one
 *   (`TaskLabels.size`), as Template's Generate, has that.
 * - `form`: a form's Submit, filled, drawn, off while anything but its
 *   own fields holds it, and Undo Submit once submitted.
 *
 * A task's reset button shows only where its block names its words
 * (`TaskLabels.reset`), which today's tasks have none of but GitClone's
 * Clone again, and only once a run has ended, never while it runs, where it
 * would sit by Stop and a misclick would undo the run. In the `script` row
 * it is a quiet text button after Stop, done or failed. In the `ownForm`
 * row it is an outline button in place of the run once the task is done, as
 * today's Clone again is: a failed run keeps its form and its run. While
 * the form is folded (`folded`, `TaskFold`), its view draws in its place
 * what comes next, so the row draws no run: only the reset, if the block
 * names one, and Cancel while a run can be cancelled.
 */
type ActionRow =
  | { readonly _tag: "script"; readonly runsProcess: boolean }
  | { readonly _tag: "ownForm"; readonly folded: boolean }
  | { readonly _tag: "form" }

/** Today's small outline button (ScriptBlock.tsx). */
const OUTLINE: ButtonLook = { variant: "outline", size: "sm" }

/** A quiet text button, for a task's Reset. */
const QUIET: ButtonLook = {
  variant: "ghost",
  size: "sm",
  className: "text-muted-foreground hover:text-foreground",
}

/** Today's red outline button, Stop's and GitClone's Cancel (ScriptBlock.tsx, GitClone.tsx). */
const RED =
  "text-destructive hover:text-destructive hover:bg-destructive-muted disabled:text-muted-foreground disabled:hover:bg-transparent"

/** The button an action is drawn as, if any: a form's values, an agent's review and a sign-in's own have none. */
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

/**
 * The buttons `row` draws while the engine offers `actions`, labelled with
 * `words`, in today's order: the run, its stop, then a reset the engine
 * offers and the block names. The run is on too while only the block's own
 * fields hold it (`runNeedsInput`): its press shows their errors.
 */
export function buttonsFor(
  // Only a form or a task has buttons a default view draws, and fields that may hold its run.
  {
    actions,
    runNeedsInput,
    status,
    labels,
  }: Pick<ViewOf<"form" | "task">, "actions" | "runNeedsInput" | "status"> &
    Pick<ViewOf<"task">, "labels">,
  row: ActionRow,
  words: ButtonWords,
): ReadonlyArray<Action> {
  const offered = new Set(actions.map(buttonOf))
  const run = (look: ButtonLook): Action => ({
    label: words.run,
    request: { _tag: "RunBlock" },
    // The size its block declares (`TaskLabels.size`) takes the row's.
    look: labels?.size === undefined ? look : { ...look, size: labels.size },
    off: !offered.has("run") && runNeedsInput !== true,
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

/** A row of today's buttons, each asking the engine for its request. */
function Actions({
  buttons,
  act,
}: {
  readonly buttons: ReadonlyArray<Action>
  readonly act: (request: ViewRequest) => void
}) {
  if (buttons.length === 0) return null
  return (
    <div className="block-actions">
      {buttons.map(({ label, request, look: { icon, ...look }, off }) => (
        <Button key={label} type="button" {...look} disabled={off} onClick={() => act(request)}>
          {icon === undefined ? null : createElement(icon, { "aria-hidden": "true" })}
          {label}
        </Button>
      ))}
    </div>
  )
}

/** How today's app draws a button. */
interface ButtonLook {
  readonly variant: "default" | "outline" | "ghost"
  readonly size: "default" | "sm"
  readonly className?: string
  /** Before its words, as today's Stop's square. */
  readonly icon?: LucideIcon
}

/**
 * A task's default view: what its next run would write, for one that
 * renders its output, what it waits for, and its buttons, or the
 * question its run asks in their place (`BlockView.question`). Its log
 * and outputs are at the block's foot (`Foot`).
 */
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
  /** What it waits for, drawn above its buttons, as today's (`Blockers`). */
  readonly blockers: ReactNode
  /** Which of today's action rows it draws (`ActionRow`). */
  readonly row: ActionRow
  readonly act: (request: ViewRequest) => void
  /** As `act`, ending with what the frame said of the answer, for the block's question. */
  readonly tell: (request: ViewRequest) => Effect.Effect<string | undefined>
  /** Its run button's label (`runLabel`). */
  readonly run: string
  /** What its next run would write (`ShownView.nextFiles`), for a task that renders its output. */
  readonly nextFiles: ShownView["nextFiles"]
}) {
  const read = useNextFiles(view?.block, nextFiles)
  const offer = updateOffer(nextFiles, read, hasEnded(view))
  return (
    <>
      <NextFilesView state={nextFiles} shown={read} />
      {/* Until the engine says which it takes, none. */}
      {blockers}
      {view === undefined ? null : view.question === undefined ? (
        <Actions
          buttons={buttonsFor(view, row, { run, reset: view.labels?.reset }).flatMap((button) =>
            runButtonFor(button, offer),
          )}
          act={act}
        />
      ) : (
        // A question about another subject, or from another asker, starts over: open, and focused anew.
        <BlockQuestion
          key={`${view.question.origin} ${view.question.subject}`}
          question={view.question}
          tell={tell}
        />
      )}
    </>
  )
}

/** Labels as a sentence says them: "A", "A or B", "A, B or C". */
const orList = (labels: ReadonlyArray<string>) =>
  labels.length < 2 ? labels.join("") : `${labels.slice(0, -1).join(", ")} or ${labels.at(-1)}`

/**
 * The question a task's run asks before it starts (`BlockView.question`),
 * in its block's words, as today's GitClone asks before it clones over a
 * folder: a warning icon, its heading, what it is about on a line of its
 * own (its `subjectLabel`, such as the folder in the session's working
 * folder, or else its `subject`, the whole `subject` on hover), its
 * message, and a button for each of its choices, in the block's order, a
 * destructive one in today's red, then Cancel, which withdraws the
 * question and leaves the block as it was. Each answer is the engine's,
 * naming the subject: a run with `answer`, or CancelBlock with it, which
 * stops no run another window's answer started.
 *
 * It takes one answer at a time, as ApprovalRequest does: its buttons are
 * off from a press until the engine answers, and stay off once the engine
 * took the answer, until the question goes or another is asked. Escape is
 * Cancel. The person's own question puts the focus on Cancel, the one
 * answer that changes nothing; an agent's takes no focus, as the person
 * may be typing elsewhere. Tab follows the block's order, so from Cancel
 * the first choice is the furthest back.
 */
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
  // Bound to this question, as the answers are: once another answer took it, it stops nothing.
  const cancel = () => send({ _tag: "CancelBlock", subject })
  const escape = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return
    event.preventDefault()
    cancel()
  }
  const agentAsks =
    origin === "agent"
      ? `An AI agent asks to run this block. ${orList(choices.map(({ label }) => label))} approves its run, which runs on this machine with your credentials. Cancel denies it.`
      : undefined
  return (
    <>
      {/* So a question asked as the person or an agent asks for the run is announced. */}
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
            {/* The engine marked each invisible character in both, so each shows as it is. */}
            <code title={subject}>{subjectLabel ?? subject}</code>
          </p>
          <p className="block-question-message">{message}</p>
          <div className="block-actions">
            {/* Each answer names the subject it was given for: the engine asks again if that changed. */}
            {choices.map((choice) => (
              <Button
                key={choice.key}
                type="button"
                // Only a choice the person alone gives is destructive.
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
              autoFocus={origin === "person"}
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

/** Today's mask for a sensitive value: of a fixed length, so it doesn't tell the value's. */
const SENSITIVE_MASK = "••••••••"

/**
 * Today's table cut a value at 100 characters, the whole of it on hover: a
 * value longer than that has its whole on hover here too, and app.css cuts
 * it to three lines, about as long, so its text stays whole for a find or a
 * copy of the page. A value is one line, as today's is: a line break in it
 * is drawn as a mark, in the chip and on hover.
 */
const SHOWN_CHARS = 100

/** An output as Copy JSON gives it: a hidden one redacted, as today's. */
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

/**
 * The outputs the block gives the blocks that read it, by name, as today's
 * View Outputs (ViewOutputs.tsx) draws them: a bar with their count that
 * folds them, open from the start, as today's Command's are once a run
 * gave some, or folded, as today's GitClone's (`startsFolded`), and Copy
 * JSON beside it. Today's Name and Value head the list, for the eye: a
 * screen reader reads each name and value as the list says them. Each
 * value is text, a path in the session's folder shown from `session`
 * (`sessionFolder.ts`), cut to three lines, its whole on hover when it
 * shows otherwise, with its own copy button, which copies the whole, or
 * a mask for a hidden one, whose value the window never gets. A task's
 * latest done run's, also once a rerun after it was cancelled
 * (`BlockView.keptOutputs`). The bar carries the badge of outputs from an
 * earlier run (`fromEarlierRun`), as today's does.
 */
function Outputs({
  outputs,
  startsFolded = false,
  holdsRoom = false,
  fromEarlierRun = false,
}: {
  readonly outputs: ViewOf<"form" | "task" | "credential">["outputs"]
  /** Folded until the person opens them (`DocumentBlock.folds`). */
  readonly startsFolded?: boolean
  /** With none, the bar is drawn unseen, so its room is held and the block doesn't grow when they come (`holdsSize`). */
  readonly holdsRoom?: boolean
  readonly fromEarlierRun?: boolean
}) {
  const [open, setOpen] = useState(!startsFolded)
  const { result, copy: copyText } = useCopyToClipboard()
  // Whose button was clicked last: an output's name, or Copy JSON's. It shows the check mark while the copy is Copied.
  const [last, setLast] = useState<string | typeof ALL>()
  const named = Object.entries(outputs)
  // The bar of none, drawn as the bar of some is, so its room can't differ from it.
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
      aria-hidden={held ? "true" : undefined}
      style={held ? UNSEEN : undefined}
      inert={held || undefined}
    >
      <div className="block-outputs-bar">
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
        <div className="block-outputs-head" aria-hidden="true" hidden={!open || held}>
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

/** Copy JSON's mark in `copied`: not an output's name. */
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

/**
 * A block in instruction mode: its markdown, its own form's fields, its
 * own view with its view data, then its instruction, once the engine sent it.
 */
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
  /** A task's own view, with its view data (`InstructedView`), or nothing. */
  readonly drawnAbove: ReactNode
  /** The runbook and session a text step's markdown is walked with, as a form's descriptions are. */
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

/**
 * In instruction mode, the own view of a task with view data
 * (`ShownView.viewData`), drawn above its instruction, so the person sees
 * what it read, as TemplateInline's file rendered, and writes it
 * themselves, as today's TemplateInline shows its file there and writes
 * nothing. It gets the view data, the blockers and the asset URLs as in
 * `Body`, and no markdown children, which the instruction's body draws.
 * Its `act` is the frame's, which in instruction mode sends nothing but a
 * form's values.
 */
function InstructedView({
  block,
  view,
  act,
  lookup,
  hidden,
  onPage,
  runbook,
  session,
  values,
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
  readonly values: ShownView["values"]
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
      // Drawn only in instruction mode, above the task's instruction.
      instructionMode
      viewData={viewData}
      {...(sessionFolder === undefined ? {} : { sessionFolder })}
      {...(values === undefined ? {} : { values })}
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
      // A step with no tree nests too deep to draw: its markdown as written.
      return step.tree === undefined ? (
        <p>{step.markdown}</p>
      ) : (
        <Markdown document={{ tree: step.tree, blocks: [] }} runbook={runbook} session={session} />
      )
    case "code":
      // One click selects the whole command, to copy with the keyboard (app.css).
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
