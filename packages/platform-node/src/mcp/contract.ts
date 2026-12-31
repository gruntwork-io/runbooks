import { Schema } from "effect"
import type { Rpc, RpcSchema } from "effect/rpc"
import {
  APPROVED_CREDENTIAL_ACTIONS,
  DOCS_URL,
  type EngineCommand,
  LIMITS,
  type PersonOnly,
} from "@runbooks/core/protocol"

type UnaryTag<R> =
  R extends Rpc.Rpc<infer Tag, infer _P, infer Success, infer _E, infer _M, infer _R>
    ? Success extends RpcSchema.Stream<infer _A, infer _X>
      ? never
      : Tag
    : never

export type AgentCommand = Exclude<UnaryTag<EngineCommand>, PersonOnly>

interface ToolHints {
  readonly readOnlyHint: boolean
  readonly destructiveHint: boolean
  readonly idempotentHint: boolean
  readonly openWorldHint: boolean
}

export interface ToolDescriptor {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly hints: ToolHints
}

export type ToolsServed = "window" | "headless"

const READ: ToolHints = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
}
const ENTER: ToolHints = { ...READ, readOnlyHint: false }
const RUNS: ToolHints = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
}

const TYPED_TARGET =
  "At a ChoosingTarget `level` with `typed`, or a SignIn's `targets` at a level SignedOut's `choices` lists, an agent chooses only an `id` in `options`: only the person types one it does not list, such as a self-hosted instance's host, and an agent's SignIn `typed` is NotOffered."

const changeTarget = (words: { readonly listingAfterApproval: string }) =>
  `ChangeTarget at a \`level\` after sign-in that the block does not pin takes a Ready block out of Ready: it lists the level's targets, marks the one it has as \`current\`, and waits for a ChooseTarget. Cancel gives the change up, back to the Ready block as it was. It is refused with \`InUse\` while a run that uses the block's login is running, as are Switch and a ChooseTarget on a Ready block, and with \`NotOffered\` at a level the block fixes for this login, such as an Azure service principal's tenant. Either answers \`ListingFailed\`, with the provider's words, when the call is answered at once and the level's targets can't be listed: the block stays as it was.${words.listingAfterApproval}`

const SWITCH =
  "Switch at the `level` of a Ready block's `switch` takes the block out of Ready to its sign-in form again: it is Switching, with the login it keeps (`identity`), the sign-in `methods`, and the targets listed at the level (`choices`), the one the login has marked `default`. SignIn then signs in at one of them (`targets`), and must name each level the form asks: a SignIn that names none is NotOffered. The block keeps its login until that sign-in is accepted: one that fails, one the block won't use (a token that expires within five minutes), and Cancel, leave it as it was, and nothing is signed out while it switches. An accepted sign-in replaces the login. It is refused with `NotOffered` at a level the block doesn't offer, and with `ListingFailed` when the level's targets can't be listed, and the block stays Ready."

const LOOK_AT =
  "CheckAgain with `targets`, on a SignedOut block whose `choices` list them (an `id` in a level's `options`, at each level it names), looks for a login at those targets alone: the block is Detecting, then Found with what it found there, which Confirm takes into use and Decline gives up, or SignedOut with its form as it was. Elsewhere it is NotAllowed, and a target not listed NotOffered. An empty `targets` looks everywhere, as CheckAgain without it."

const REACH_ROWS =
  "A Ready block that lists roles (`reach`) has a row for each: its target, which `targetNoun` names, such as a tenant, and whether the sign-in reaches it. SignInTo takes a role of a row that needs a sign-in or MFA, or couldn't be checked: the block signs in to that target, the person finishes it in their browser, and every row is checked again. It is refused (InUse) while a run uses the login. A ChoosingTarget with `needsSignIn` names the target the provider wants the person to sign in to before the choice can go on: SignInTo with that `level` and `id` signs in to it, and the choice goes on from there."

const RUNS_FOR_REAL =
  "It runs the block's scripts on the person's machine, with their environment and credentials: they can create, change or destroy real resources."

const HIDDEN_UNTIL =
  "waits on a condition, its own `showWhen` or a ShowWhen block's around it, both in get_document."

const RUN_RESULTS = `The result's \`_tag\` is \`Started\` when a task's run began (get_block shows how it goes), \`Submitted\` for a form, or \`Refused\`, whose \`reason\` says what to do first: \`Blocked\` names what the block waits for (\`by\`), \`NeedsInput\` the \`fields\` to fill with set_inputs, and \`NeedsReview\` the \`unreviewed\` ones of \`form\` to accept with confirm_inputs. \`AlreadyRunning\` also answers a second run while the first one's sign-ins are checked, and \`Stopped\` a run that a cancel or a reset (\`action\`) ended during that check, so it never started. \`ValueChanged\` means that a value the run, or the form being submitted, uses changed after it was asked for and before it could start or be submitted, so nothing ran or was submitted: read the block again, then run it again. A \`Hidden\` block ${HIDDEN_UNTIL}`

const ACT_RESULTS =
  "`Accepted` means it was taken: get_block's `credential` shows what came of it. `Refused` means the block waits for others first (`reason.by`), or what `reason.message` says."

const MARKED_DONE =
  "A block the person marked done in instruction mode has `markedDone: true`: they did its step by hand, outside Runbooks, so its status and outputs are as they were. Only the person sets or clears `markedDone`, and a reset of the block clears it."
const TICKS =
  "`ticks` lists the task-list items (`- [ ]`) in the runbook's Markdown that the person ticked or unticked, each by the `tick` key of its list item, in get_document's tree and block trees or in a block's `markdown` and `descriptionTree` in `shown`, with whether it is ticked now. It lists only an item the runbook has or a shown block draws now: an edited or moved item's tick is saved, and listed again if the item returns. An unlisted item is as written. Only the person ticks; ticks count toward no progress and finish nothing."
const QUESTION =
  "Asked means the block asks a question before its run, and nothing ran: get_block's `question` says what it is about (`subject`), its heading and message, and its `choices`, each a `key` and `label` with what it `does`, or `personOnly` with any `effects` it has beyond the block's."

const QUESTION_ANSWER =
  "An answer whose `subject` is not what the block asks about now is not taken: the block asks again, or the run is Refused QuestionGone. `ahead: true` in place of `subject` answers ahead, for whatever the run meets, with no question: it skips the question and its checks, so send it only as your own explicit answer to any question the block may ask. Only the person gives a `personOnly` choice: yours is Forbidden. A choice the block, or in a reply the question, doesn't offer is Refused NotOffered."

const UPDATE =
  "A run of a block that renders files (`nextFiles` in get_session's `shown`) after its first is an Update: it writes the files rendered for the version shown. While `nextFiles` is `Rendering` or `Failed`, it is refused NextFilesChanged: run it again once `nextFiles` is `Rendered`, which a `Failed` one is only after something it reads changes. OutputChanged means nothing was written: a file it would write over or remove changed or was deleted since the block last wrote it, or the block didn't write it."

const HELD_BACK =
  "What an agent started, you stop or reset at once. Refused means the person wasn't asked: Hidden, as the block doesn't show, QuestionOpen, as the question it asks is one the person's own run met, or OpenedByAgent, as the window doesn't show a session an agent opened. If get_block shows your `approval` in that question's place, withdraw it with cancel_block, or wait for the answer."

const WORDS: {
  readonly [S in ToolsServed]: {
    readonly trust: string
    readonly credentialWaits: string
    readonly awaitingApproval: string
    readonly approvalOutcome: string
    readonly listingAfterApproval: string
    readonly question: string
    readonly heldQuestion: string
    readonly stopWaits: string
    readonly resetWaits: string
    readonly overChange: string
    readonly opensOnce: boolean
    readonly openAgain: string
    readonly listFirst: string
    readonly unapproved: string
  }
} = {
  window: {
    trust:
      ": one you open is untrusted, unless they chose to trust this runbook until it changes and it hasn't (its `trust` says `remembered`), or trusted it, unchanged since, in a session saved before. When it changed since they chose, its `trust` names what `changed`.",
    credentialWaits: ", so an agent's may await the person's approval.",
    awaitingApproval:
      "AwaitingApproval means the person approves or denies it in the window: follow with wait_for_block, then read_events: ApprovalResolved, not the status, shows the outcome.",
    approvalOutcome:
      " A request for approval that is denied or withdrawn leaves the block as it was, `Done` or `Failed` if it had finished, so the block's status alone doesn't show the outcome. Take get_session's `sequence` before you ask and, once wait_for_block returns, read_events from it: your request went ahead only if the ApprovalResolved with its `approval` has `approved: true`.",
    listingAfterApproval:
      " A call that waits for approval is answered `AwaitingApproval`, never `ListingFailed`: once the person approves it, read_events gives `ApprovalResolved` with `approved: true`, then a `CredentialChanged` when the block moves to `ChoosingTarget`. When the targets can't be listed, no `CredentialChanged` follows and get_block's `credential` stays `Ready`: nothing shows the provider's words.",
    question:
      "The person may answer in the window: follow with wait_for_block. Or answer it yourself: run it again with `answer: { choice, subject }`, the key of a choice that isn't personOnly and the subject the block asks about, or withdraw the question with cancel_block, unless the person's own run met it.",
    heldQuestion: "",
    stopWaits: ` AwaitingApproval means a person started the run: it goes on, or waits to start, until they approve the stop in the window, or it ends. ${HELD_BACK}`,
    resetWaits: ` AwaitingApproval means the reset would drop what a person did: their run, even one still waiting to start, its outputs, the form they submitted, even if you submitted it again, or their mark that it is done. The block stays as it is until they approve the reset in the window. ${HELD_BACK}`,
    overChange:
      "Only the person writes over a change, once they see it, and they can accept it in the window's Pending tab.",
    opensOnce: false,
    openAgain:
      " It is a session of its own even when the runbook is open already, and the window doesn't show it, so the person can't trust the runbook or approve anything there: while `confirmAgentRuns` is on, what would wait for their approval is Refused OpenedByAgent. So call list_sessions first, and work in a session the person opened. If none has the runbook, ask them to open it in the window.",
    listFirst:
      " The window shows only a session the person opened: call this before open_session, and work in theirs.",
    unapproved:
      " Refused OpenedByAgent means nobody can approve it, as the window doesn't show a session an agent opened: its `message` says what to ask the person.",
  },
  headless: {
    trust:
      ", and no window is open to trust one in: only the runbooks `runbooks mcp` was started with are trusted, and any other you open stays untrusted.",
    credentialWaits: ".",
    awaitingApproval:
      "No window is open, so nothing awaits the person's approval: `confirmAgentRuns` is off, and what you ask starts at once.",
    approvalOutcome: "",
    listingAfterApproval: "",
    question:
      "No window is open to answer, so you do: run it again with `answer: { choice, subject }`, the key of a choice that isn't personOnly and the subject the block asks about, or change the values that led to it, or withdraw the question with cancel_block.",
    heldQuestion:
      " No window is open to answer a block's question, so don't wait for an answer: give one with run_block, or withdraw the question with cancel_block.",
    stopWaits: "",
    resetWaits: "",
    overChange:
      "No window is open for the person to accept in: put the files back as the block wrote them and run it again, or open the runbook in the app.",
    opensOnce: true,
    openAgain:
      " A runbook that is open already at the same path, as list_sessions gives it, and unchanged since, is answered with that session, finished or not, which keeps its trust and its `watch`.",
    listFirst: "",
    unapproved: "",
  },
}

export const toolsFor = (served: ToolsServed): { readonly [C in AgentCommand]: ToolDescriptor } => {
  const words = WORDS[served]
  return {
    ListSessions: {
      name: "list_sessions",
      title: "List sessions",
      description:
        "The sessions open in the engine, in the order they were last opened or shown: each one's id, name, runbook path, title, number of blocks, and who opened it (`openedBy`: person or agent; an agent closes only its own). Pass a session's id as `session` to the other tools." +
        words.listFirst,
      hints: READ,
    },
    OpenSession: {
      name: "open_session",
      title: "Open a runbook",
      description: `Opens the runbook at an absolute \`path\` in a session, or resumes its saved session, unless a run or the person's mark finished that one: then the session is new, and its \`previousFinished\` says when the last one finished.${words.openAgain} Nothing in a session runs until the person trusts the runbook as it is now${words.trust} \`watch\` is \`off\` (the default) or \`notice\`: a mode that reloads the runbook keeps its trust, so only the person chooses one. It gives the session as get_session does.`,
      hints: { ...ENTER, idempotentHint: words.opensOnce },
    },
    CloseSession: {
      name: "close_session",
      title: "Close a session",
      description:
        "Closes a session you opened with open_session: it denies the approvals it holds, stops its runs, each with its grace, and ends its events. A session the person opened, in the window or for you, is theirs to close: yours is Forbidden, `openedByPerson`.",
      hints: { ...ENTER, destructiveHint: true },
    },
    GetSession: {
      name: "get_session",
      title: "Show a session",
      description:
        "A session: whether it is trusted, its `sequence` (the `after` for read_events), each block in order with its class and the `actions` its state takes now, and, once a run or the person's mark finished it, which block's and when (`finished`). Each block but a display one has its `status`, and the `approval` an agent's request on it awaits. " +
        "Each action's tool: `run` run_block, `setValues` set_inputs, `confirmValues` confirm_inputs, `cancel` cancel_block, `reset` reset_block, `credential` act_on_block. " +
        `A \`hidden\` block ${HIDDEN_UNTIL} ` +
        MARKED_DONE +
        " " +
        TICKS +
        " Present only while it holds: why it isn't saved (`notSaved`), holds a reload (`reloadHeld`) or watches no or not all files (`unwatched`), and if its file changed or is gone (`runbookOnDisk`, see read_events). `reloadsOnSave` stays: a save reloads it unless `unwatched`. A task's `question` is the question it asks before its run, which run_block answers and cancel_block withdraws; the warnings under its description, its `notices`, show in get_block. A block that reads data for its view has its `viewData` state here: a `Read` without its `data`, which get_block gives, or why its latest read kept none, such as `TooLarge`, `SessionFull` or `ReadFailed`.",
      hints: READ,
    },
    GetDocument: {
      name: "get_document",
      title: "Show a session's runbook",
      description:
        "The session's runbook as written, as the window draws it: its hash, its markdown as a tree, and each block in document order, with its index, tag, id (and `idAsWritten`, the id as the author wrote it, where that differs), class and where it is written. It changes only with a DocumentChanged event, which renews every index.",
      hints: READ,
    },
    GetBlock: {
      name: "get_block",
      title: "Show a block",
      description:
        "One block, with what its class has. A form, task or credential block has its status and its outputs, and a display block neither; the approval an agent's request on it awaits; a task, a page of its latest run's log (from `logOffset`, at most `logLimit` lines; `total` counts them) and the files its run touched; a form, or a task with a form of its own, the fields with their values, defaults, validations and whether you reviewed them; and a credential block, its state, and the actions it takes now (`credentialActions`), absent while it takes none: an action not listed is refused NotAllowed, and a listed one can still be refused. `signingOut`: it is signing out, so takes no other action. `checkingSavedLogin`: its saved login is checked again, so it isn't signed in yet, and what needs it waits. " +
        MARKED_DONE +
        " `hiddenBy` says what hides a hidden block, `heldInView` that a task shows only while it runs, and `byItself` that its run started by itself, to write a change. Present only while it holds: a task's `question`, the question it asks before its run, which run_block answers and cancel_block withdraws; and its `notices`, the warnings under its description, each a heading and a message, such as that its run used the PATH from before, until its next run starts or it is reset. `canRun`: `Ready` if the person's press runs or submits it now, else why not, such as `Blocked` with `by`; the MCP docs page lists all. A task's `fromEarlierRun` is true while its outputs are those of a run from an earlier session and the task read something that may have changed since, such as a sign-in or a repository, so the outputs may describe it as it no longer is, until it runs again; a field whose options or default read such outputs lists their blocks in its own `fromEarlierRun`. Blocks reading `fromEarlierRun` outputs still run. A field whose options are the output of a block that has not given it lists that block in its `optionsWaitFor` until it does, and has no `options` until then. Sensitive values are Hidden, except in the log, which holds any secret the script printed. " +
        `A task whose script wrote OpenTofu or Terraform plans as JSON to \`$RUNBOOK_PLAN_DIR\` has its \`plan\` once the run ends, whatever its exit code: each unit's \`outcome\`, its result from a Terragrunt run report, its resources and outputs that change, most destructive first, with each resource's changed attributes, and the \`totals\`. Past ${LIMITS.maxPlanChars.toLocaleString("en-US")} characters as JSON it lists less from the last unit back, and counts what it left out (\`omittedAttributes\`, \`omittedResources\`, \`omittedOutputs\`, \`omittedUnits\`); \`unread\` says the folder held more than Runbooks reads. A value the plan marks sensitive, or that holds such a value, is never in it: \`sensitive\` is true instead. The plan's own \`fromEarlierRun\` marks one a resumed session took back, which describes the infrastructure as it was. A string of the plan is marked as one of \`data\` below is, and the marks count toward that limit. ` +
        "A block that gives its view data, such as folders to pick from, a rendered file or its forms' values, has `viewData` once the session is trusted, and the values in instruction mode too: its latest read's state, and once `Read`, the read's `data`, JSON whose shape is the block's own, given under View data on its page: " +
        `${DOCS_URL}authoring/blocks/ and the block's tag in lower case, such as ${DOCS_URL}authoring/blocks/templateinline/. ` +
        `Each character a reader doesn't see in a string of \`data\`, such as U+202E, is written as its code point, \`[U+202E]\`, so a folder whose name holds one can't be named by it in a path. A read that kept no data says why, such as \`TooLarge\`, data past ${LIMITS.maxViewDataChars.toLocaleString("en-US")} characters as JSON with its marks, or ${LIMITS.maxValuesChars.toLocaleString("en-US")} for forms' values; \`SessionFull\`, when the session's blocks already hold all the data it keeps; or \`ReadFailed\`.`,
      hints: READ,
    },
    GetScriptFiles: {
      name: "get_script_files",
      title: "Show a block's scripts",
      description:
        "The text of the files a task runs as scripts, as the session holds them: what a run would run.",
      hints: READ,
    },
    SetValues: {
      name: "set_inputs",
      title: "Fill in a form",
      description:
        "Enters `values` in a form, or a task's own form, by field name, as if typed. Each value you enter counts as reviewed. A value or name holding a mark such as `[U+00AD]` is refused: send U+00AD itself, not the text. A field get_block shows with `setBy: \"person\"` is the person's to set: your value for it, or for one of its `parts`, is not entered, and `rejected` says so. While a task runs, or has its sign-ins checked for a run that needs no further approval, its own form, or one written in it, takes no values: its `actions` lack `setValues`, and `rejected` says why. Try again when the run ends, or if it doesn't start. A run that starts by itself to write a change leaves the form open. A value with `{{ }}` in it renders as a template, as a linked default does: boilerplate's functions, `shell` off; get_block shows what it comes to (`resolvedValue`), and one that can't render stays as typed. A field holding a template, a linked default or one typed, shows it in `parts`: `parts` here enters a value in place of one of them, by field and the part's `key`, as text (each part with that key stands for it), and `null` puts the part back; a value for a field takes out its parts' values. Returns once the renders of the fields you entered, and of the fields that read them, end, or after " +
        LIMITS.maxRenderWaitMillis / 1000 +
        " seconds at most, with each field's error, the fields still rendering (`rendering`: get_block shows what they come to, and any error, once they end), the values not entered and why, and the fields you have still not reviewed. Runs nothing: a form's values reach the blocks that read it once you run_block it, as its Submit button does.",
      hints: ENTER,
    },
    ConfirmValues: {
      name: "confirm_inputs",
      title: "Confirm a form",
      description:
        "Accepts a form's values as shown, defaults included, as reviewed. Read each field's description first: a default can have consequences it explains. It works while the task runs too. Runs nothing.",
      hints: ENTER,
    },
    RunBlock: {
      name: "run_block",
      title: "Run a block",
      description: `Runs a task, or submits a form: the block's main button. ${RUNS_FOR_REAL} ${RUN_RESULTS} ${words.awaitingApproval}${words.approvalOutcome}${words.unapproved} ${QUESTION} ${words.question} ${QUESTION_ANSWER} ${UPDATE} ${words.overChange}`,
      hints: RUNS,
    },
    CancelBlock: {
      name: "cancel_block",
      title: "Stop a block",
      description:
        "Stops a task's run, and answers once it has ended, or withdraws a run that awaits approval, or the question the block asks before its run (`question`), leaving the block as it was. A run that waits for a value to render, or for its sign-ins to be checked (`checkingSignIns`), is ended too: it is answered Refused and never starts. With `subject`, what that question is about, it withdraws that question only, and nothing else: `notAsked` when the block no longer asks it, as once the person answered it." +
        words.stopWaits +
        words.approvalOutcome,
      hints: { ...ENTER, destructiveHint: true },
    },
    ResetBlock: {
      name: "reset_block",
      title: "Reset a block",
      description:
        "Puts a block back to idle: withdraws its outputs, a run that awaits approval, and the question it asks before its run; a run or a Submit that waits for a value to render, or a run whose sign-ins are being checked, never starts. A block that renders files keeps what it wrote there, so its next run is an Update: checked against those files, and refused OutputChanged over one a person changed." +
        words.resetWaits +
        words.approvalOutcome,
      hints: { ...ENTER, destructiveHint: true },
    },
    WaitForBlock: {
      name: "wait_for_block",
      title: "Wait for a block",
      description:
        `Waits until a block is neither running, awaiting approval, waiting for an answer to its question, starting over, having a run's sign-ins checked, rendering its next files, nor, for a block that only shows something, reading what it shows, or \`timeoutMillis\` pass (at most ${LIMITS.maxWaitMillis}, ${LIMITS.defaultWaitMillis} if not given), then returns it as get_block does, with \`timedOut\`. Call it again while \`timedOut\` is true, with \`logOffset\` past the lines you have.` +
        words.heldQuestion +
        words.approvalOutcome,
      hints: READ,
    },
    GetOutputs: {
      name: "get_outputs",
      title: "Show outputs",
      description:
        "Every block's outputs so far, by block id. Sensitive outputs are Hidden. A resumed session's outputs may be from an earlier run: get_block's `fromEarlierRun` says which.",
      hints: READ,
    },
    ActOnCredential: {
      name: "act_on_block",
      title: "Act on a sign-in block",
      description: `Takes an \`action\` on a credential block, one whose get_session \`actions\` hold \`credential\`: the input schema lists each action, get_block's \`credential\` the block's state, and its \`credentialActions\` the actions it takes now: any other is refused NotAllowed. A listed action can still be refused, such as NotOffered when the block offers no such level, method or target. ${APPROVED_CREDENTIAL_ACTIONS.join(", ")} (ChooseTarget once signed in) use or forget a login${words.credentialWaits} ${changeTarget(words)} ${SWITCH} ${LOOK_AT} ${TYPED_TARGET} ${REACH_ROWS} ${ACT_RESULTS} ${words.awaitingApproval}`,
      hints: RUNS,
    },
    ReadEvents: {
      name: "read_events",
      title: "Read a session's events",
      description:
        "The session's events after `after` (get_session's `sequence`, or a page's `next`), at most `limit`. With none yet, waits up to `timeoutMillis` for the next. An event names its block by id, or, for a block that may have none, by its index in get_document's `blocks`. ApprovalResolved says whether what you asked for was approved; `approved: false` means it was not done, whether the person denied it or it was withdrawn. NotSavedChanged, ReloadHeldChanged and Unwatched say what get_session's `notSaved`, `reloadHeld` and `unwatched` are now. RunbookOnDiskChanged gives get_session's `runbookOnDisk` as it is now: `Changed` when the runbook's file has other text than the session read, `Gone` when no file is at its `path`, or none once the file is again what the session read. The session keeps what it read until the person reloads it or, if you opened it, you close it and open the runbook again. Without `runbookOnDisk`, the file may still differ if it can't be read, if the session has `unwatched` or was opened with `watch` `off`, or if it has both `reloadsOnSave` and `reloadHeld`: that reload waits or was refused. QuestionChanged gives a task's `question` as it is now, or none once it went, and NoticesChanged says its `notices` changed: get_block reads them. MarkedDoneChanged gives a block's `markedDone` as it is now, or none once it is cleared. TickChanged gives an item's `tick` and whether it is ticked now. ShownChanged gives a block's `viewData` state as get_session does, without a `Read`'s `data`. SessionClosed is the last: the session is gone. A Warning is told only here. Each other event's `_tag` names what changed, and get_session and get_block show it as it is now.",
      hints: READ,
    },
    GetSettings: {
      name: "get_settings",
      title: "Show settings",
      description:
        "The app's settings, among them `confirmAgentRuns` (whether your runs, and your stop or reset of what the person started, await their approval, or are Refused OpenedByAgent in a session you opened), `instructionMode` and `autoAccept` (on by default; once a template's block has run, a person's change to what it reads writes its files at once, or at its form's first Submit; a change of yours never does, it waits for the person to accept it; nor does a change of account, which is written with the person's next change or their Accept, and once you have been at work since the session was opened waits for their Accept) and `editedFiles` (what auto-accept and the person's Accept do with a file the person changed or deleted since the block wrote it, or that was there before it wrote one, a whole output folder that is gone not counting: `template` writes the template's file over it, the default, `mine` keeps the person's file, `ask` holds it for the person to choose; your own Update is refused over such a file, unless your runs await the person's approval: then their approval writes as this says). While `instructionMode` is on, blocks show instructions and the app runs nothing: run_block, cancel_block, reset_block and act_on_block are refused with `InstructionModeOn` at once, with no approval asked, and only the person can turn it off. A run already going goes on, and a block already signed in stays signed in. set_inputs, confirm_inputs and the reads still work. A sign-in block not yet detected, role checks and next files wait until it is off. `hiddenInRunbooks` is always an empty list to you: its paths name the runbooks the person opened.",
      hints: READ,
    },
  }
}

export const TOOLS = toolsFor("window")

export const instructionModeWords = (command: string): string => {
  const tool = Object.entries(TOOLS).find(([tag]) => tag === command)?.[1].name ?? command
  return `Instruction mode is on, so Runbooks runs nothing and refused ${tool}. Only the person can turn instruction mode off, in the app: ask them to, then send it again.`
}

export const McpFault = Schema.Union([
  Schema.TaggedStruct("ResultTooLarge", { chars: Schema.Int, limit: Schema.Int }),
  Schema.TaggedStruct("AppUnavailable", { message: Schema.String }),
  Schema.TaggedStruct("VersionsDiffer", { message: Schema.String }),
])
export type McpFault = typeof McpFault.Type

export const MCP_LIMITS = {
  maxResultChars: 2_097_152,
  maxRequestBytes: 4_194_304,
  maxArgumentElements: 10_000,
} as const

export const DEFAULT_PORT = 47821
export const MCP_PATH = "/mcp"
export const TEST_PORT_VARIABLE = "RUNBOOKS_TEST_AGENT_PORT"

export const HEADERS_FILE = "agent-mcp-headers.json"
export const ENDPOINT_FILE = "agent-mcp.json"

export const APP_USER_DATA = "runbooks"

export const AgentEndpoint = Schema.Struct({
  url: Schema.String.check(
    Schema.isPattern(new RegExp(`^http://127\\.0\\.0\\.1:[0-9]{1,5}${MCP_PATH}$`), {
      expected: `http://127.0.0.1:<port>${MCP_PATH}`,
    }),
  ),
  headers: Schema.Struct({ Authorization: Schema.String }),
})
export type AgentEndpoint = typeof AgentEndpoint.Type
